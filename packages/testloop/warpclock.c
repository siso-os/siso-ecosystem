#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/mman.h>
#include <sys/select.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

/*
 * WarpClock: Multi-Process Discrete-Event Virtual Time (LD_PRELOAD shim).
 *
 * When every active process in the shared virtual-time tree is idle inside a
 * timed wait (epoll_pwait / epoll_wait / poll / nanosleep /
 * clock_nanosleep) with zero ready I/O, WarpClock atomically advances a shared
 * virtual clock offset `voffset_ns` straight to min(next_timer_expiry) and
 * returns immediately. Real wall/monotonic clock queries return
 * `real_time + voffset_ns`, preserving elapsed-time invariants and catching
 * timing bugs without editing a single line of Node or test code.
 */

#include <spawn.h>
#include <sys/syscall.h>
#define MAX_SLOTS 256
#define BILLION 1000000000LL
#define INF_NS INT64_MAX

typedef struct {
    _Atomic int pid, tid;
    _Atomic int waiting;
    _Atomic int64_t wake_vns; /* absolute virtual CLOCK_MONOTONIC deadline */
} Slot;

typedef struct {
    _Atomic int initialized, pending_spawns, generation;
    _Atomic int births[MAX_SLOTS];
    _Atomic int64_t voffset_ns;
    _Atomic uint64_t warps;
    _Atomic uint64_t total_warped_ns;
    Slot slots[MAX_SLOTS];
} WarpShm;

static WarpShm *g_shm = NULL;
static _Thread_local int g_slot = -1;
static _Thread_local pid_t g_owner_pid = 0;
static int g_debug = 0;
static int g_grace_ms = 1; /* quiescence poll slice for real I/O */

static int (*real_clock_gettime)(clockid_t, struct timespec *) = NULL;
static int (*real_gettimeofday)(struct timeval *, void *) = NULL;
static time_t (*real_time)(time_t *) = NULL;
static int (*real_epoll_wait)(int, struct epoll_event *, int, int) = NULL;
static int (*real_epoll_pwait)(int, struct epoll_event *, int, int, const sigset_t *) = NULL;
static int (*real_poll)(struct pollfd *, nfds_t, int) = NULL;
static int (*real_ppoll)(struct pollfd *, nfds_t, const struct timespec *, const sigset_t *) = NULL;
static int (*real_nanosleep)(const struct timespec *, struct timespec *) = NULL;
static int (*real_clock_nanosleep)(clockid_t, int, const struct timespec *, struct timespec *) = NULL;

static void resolve_syms(void) {
    if (!real_clock_gettime) real_clock_gettime = dlsym(RTLD_NEXT, "clock_gettime");
    if (!real_gettimeofday) real_gettimeofday = dlsym(RTLD_NEXT, "gettimeofday");
    if (!real_time) real_time = dlsym(RTLD_NEXT, "time");
    if (!real_epoll_wait) real_epoll_wait = dlsym(RTLD_NEXT, "epoll_wait");
    if (!real_epoll_pwait) real_epoll_pwait = dlsym(RTLD_NEXT, "epoll_pwait");
    if (!real_poll) real_poll = dlsym(RTLD_NEXT, "poll");
    if (!real_ppoll) real_ppoll = dlsym(RTLD_NEXT, "ppoll");
    if (!real_nanosleep) real_nanosleep = dlsym(RTLD_NEXT, "nanosleep");
    if (!real_clock_nanosleep) real_clock_nanosleep = dlsym(RTLD_NEXT, "clock_nanosleep");
}

static inline int64_t real_mono_ns(void) {
    resolve_syms();
    struct timespec ts;
    real_clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * BILLION + (int64_t)ts.tv_nsec;
}

static inline int64_t vmono_ns(void) {
    int64_t off = g_shm ? atomic_load_explicit(&g_shm->voffset_ns, memory_order_acquire) : 0;
    return real_mono_ns() + off;
}

static void add_ns(struct timespec *ts, int64_t delta_ns) {
    int64_t total = (int64_t)ts->tv_nsec + delta_ns;
    int64_t carry = total / BILLION;
    int64_t rem = total % BILLION;
    if (rem < 0) { rem += BILLION; carry -= 1; }
    ts->tv_sec += carry;
    ts->tv_nsec = rem;
}

static void claim_slot(void) {
    if (!g_shm) return;
    pid_t me = getpid();
    if (g_slot >= 0 && g_owner_pid == me) return;
    g_owner_pid = me;
    g_slot = -1;
    int tid = gettid();
    for (int i = 0; i < MAX_SLOTS; ++i) {
        Slot *s = &g_shm->slots[i];
        if (s->pid == me && s->tid == tid) {
            s->waiting = 0; s->wake_vns = INF_NS; g_slot = i; return;
        }
    }
    for (int i = 0; i < MAX_SLOTS; ++i) {
        Slot *s = &g_shm->slots[i];
        int old = s->pid;
        if (old < 0 || (old && (syscall(SYS_tgkill, old, s->tid, 0) == 0 || errno != ESRCH))) continue;
        if (!atomic_compare_exchange_strong(&s->pid, &old, -1)) continue;
        s->waiting = 0; s->wake_vns = INF_NS; s->tid = tid; s->pid = me;
        g_slot = i; return;
    }
    ++g_shm->pending_spawns; /* No spare slot: keep real time. */
}

static void release_slot(void) {
    if (!g_shm || g_slot < 0 || g_owner_pid != getpid()) return;
    ++g_shm->generation;
    g_shm->slots[g_slot].pid = 0;
    g_slot = -1;
}

/* Reserve before creation. Either side may be first: the child publishes its
 * slot and the parent publishes its pid. A waiter also reaps uninstrumented exits. */
static void reconcile(void) {
    if (!g_shm || !g_shm->pending_spawns) return;
    for (int i = 0; i < MAX_SLOTS; i++) {
        int p = g_shm->births[i];
        if (p <= 0) continue;
        int ready = kill(p, 0) < 0 && errno == ESRCH;
        for (int k = 0; k < MAX_SLOTS && !ready; ++k)
            ready = g_shm->slots[k].pid == p && g_shm->slots[k].tid == p;
        if (ready && atomic_compare_exchange_strong(&g_shm->births[i], &p, 0))
            --g_shm->pending_spawns;
    }
}
static void born(pid_t pid) {
    if (!g_shm) return;
    if (pid <= 0) { --g_shm->pending_spawns; return; }
    for (int i = 0; i < MAX_SLOTS; ++i) {
        int empty = 0;
        if (atomic_compare_exchange_strong(&g_shm->births[i], &empty, pid)) { reconcile(); break; }
    }
}
pid_t fork(void) {
    pid_t (*orig)(void) = dlsym(RTLD_NEXT, "fork");
    if (g_shm) ++g_shm->pending_spawns;
    pid_t pid = orig();
    int err = errno;
    if (!pid) { claim_slot(); reconcile(); } else born(pid);
    errno = err; return pid;
}
/* A vfork child cannot safely write TLS or return through this wrapper on
 * the parent's stack. Only this timing experiment substitutes fork semantics. */
pid_t vfork(void) { return fork(); }
#define SPAWN(fn) \
int fn(pid_t *pid, const char *file, const posix_spawn_file_actions_t *actions, \
       const posix_spawnattr_t *attr, char *const argv[], char *const envp[]) { \
    __typeof__(&fn) orig = dlsym(RTLD_NEXT, #fn); pid_t id; \
    if (g_shm) ++g_shm->pending_spawns; \
    int rc = orig(&id, file, actions, attr, argv, envp); \
    if (!rc && pid) *pid = id; \
    born(rc ? -1 : id); return rc; \
}
SPAWN(posix_spawn)
SPAWN(posix_spawnp)

typedef struct { void *(*fn)(void *); void *arg; } Start;
static void done(void *arg) { (void)arg; release_slot(); }
static void *start_thread(void *p) {
    Start start = *(Start *)p; free(p); claim_slot(); --g_shm->pending_spawns;
    void *ret;
    pthread_cleanup_push(done, NULL);
    ret = start.fn(start.arg);
    pthread_cleanup_pop(1);
    return ret;
}
int pthread_create(pthread_t *thread, const pthread_attr_t *attr, void *(*fn)(void *), void *arg) {
    __typeof__(&pthread_create) orig = dlsym(RTLD_NEXT, "pthread_create");
    if (!g_shm) return orig(thread, attr, fn, arg);
    Start *p = malloc(sizeof(*p));
    if (!p) return EAGAIN;
    *p = (Start){fn,arg}; ++g_shm->pending_spawns;
    int rc = orig(thread, attr, start_thread, p);
    if (rc) { free(p); --g_shm->pending_spawns; }
    return rc;
}
/* glibc's condition variables use private futex syscalls. Observe kernel
 * wait channels instead of trying to forward arbitrary variadic syscalls. */
static bool parked(int pid, int tid) {
    char name[96], buf[80] = {0};
    snprintf(name, sizeof(name), "/proc/%d/task/%d/wchan", pid, tid);
    int fd = open(name, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return false;
    ssize_t n = read(fd, buf, sizeof(buf)-1); close(fd);
    return n > 0 && strstr(buf, "futex") != NULL;
}

static bool is_node_test_supervisor(void) {
    /*
     * `node --test` spawns one child worker per test file (without `--test` in
     * the worker's cmdline). Keep the supervisor itself on real time so its
     * internal ~8 s runner heartbeat never leaks into a test file's virtual
     * clock, and so parallel test workers each get their own isolated WARP_SHM.
     */
    int fd = open("/proc/self/cmdline", O_RDONLY);
    if (fd < 0) return false;
    char buf[4096];
    ssize_t n = read(fd, buf, sizeof(buf) - 1);
    close(fd);
    if (n <= 0) return false;
    buf[n] = '\0';
    bool is_node = false;
    bool has_test_flag = false;
    ssize_t i = 0;
    int argc = 0;
    while (i < n) {
        const char *arg = buf + i;
        if (argc == 0) {
            const char *base = strrchr(arg, '/');
            base = base ? base + 1 : arg;
            if (strcmp(base, "node") == 0) is_node = true;
        } else {
            if (strcmp(arg, "--test") == 0) has_test_flag = true;
        }
        i += (ssize_t)strlen(arg) + 1;
        argc++;
    }
    return is_node && has_test_flag;
}

__attribute__((constructor))
static void warp_init(void) {
    resolve_syms();
    if (is_node_test_supervisor()) {
        unsetenv("WARP_SHM");
        return;
    }
    const char *dbg = getenv("WARP_DEBUG");
    if (dbg && dbg[0] == '1') g_debug = 1;
    const char *gr = getenv("WARP_GRACE_MS");
    if (gr) { int v = atoi(gr); if (v >= 0 && v <= 50) g_grace_ms = v; }

    const char *path = getenv("WARP_SHM");
    char buf[128];
    int created = 0;
    int fd = -1;
    if (!path || !path[0]) {
        snprintf(buf, sizeof(buf), "/tmp/warpclock.XXXXXX");
        path = buf;
        fd = mkstemp(buf);
        if (fd >= 0) {
            if (ftruncate(fd, sizeof(WarpShm)) == 0) {
                created = 1;
                setenv("WARP_SHM", path, 1);
            }
        }
    } else {
        fd = open(path, O_RDWR | O_CREAT, 0600);
        if (fd >= 0) {
            struct stat st;
            if (fstat(fd, &st) == 0 && st.st_size == 0) {
                if (ftruncate(fd, sizeof(WarpShm)) == 0) created = 1;
            }
        }
    }
    if (fd < 0) return;

    void *p = mmap(NULL, sizeof(WarpShm), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (p == MAP_FAILED) return;
    g_shm = (WarpShm *)p;
    if (created) {
        memset(g_shm, 0, sizeof(WarpShm));
        for (int i = 0; i < MAX_SLOTS; i++) {
            atomic_store(&g_shm->slots[i].wake_vns, INF_NS);
        }
        atomic_store(&g_shm->initialized, 1);
    }
    claim_slot();
    reconcile();
}

__attribute__((destructor))
static void warp_fini(void) {
    if (g_debug && g_shm) {
        fprintf(stderr, "[warpclock pid=%d] warps=%llu total_warped_ms=%.1f\n",
                (int)getpid(),
                (unsigned long long)atomic_load(&g_shm->warps),
                (double)atomic_load(&g_shm->total_warped_ns) / 1e6);
    }
    release_slot();
}

/*
 * Try to advance the shared virtual clock when ALL live processes in the
 * process tree are idle in a wait call. Reaps dead PIDs (SIGKILLed children)
 * on the fly so a killed child never blocks quiescence.
 */
static void try_global_warp(void) {
    if (!g_shm) return;
    reconcile();
    if (g_shm->pending_spawns) return;
    int gen = g_shm->generation;
    int live = 0;
    int waiting = 0;
    int64_t min_wake = INF_NS;

    for (int i = 0; i < MAX_SLOTS; i++) {
        int pid = atomic_load_explicit(&g_shm->slots[i].pid, memory_order_acquire);
        if (pid < 0) return;
        if (!pid) continue;
        int tid = g_shm->slots[i].tid;
        if (syscall(SYS_tgkill, pid, tid, 0) < 0 && errno == ESRCH) {
            atomic_compare_exchange_strong(&g_shm->slots[i].pid, &pid, 0);
            continue;
        }
        live++;
        int w = atomic_load_explicit(&g_shm->slots[i].waiting, memory_order_acquire);
        if (w < 2 && (w || !parked(pid, tid))) {
            return; /* At least one process is actively running or not yet quiescent */
        }
        waiting++;
        int64_t wv = atomic_load_explicit(&g_shm->slots[i].wake_vns, memory_order_acquire);
        if (wv < min_wake) min_wake = wv;
    }

    if (live == 0 || waiting != live || min_wake == INF_NS) return;

    int64_t cur_off = atomic_load_explicit(&g_shm->voffset_ns, memory_order_acquire);
    int64_t now_v = real_mono_ns() + cur_off;
    int64_t delta = min_wake - now_v;
    if (delta <= 0 || gen != g_shm->generation || g_shm->pending_spawns) return;

    /* Advance offset atomically with CAS so two racing waiters don't double-jump */
    int64_t new_off = cur_off + delta + 100000LL; /* +0.1 ms margin to clear boundary */
    if (atomic_compare_exchange_strong(&g_shm->voffset_ns, &cur_off, new_off)) {
        atomic_fetch_add(&g_shm->warps, 1);
        atomic_fetch_add(&g_shm->total_warped_ns, delta + 100000LL);
    }
}

static inline bool is_virtual_clock(clockid_t clk) {
    return clk == CLOCK_REALTIME || clk == CLOCK_MONOTONIC ||
           clk == CLOCK_REALTIME_COARSE || clk == CLOCK_MONOTONIC_COARSE ||
           clk == CLOCK_MONOTONIC_RAW || clk == CLOCK_BOOTTIME;
}

int clock_gettime(clockid_t clk, struct timespec *tp) {
    resolve_syms();
    int r = real_clock_gettime(clk, tp);
    if (r == 0 && g_shm && is_virtual_clock(clk)) {
        int64_t off = atomic_load_explicit(&g_shm->voffset_ns, memory_order_acquire);
        if (off > 0) add_ns(tp, off);
    }
    return r;
}

int gettimeofday(struct timeval *tv, void *tz) {
    resolve_syms();
    int r = real_gettimeofday(tv, tz);
    if (r == 0 && g_shm) {
        int64_t off_us = atomic_load_explicit(&g_shm->voffset_ns, memory_order_acquire) / 1000LL;
        if (off_us > 0) {
            int64_t total_us = (int64_t)tv->tv_usec + off_us;
            tv->tv_sec += total_us / 1000000LL;
            tv->tv_usec = total_us % 1000000LL;
        }
    }
    return r;
}

time_t time(time_t *tloc) {
    resolve_syms();
    struct timespec ts;
    if (clock_gettime(CLOCK_REALTIME, &ts) == 0) {
        if (tloc) *tloc = ts.tv_sec;
        return ts.tv_sec;
    }
    return real_time(tloc);
}

static int warp_epoll_common(int epfd, struct epoll_event *events, int maxevents,
                             int timeout, const sigset_t *sigmask, bool use_pwait) {
    resolve_syms();
    claim_slot();
    if (!g_shm || g_slot < 0 || timeout == 0) {
        return use_pwait ? real_epoll_pwait(epfd, events, maxevents, timeout, sigmask)
                         : real_epoll_wait(epfd, events, maxevents, timeout);
    }

    /* Fast path: immediately ready I/O */
    int n = use_pwait ? real_epoll_pwait(epfd, events, maxevents, 0, sigmask)
                      : real_epoll_wait(epfd, events, maxevents, 0);
    if (n != 0) return n;

    int64_t wake_vns = (timeout < 0) ? INF_NS : (vmono_ns() + (int64_t)timeout * 1000000LL);
    atomic_store_explicit(&g_shm->slots[g_slot].wake_vns, wake_vns, memory_order_release);
    atomic_store_explicit(&g_shm->slots[g_slot].waiting, 1, memory_order_release);

    int ret = 0;
    int idle_ticks = 0;
    for (;;) {
        int slice = g_grace_ms;
        if (timeout > 0) {
            int64_t rem_ns = wake_vns - vmono_ns();
            if (rem_ns <= 0) { ret = 0; break; }
            int rem_ms = (int)(rem_ns / 1000000LL);
            if (rem_ms < slice) slice = rem_ms > 0 ? rem_ms : 1;
        }
        n = use_pwait ? real_epoll_pwait(epfd, events, maxevents, slice, sigmask)
                      : real_epoll_wait(epfd, events, maxevents, slice);
        if (n != 0) { ret = n; break; }
        if (timeout > 0 && vmono_ns() >= wake_vns) { ret = 0; break; }
        idle_ticks++;
        if (idle_ticks == 3) {
            atomic_store_explicit(&g_shm->slots[g_slot].waiting, 2, memory_order_release);
        }
        if (idle_ticks >= 3) {
            try_global_warp();
            if (timeout > 0 && vmono_ns() >= wake_vns) { ret = 0; break; }
        }
    }

    atomic_store_explicit(&g_shm->slots[g_slot].waiting, 0, memory_order_release);
    atomic_store_explicit(&g_shm->slots[g_slot].wake_vns, INF_NS, memory_order_release);
    return ret;
}

int epoll_pwait(int epfd, struct epoll_event *events, int maxevents, int timeout, const sigset_t *sigmask) {
    return warp_epoll_common(epfd, events, maxevents, timeout, sigmask, true);
}

int epoll_wait(int epfd, struct epoll_event *events, int maxevents, int timeout) {
    return warp_epoll_common(epfd, events, maxevents, timeout, NULL, false);
}

static int warp_sleep_ns(int64_t sleep_ns, int abs_flag, clockid_t clk, struct timespec *rem) {
    resolve_syms();
    claim_slot();
    if (sleep_ns <= 0) return 0;
    if (!g_shm || g_slot < 0) {
        struct timespec req = {sleep_ns / BILLION, sleep_ns % BILLION};
        int rc = real_clock_nanosleep(clk, abs_flag ? TIMER_ABSTIME : 0, &req, rem);
        if (rc) errno = rc;
        return rc ? -1 : 0;
    }

    int64_t wake_vns;
    if (abs_flag) {
        if (clk == CLOCK_REALTIME) {
            struct timespec rt;
            clock_gettime(CLOCK_REALTIME, &rt);
            int64_t now_rt = (int64_t)rt.tv_sec * BILLION + rt.tv_nsec;
            int64_t diff = sleep_ns - now_rt;
            if (diff <= 0) return 0;
            wake_vns = vmono_ns() + diff;
        } else {
            wake_vns = sleep_ns;
        }
    } else {
        wake_vns = vmono_ns() + sleep_ns;
    }

    atomic_store_explicit(&g_shm->slots[g_slot].wake_vns, wake_vns, memory_order_release);
    atomic_store_explicit(&g_shm->slots[g_slot].waiting, 1, memory_order_release);

    struct timespec slice = {0, (long)(g_grace_ms > 0 ? g_grace_ms : 1) * 1000000L};
    int ticks = 0;
    while (vmono_ns() < wake_vns) {
        int r = real_nanosleep(&slice, rem);
        if (r == -1 && errno == EINTR) {
            atomic_store_explicit(&g_shm->slots[g_slot].waiting, 0, memory_order_release);
            atomic_store_explicit(&g_shm->slots[g_slot].wake_vns, INF_NS, memory_order_release);
            return -1;
        }
        ticks++;
        if (ticks == 3) {
            atomic_store_explicit(&g_shm->slots[g_slot].waiting, 2, memory_order_release);
        }
        if (ticks >= 3) {
            try_global_warp();
        }
    }

    atomic_store_explicit(&g_shm->slots[g_slot].waiting, 0, memory_order_release);
    atomic_store_explicit(&g_shm->slots[g_slot].wake_vns, INF_NS, memory_order_release);
    return 0;
}

int nanosleep(const struct timespec *req, struct timespec *rem) {
    if (!req) { errno = EFAULT; return -1; }
    int64_t ns = (int64_t)req->tv_sec * BILLION + req->tv_nsec;
    return warp_sleep_ns(ns, 0, CLOCK_MONOTONIC, rem);
}

int clock_nanosleep(clockid_t clk, int flags, const struct timespec *req, struct timespec *rem) {
    if (!req) return EFAULT;
    int64_t ns = (int64_t)req->tv_sec * BILLION + req->tv_nsec;
    int r = warp_sleep_ns(ns, (flags & TIMER_ABSTIME) ? 1 : 0, clk, rem);
    return r == 0 ? 0 : errno;
}

unsigned int sleep(unsigned int seconds) {
    struct timespec req = {(time_t)seconds, 0};
    struct timespec rem = {0, 0};
    if (nanosleep(&req, &rem) == 0) return 0;
    return (unsigned int)rem.tv_sec;
}

int usleep(useconds_t usec) {
    struct timespec req = {(time_t)(usec / 1000000), (long)(usec % 1000000) * 1000L};
    return nanosleep(&req, NULL);
}

int poll(struct pollfd *fds, nfds_t nfds, int timeout) {
    resolve_syms();
    claim_slot();
    if (!g_shm || g_slot < 0 || timeout == 0) return real_poll(fds, nfds, timeout);
    int n = real_poll(fds, nfds, 0);
    if (n != 0) return n;

    int64_t wake_vns = (timeout < 0) ? INF_NS : (vmono_ns() + (int64_t)timeout * 1000000LL);
    atomic_store_explicit(&g_shm->slots[g_slot].wake_vns, wake_vns, memory_order_release);
    atomic_store_explicit(&g_shm->slots[g_slot].waiting, 1, memory_order_release);

    int ret = 0;
    int ticks = 0;
    for (;;) {
        int slice = g_grace_ms > 0 ? g_grace_ms : 1;
        if (timeout > 0) {
            int64_t rem_ns = wake_vns - vmono_ns();
            if (rem_ns <= 0) { ret = 0; break; }
            int rem_ms = (int)(rem_ns / 1000000LL);
            if (rem_ms < slice) slice = rem_ms > 0 ? rem_ms : 1;
        }
        n = real_poll(fds, nfds, slice);
        if (n != 0) { ret = n; break; }
        if (timeout > 0 && vmono_ns() >= wake_vns) { ret = 0; break; }
        ticks++;
        if (ticks == 3) {
            atomic_store_explicit(&g_shm->slots[g_slot].waiting, 2, memory_order_release);
        }
        if (ticks >= 3) {
            try_global_warp();
            if (timeout > 0 && vmono_ns() >= wake_vns) { ret = 0; break; }
        }
    }

    atomic_store_explicit(&g_shm->slots[g_slot].waiting, 0, memory_order_release);
    atomic_store_explicit(&g_shm->slots[g_slot].wake_vns, INF_NS, memory_order_release);
    return ret;
}
