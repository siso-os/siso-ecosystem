// ftrace.c: record every path a process tree looks at, without root. Ported from the Frontier-1 proof of concept;
// packages/deploy/traced-cache.ts compiles it (gcc -O2, cached by source hash) and keys test verdicts on its output.
//
//   ftrace <out-file> <cmd> [args...]
//
// The child installs a seccomp filter that asks us (SECCOMP_RET_USER_NOTIF) about
// the path-taking syscalls only, so we wake on those and on nothing else (reads,
// writes, forks and the event loop run at full speed). Each one is one line:
//   O <abs path>   opened            D <abs path>   opened as a directory
//   S <abs path>   stat/access/link  X <abs path>   exec'd
//   W <abs path>   write attempted   N <family>     non-local socket address
// Missing paths are recorded too: "it was absent" is an input.
// Works unprivileged inside bubblewrap. Linux >= 5.19, aarch64 and x86_64.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <sched.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <poll.h>
#include <sys/ioctl.h>
#include <sys/syscall.h>
#include <sys/socket.h>
#include <stdint.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

// syscall number, index of the path argument, index of the dirfd argument (-1: cwd), kind
struct sc { long nr; int path, dirfd; char kind; };
static const struct sc traced[] = {
  { SYS_openat, 1, 0, 'O' },     { SYS_openat2, 1, 0, 'O' },
  { SYS_newfstatat, 1, 0, 'S' }, { SYS_statx, 1, 0, 'S' },
  { SYS_faccessat, 1, 0, 'S' },  { SYS_faccessat2, 1, 0, 'S' },
  { SYS_readlinkat, 1, 0, 'S' }, { SYS_execve, 0, -1, 'X' },
  { SYS_execveat, 1, 0, 'X' },
  { SYS_unlinkat, 1, 0, 'W' },    { SYS_mkdirat, 1, 0, 'W' },
  { SYS_renameat, 1, 0, 'W' },    { SYS_renameat2, 1, 0, 'W' },
  { SYS_connect, 1, -1, 'N' },    { SYS_sendto, 4, -1, 'N' },
#ifdef SYS_open // x86_64 keeps the old names
  { SYS_open, 0, -1, 'O' },      { SYS_stat, 0, -1, 'S' },
  { SYS_lstat, 0, -1, 'S' },     { SYS_access, 0, -1, 'S' },
  { SYS_readlink, 0, -1, 'S' },
  { SYS_unlink, 0, -1, 'W' }, { SYS_mkdir, 0, -1, 'W' }, { SYS_rename, 0, -1, 'W' },
#endif
};
#define NTRACED ((int)(sizeof traced / sizeof traced[0]))

static FILE *out;

// The filter hands each path-taking call to us and lets every other one run at full speed. Unlike ptrace it adds no stop at a
// fork, an exec, an exit or a signal, and a test may still trace a program of its own.
static int install_filter(void) {
  struct sock_filter f[2 * NTRACED + 3];
  int n = 0;
  f[n++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr));
  for (int i = 0; i < NTRACED; i++) {
    f[n++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (unsigned)traced[i].nr, 0, 1);
    f[n++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_USER_NOTIF);
  }
  f[n++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW);
  struct sock_fprog prog = { .len = (unsigned short)n, .filter = f };
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) return -1;
  return (int)syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_NEW_LISTENER | SECCOMP_FILTER_FLAG_WAIT_KILLABLE_RECV, &prog);
}

// Copy a NUL-terminated string out of the tracee, one page at a time so a
// string that ends just before an unmapped page still reads.
static int read_str(pid_t pid, unsigned long addr, char *buf, size_t cap) {
  size_t got = 0;
  while (got < cap - 1) {
    size_t chunk = 4096 - ((addr + got) & 4095);
    if (chunk > cap - 1 - got) chunk = cap - 1 - got;
    struct iovec l = { buf + got, chunk }, r = { (void *)(addr + got), chunk };
    ssize_t k = process_vm_readv(pid, &l, 1, &r, 1, 0);
    if (k <= 0) return -1;
    void *nul = memchr(buf + got, 0, (size_t)k);
    if (nul) return 0;
    got += (size_t)k;
  }
  buf[cap - 1] = 0;
  return 0;
}

static int copy_arg(pid_t pid, unsigned long addr, void *dst, size_t size) {
  struct iovec local = { dst, size }, remote = { (void *)addr, size };
  return process_vm_readv(pid, &local, 1, &remote, 1, 0) == (ssize_t)size;
}

static void emit_path(pid_t pid, char kind, unsigned long addr, int dfd) {
  char path[PATH_MAX], base[PATH_MAX], link[64];
  if (read_str(pid, addr, path, sizeof path) || strchr(path, '\n')) { fputs("! path\n", out); return; }
  if (!path[0]) return;
  if (path[0] == '/') { fprintf(out, "%c %s\n", kind, path); return; }
  if (dfd == AT_FDCWD) snprintf(link, sizeof link, "/proc/%d/cwd", pid);
  else snprintf(link, sizeof link, "/proc/%d/fd/%d", pid, dfd);
  ssize_t n = readlink(link, base, sizeof base - 1);
  if (n <= 0) { fputs("! dirfd\n", out); return; }
  base[n] = 0;
  fprintf(out, "%c %s/%s\n", kind, base, path);
}

static void on_syscall(pid_t pid, const struct seccomp_data *call) {
  const struct sc *s = NULL;
  for (int i = 0; i < NTRACED; i++)
    if (traced[i].nr == (long)call->nr) { s = &traced[i]; break; }
  if (!s) return;
  unsigned long a[6];
  for (int i = 0; i < 6; i++) a[i] = call->args[i];
  if (s->kind == 'N') {
    sa_family_t family;
    if (!a[s->path]) return; // connected sendto has no destination
    if (!copy_arg(pid, a[s->path], &family, sizeof family)) fputs("! sockaddr\n", out);
    else if (family != AF_UNIX) fprintf(out, "N %u\n", (unsigned)family);
    return;
  }
  int dfd = s->dirfd < 0 ? AT_FDCWD : (int)a[s->dirfd];
  if (s->kind == 'O') {
    uint64_t flags = a[s->path + 1];
    if (s->nr == SYS_openat2 && !copy_arg(pid, a[2], &flags, sizeof flags)) { fputs("! flags\n", out); return; }
    emit_path(pid, flags & O_DIRECTORY ? 'D' : 'O', a[s->path], dfd);
    if (flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC)) emit_path(pid, 'W', a[s->path], dfd);
    return;
  }
  emit_path(pid, s->kind, a[s->path], dfd);
  if (s->nr == SYS_renameat || s->nr == SYS_renameat2) emit_path(pid, 'W', a[3], (int)a[2]);
#ifdef SYS_rename
  if (s->nr == SYS_rename) emit_path(pid, 'W', a[1], AT_FDCWD);
#endif
}

// Each stop hands the turn from the test to us and back. Between two cores of a busy virtual machine that costs about 0.2 ms,
// which made a test that starts hundreds of small programs three times slower; on one core it is nearly free. So while the
// stops come thick and fast (a shell script at work) the threads that make them share our core, and once they thin out (a
// test that computes, a browser) every core is theirs again.
#define DENSE 40    // stops in one window that call for a shared core
#define WINDOW 100  // ms
static cpu_set_t every, one;
static pid_t held[1024];
static int dense, stops;
static long since;

static void let_go(int i) {
  char name[64];
  snprintf(name, sizeof name, "/proc/%d/task", held[i]);
  held[i] = 0;
  DIR *d = opendir(name);
  for (struct dirent *e; d && (e = readdir(d));) if (e->d_name[0] != '.') sched_setaffinity(atoi(e->d_name), sizeof every, &every);
  if (d) closedir(d);
}

static void pace(pid_t tid) { // tid 0: no stop came for a whole window
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  long now = t.tv_sec * 1000 + t.tv_nsec / 1000000;
  if (now - since >= WINDOW) {
    int was = dense;
    dense = stops >= DENSE;
    stops = 0;
    since = now;
    if (dense && !was) {
      CPU_ZERO(&one);
      CPU_SET(sched_getcpu(), &one);
      sched_setaffinity(0, sizeof one, &one);
    } else if (was && !dense) {
      for (int i = 0; i < 1024; i++) if (held[i]) let_go(i);
      sched_setaffinity(0, sizeof every, &every);
    }
  }
  if (!tid) return;
  stops++;
  int i = tid & 1023;
  if (!dense || held[i] == tid) return;
  if (held[i]) let_go(i);
  if (!sched_setaffinity(tid, sizeof one, &one)) held[i] = tid;
}

// Answers the filter's calls until `root` ends, or, with no root, until the last process it covers is gone.
static void answer(int listener, int root) {
  struct pollfd on[2] = { { listener, POLLIN, 0 }, { root, POLLIN, 0 } };
  struct seccomp_notif ask;
  struct seccomp_notif_resp say;
  for (;;) {
    int n = poll(on, 2, dense ? WINDOW : -1);
    if (n < 0 && errno != EINTR) return;
    if (n <= 0) { pace(0); continue; }
    if (on[0].revents & POLLIN) {
      memset(&ask, 0, sizeof ask);
      if (ioctl(listener, SECCOMP_IOCTL_NOTIF_RECV, &ask)) continue; // killed while it waited
      if (out) { pace((pid_t)ask.pid); on_syscall((pid_t)ask.pid, &ask.data); }
      memset(&say, 0, sizeof say);
      say.id = ask.id;
      say.flags = SECCOMP_USER_NOTIF_FLAG_CONTINUE;
      ioctl(listener, SECCOMP_IOCTL_NOTIF_SEND, &say);
    } else return;
  }
}

int main(int argc, char **argv) {
  if (argc < 3) { fprintf(stderr, "usage: ftrace <out-file> <cmd> [args...]\n"); return 2; }
  out = fopen(argv[1], "we");
  if (!out) { perror("ftrace: out-file"); return 2; }
  int pair[2], theirs, st;
  if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair) || sched_getaffinity(0, sizeof every, &every)) { perror("ftrace"); return 2; }
  pid_t child = fork();
  if (child < 0) { perror("ftrace: fork"); return 2; }
  if (child == 0) {
    char go;
    prctl(PR_SET_PDEATHSIG, SIGKILL); // without us its calls would only fail
    int fd = install_filter();
    if (fd < 0) { perror("ftrace: already traced"); _exit(125); }
    if (write(pair[1], &fd, sizeof fd) != sizeof fd || read(pair[1], &go, 1) != 1) _exit(125);
    close(fd);
    // Stay the ancestor of a program that detaches itself, as git's own maintenance does: where yama lets a tracer read its
    // descendants alone (ptrace_scope 1, Ubuntu's default) its paths would be refused, and the whole test left untraced.
    prctl(PR_SET_CHILD_SUBREAPER, 1);
    pid_t cmd = fork(), gone;
    if (cmd < 0) _exit(125);
    while (cmd) {
      while ((gone = waitpid(-1, &st, 0)) < 0 && errno == EINTR);
      if (gone < 0) _exit(125);
      if (gone == cmd) _exit(WIFEXITED(st) ? WEXITSTATUS(st) : 128 + WTERMSIG(st));
    }
    prctl(PR_SET_PDEATHSIG, SIGKILL);
    execvp(argv[2], argv + 2);
    perror("ftrace: exec");
    _exit(127);
  }
  close(pair[1]);
  int root = (int)syscall(SYS_pidfd_open, child, 0);
  if (read(pair[0], &theirs, sizeof theirs) == sizeof theirs) {
    int listener = (int)syscall(SYS_pidfd_getfd, root, theirs, 0);
    if (listener < 0 || write(pair[0], "g", 1) != 1) { perror("ftrace: listener"); kill(child, SIGKILL); }
    else {
      answer(listener, root);
      fclose(out);
      out = NULL;
      // A server the test left running lives on as it would untraced, and still needs its calls answered.
      if (fork() == 0) {
        setsid();
        sched_setaffinity(0, sizeof every, &every);
        for (int fd = 0; fd < 3; fd++) close(fd);
        for (int i = 0; i < 1024; i++) if (held[i]) let_go(i);
        dense = 0;
        answer(listener, -1);
        _exit(0);
      }
    }
  }
  if (waitpid(child, &st, 0) != child) return 125;
  return WIFEXITED(st) ? WEXITSTATUS(st) : 128 + WTERMSIG(st);
}
