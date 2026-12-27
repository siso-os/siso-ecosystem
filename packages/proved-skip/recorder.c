// rec.c: every input a process tree takes from outside itself. Grown from Bedrock's packages/deploy/ftrace.c (same listener).
//   rec <out-file> <cmd> [args...]
// One line for the first time each (kind, path) is met, in order, tab-parted:  kind  state  path
//   O open to read   D open as folder   A access   S stat   L lstat or readlink   X exec   I the program a #! line or ELF header names
//   W a write (made, changed, renamed, removed)   K connect to a unix socket   P/B a port of this machine asked / opened
//   N another machine   H a fact of the host (uname, cpus, memory, network)   ! something this recorder cannot follow: never keep the result
//   B is written when a server of this tree really listens there, with the port the kernel gave it.
//   T <what> <program>: it read the wall clock or random bytes. Those are no inputs that can be asked again, so such a result is not kept.
//   With $REC_WORLD=<second>-<seed> both are inputs instead: the wall clock starts at that second and runs on as fast as the real one (so a wait
//   ends and a duration is not 0), and random bytes come from the seed, another row of them for each program. T is then left for what we cannot
//   answer. Such a result says what happens in that world only: one run a day has to use the real one.
//   With $REC_CAGE=<number>-<us>-<us> beside it the run is alone in a cage (cage/cage.sh). Process numbers count up from that number, the free
//   space of a disk is one fixed answer, and ready.mjs gives the test's own code a clock that goes on by so many us at each look: the first of the two
//   for elapsed time, the second for the date. More than 1 us is a clock sped up, and then every other program's clock goes on so too.
//   Q <number> <program>: it asked for its process number there. No reason not to keep the run; two runs are compared by these lines.
//   R it left a program running: that one's calls after the end are not here. Harmless when only the exit code is kept.
//   Z <n> <path>, Y <n> <folder>: with $REC_BEFORE set, the old bytes and the old listing of what it was about to change, kept there as <n>.
//   M a file whose stat went to a program other than node or git: its times and inode count too. (Node says itself which it looked at: ready.mjs.)
// state is what the path was BEFORE the call went on: "-" when it was not there, else type:mode:size:mtime:ctime:inode.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <arpa/inet.h>
#include <limits.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <netinet/in.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/personality.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/time.h>
#include <poll.h>
#include <sys/ioctl.h>
#include <sys/syscall.h>
#include <sys/socket.h>
#include <stdint.h>
#include <time.h>
#include <sys/auxv.h>
#include <sys/random.h>
#include <asm/prctl.h>
#include <sys/uio.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <sys/statfs.h>
#include <linux/audit.h>
#include <elf.h>
#include <dirent.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

// syscall number, index of the path argument, index of the dirfd argument (-1: cwd), kind
struct sc { long nr; int path, dirfd; char kind; };
static const struct sc traced[] = {
  { SYS_openat, 1, 0, 'O' },     { SYS_openat2, 1, 0, 'O' },
  { SYS_newfstatat, 1, 0, 'S' }, { SYS_statx, 1, 0, 'S' },
  { SYS_faccessat, 1, 0, 'A' },  { SYS_faccessat2, 1, 0, 'A' },
  { SYS_readlinkat, 1, 0, 'L' }, { SYS_execve, 0, -1, 'X' },
  { SYS_execveat, 1, 0, 'X' },
  { SYS_unlinkat, 1, 0, 'W' },    { SYS_mkdirat, 1, 0, 'W' },
  { SYS_renameat, 1, 0, 'W' },    { SYS_renameat2, 1, 0, 'W' },
  { SYS_linkat, 3, 2, 'W' },      { SYS_symlinkat, 2, 1, 'W' },
  { SYS_fchmodat, 1, 0, 'W' },    { SYS_fchownat, 1, 0, 'W' },
  { SYS_utimensat, 1, 0, 'W' },   { SYS_truncate, 0, -1, 'W' },
  { SYS_connect, 1, -1, 'N' },    { SYS_sendto, 4, -1, 'N' },
  { SYS_sendmsg, 1, -1, 'm' },    { SYS_sendmmsg, 1, -1, 'm' },  { SYS_bind, 1, -1, 'B' },
  { SYS_getxattr, 0, -1, 'S' },   { SYS_lgetxattr, 0, -1, 'L' }, { SYS_listxattr, 0, -1, 'S' }, { SYS_llistxattr, 0, -1, 'L' },
  { SYS_fstat, 0, -1, 'F' }, // only in a fixed world, for the dates of what the run made
  { SYS_statfs, 0, -1, 'f' }, { SYS_fstatfs, 0, -1, 'f' },     { SYS_inotify_add_watch, 1, -1, 'S' }, { SYS_chdir, 0, -1, 'S' }, { SYS_mknodat, 1, 0, 'W' },
  { SYS_setxattr, 0, -1, 'W' },   { SYS_lsetxattr, 0, -1, 'W' },
  { SYS_listen, 0, -1, 'l' },     { SYS_socket, 0, -1, 's' },   { SYS_arch_prctl, 0, -1, 'v' },
  { SYS_clock_gettime, 0, -1, 't' }, { SYS_gettimeofday, 0, -1, 't' }, { SYS_time, 0, -1, 't' }, { SYS_adjtimex, 0, -1, 't' }, { SYS_clock_adjtime, 0, -1, 't' },
  { SYS_getrandom, 0, -1, 'r' },  { SYS_getpid, 0, -1, 'p' }, { SYS_getppid, 0, -1, 'p' },  { SYS_seccomp, 0, -1, 'q' },
  { SYS_uname, 0, -1, 'H' },      { SYS_sched_getaffinity, 0, -1, 'H' }, { SYS_sysinfo, 0, -1, 'H' },
  { SYS_io_uring_setup, 0, -1, '!' }, { SYS_open_by_handle_at, 0, -1, '!' }, { SYS_setns, 0, -1, '!' }, { SYS_pivot_root, 0, -1, '!' },
  { SYS_mount, 0, -1, '!' },      { SYS_chroot, 0, -1, '!' }, // from here on a path may name another file than it does for us
#ifdef SYS_open // x86_64 keeps the old names
  { SYS_open, 0, -1, 'O' },      { SYS_stat, 0, -1, 'S' },
  { SYS_lstat, 0, -1, 'L' },     { SYS_access, 0, -1, 'A' },
  { SYS_readlink, 0, -1, 'L' },  { SYS_mknod, 0, -1, 'W' }, { SYS_utime, 0, -1, 'W' }, { SYS_utimes, 0, -1, 'W' }, { SYS_lchown, 0, -1, 'W' },
  { SYS_unlink, 0, -1, 'W' }, { SYS_mkdir, 0, -1, 'W' }, { SYS_rename, 0, -1, 'W' }, { SYS_rmdir, 0, -1, 'W' }, { SYS_creat, 0, -1, 'W' },
  { SYS_link, 1, -1, 'W' }, { SYS_symlink, 1, -1, 'W' }, { SYS_chmod, 0, -1, 'W' }, { SYS_chown, 0, -1, 'W' },
#endif
};
#define NTRACED ((int)(sizeof traced / sizeof traced[0]))

static FILE *out;
static int world; // the clock and random bytes are fixed (below)
static const char *cage_us; static pid_t cage_from; // and the run is alone in a cage: how its clock goes on, and its first process number
static int64_t step_elapsed, step_date, steps; // ns that a look puts on a sped-up clock (0: not sped up), and the looks there were, by all programs

// The filter hands each path-taking call to us and lets every other one run at full speed. Unlike ptrace it adds no stop at a
// fork, an exec, an exit or a signal, and a test may still trace a program of its own.
static int install_filter(void) {
  struct sock_filter f[2 * NTRACED + 24];
  int n = 0;
  f[n++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch));
  f[n++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_X86_64, 1, 0);
  f[n++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_USER_NOTIF); // a 32-bit program numbers its calls differently
  f[n++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr));
#define ARG0 ((unsigned)offsetof(struct seccomp_data, args[0]))
#define ST(c, k) (struct sock_filter)BPF_STMT(c, k)
#define JEQ(k, t, e) (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, k, t, e)
  // The clocks that only count on (monotonic, processor time) run at full speed unless sped up; the wall clocks come to us.
  f[n++] = JEQ(SYS_clock_gettime, 0, 7); f[n++] = ST(BPF_LD | BPF_W | BPF_ABS, ARG0); f[n++] = JEQ(CLOCK_REALTIME, 4, 0); f[n++] = JEQ(CLOCK_REALTIME_COARSE, 3, 0);
  f[n++] = JEQ(CLOCK_REALTIME_ALARM, 2, 0); f[n++] = JEQ(CLOCK_TAI, 1, 0);
  f[n++] = ST(BPF_RET | BPF_K, step_elapsed ? SECCOMP_RET_USER_NOTIF : SECCOMP_RET_ALLOW); f[n++] = ST(BPF_RET | BPF_K, SECCOMP_RET_USER_NOTIF);
  // Plain sockets go on; each of their connects is seen. Every program sets its thread register once at its start (arch_prctl).
  f[n++] = JEQ(SYS_socket, 0, 5); f[n++] = ST(BPF_LD | BPF_W | BPF_ABS, ARG0); f[n++] = JEQ(AF_UNIX, 2, 0); f[n++] = JEQ(AF_INET, 1, 0); f[n++] = JEQ(AF_INET6, 0, 1);
  f[n++] = ST(BPF_RET | BPF_K, SECCOMP_RET_ALLOW); f[n++] = ST(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr));
  for (int i = 0; i < NTRACED; i++) {
    if (traced[i].kind == 'F' && !world) continue;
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

// All of a small file of /proc, NUL-ended; -1 when it does not fit.
static ssize_t slurp(pid_t pid, const char *name, char *buf, size_t cap) {
  char at[64];
  snprintf(at, sizeof at, "/proc/%d/%s", pid, name);
  int fd = open(at, O_RDONLY | O_CLOEXEC);
  size_t got = 0;
  ssize_t k = -1;
  while (fd >= 0 && got < cap - 1 && (k = read(fd, buf + got, cap - 1 - got)) > 0) got += (size_t)k;
  if (fd >= 0) close(fd);
  buf[got] = 0;
  return k ? -1 : (ssize_t)got;
}

// Each (kind, path) is written once: the first time, with the state it had then. The caller waits, so nothing it does can come first.
// The whole name decides, not its hash: two names with one hash would hide the second (holes/fnv.c finds such a pair in minutes).
static struct { uint64_t h; char *name; } *seen; static size_t nseen, cap;
static int first(char kind, const char *path) {
  uint64_t h = 1469598103934665603ull ^ (uint8_t)kind;
  for (const char *p = path; *p; p++) h = (h ^ (uint8_t)*p) * 1099511628211ull;
  if (nseen * 2 >= cap) {
    size_t old = cap; typeof(seen) o = seen; cap = cap ? cap * 2 : 1 << 15; seen = calloc(cap, sizeof *seen);
    if (!seen) { fputs("!\t-\tout of memory\n", out); fflush(out); _exit(125); }
    for (size_t i = 0; i < old; i++) if (o[i].name) { size_t j = o[i].h & (cap - 1); while (seen[j].name) j = (j + 1) & (cap - 1); seen[j] = o[i]; }
    free(o);
  }
  size_t j = h & (cap - 1);
  for (; seen[j].name; j = (j + 1) & (cap - 1)) if (seen[j].h == h && seen[j].name[0] == kind && !strcmp(seen[j].name + 1, path)) return 0;
  size_t n = strlen(path); char *copy = malloc(n + 2);
  if (!copy) { fputs("!\t-\tout of memory\n", out); fflush(out); _exit(125); }
  copy[0] = kind; memcpy(copy + 1, path, n + 1); seen[j].h = h; seen[j].name = copy; nseen++;
  return 1;
}
// What a run is about to change is kept as it was, in $REC_BEFORE/<n>: a program that reads a file and then writes it had the old bytes as input.
//   Z <n> <path> the file's old bytes, or a link's old target   Y <n> <folder> the names and types it held before the first change in it
static const char *before; static int nbefore;
static int before_file(char *at) { snprintf(at, PATH_MAX, "%s/%d", before, ++nbefore); return open(at, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600); }
static void lost(const char *why);
static void keep_before(const char *path) {
  if (!before || !strncmp(path, "/dev/", 5) || !strncmp(path, "/proc/", 6)) return;
  char at[PATH_MAX], up[PATH_MAX], b[1 << 16]; struct stat st; int to;
  snprintf(up, sizeof up, "%s", path); char *cut = strrchr(up, '/'); if (cut && cut != up) *cut = 0;
  int was = !lstat(path, &st);
  if (first('Y', up)) {
    DIR *d = opendir(up);
    if (d) {
      if ((to = before_file(at)) < 0) lost("the old listing could not be kept");
      else { for (struct dirent *e; (e = readdir(d));) if (strcmp(e->d_name, ".") && strcmp(e->d_name, "..")) dprintf(to, "%c%s%c", e->d_type == DT_REG ? 'f' : e->d_type == DT_DIR ? 'd' : e->d_type == DT_LNK ? 'l' : 'o', e->d_name, 0); close(to); fprintf(out, "Y\t%d\t%s\n", nbefore, up); }
      closedir(d);
    }
  }
  if (!was || !first('Z', path)) return;
  if (S_ISLNK(st.st_mode)) { ssize_t n = readlink(path, b, sizeof b); if ((to = before_file(at)) >= 0) { if (n > 0 && write(to, b, (size_t)n) != n) lost("an old link could not be kept"); close(to); fprintf(out, "Z\t%d\t%s\n", nbefore, path); } if (stat(path, &st) || !S_ISREG(st.st_mode)) return; lost("writes through a link"); return; }
  if (!S_ISREG(st.st_mode)) return;
  if (st.st_size > 64 << 20) { lost("overwrites a file of more than 64 MB"); return; }
  int from = open(path, O_RDONLY | O_CLOEXEC); ssize_t n = -1;
  if (from < 0 || (to = before_file(at)) < 0) { if (from >= 0) close(from); lost("the old bytes could not be kept"); return; }
  while ((n = read(from, b, sizeof b)) > 0) if (write(to, b, (size_t)n) != n) { n = -1; break; }
  close(from); close(to); if (n) lost("the old bytes could not be kept"); else fprintf(out, "Z\t%d\t%s\n", nbefore, path);
}
static void line(char kind, const char *path) {
  if (!first(kind, path)) return;
  if (kind == 'W') keep_before(path);
  struct stat st;
  if ((kind == 'L' || kind == 'W' ? lstat : stat)(path, &st)) { fprintf(out, "%c\t-\t%s\n", kind, path); return; }
  fprintf(out, "%c\t%x:%o:%lld:%lld.%09ld:%lld.%09ld:%llu\t%s\n", kind, (st.st_mode & S_IFMT) >> 12, st.st_mode & 07777, (long long)st.st_size,
    (long long)st.st_mtim.tv_sec, st.st_mtim.tv_nsec, (long long)st.st_ctim.tv_sec, st.st_ctim.tv_nsec, (unsigned long long)st.st_ino, path);
}
static void lost(const char *why) { fprintf(out, "!\t-\t%s\n", why); }

// The kernel itself opens the program after #! and the loader an ELF file names. No call shows it.
static void interpreter(const char *path, int depth) {
  char b[512]; int fd = depth > 4 ? -1 : open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return;
  ssize_t n = pread(fd, b, sizeof b - 1, 0);
  if (n > 2 && b[0] == '#' && b[1] == '!') {
    b[n] = 0; char *p = b + 2; p += strspn(p, " \t"); p[strcspn(p, " \t\r\n")] = 0;
    if (*p == '/') { line('I', p); interpreter(p, depth + 1); } else if (*p) lost("#! with no whole path");
  } else if (n >= (ssize_t)sizeof(Elf64_Ehdr) && !memcmp(b, ELFMAG, 4)) {
    Elf64_Ehdr *e = (void *)b; Elf64_Phdr ph;
    if (b[4] != ELFCLASS64) lost("a 32-bit program");
    else for (int i = 0; i < e->e_phnum && pread(fd, &ph, sizeof ph, (off_t)(e->e_phoff + (size_t)i * sizeof ph)) == sizeof ph; i++)
      if (ph.p_type == PT_INTERP) { char in[256]; ssize_t k = pread(fd, in, sizeof in - 1, (off_t)ph.p_offset); if (k > 0) { in[k] = 0; line('I', in); } }
  }
  close(fd);
}

// What we know of each running program. A node reads the wall clock and random bytes to start itself; what it does after ready.mjs has
// said so (a look at READY) is the test's. A program we did not see start counts as if it had started long ago.
#define READY "/.proved-skip/"
struct prog { pid_t pid; char node, git, sh, ready, bash, told; uint64_t kind, seed, drawn, looks; };
static struct prog *progs; static size_t nprogs, capprogs;
static struct prog *prog_at(pid_t pid) { for (size_t i = nprogs; i--;) if (progs[i].pid == pid) return &progs[i]; return NULL; }
static pid_t group_of(pid_t tid) {
  char b[4096]; if (prog_at(tid)) return tid;
  if (slurp(tid, "status", b, sizeof b) < 0) return tid;
  char *t = strstr(b, "\nTgid:"); return t ? (pid_t)atoi(t + 6) : tid;
}
static const char *exe_of(pid_t pid, char *b, size_t n) { char at[64]; snprintf(at, sizeof at, "/proc/%d/exe", pid); ssize_t k = readlink(at, b, n - 1); b[k > 0 ? k : 0] = 0; char *s = strrchr(b, '/'); return s ? s + 1 : b; }
// Is this word in what the program was started with (its arguments or its environment)? 1 when it could not be read: then expect the worst.
static int started_with(pid_t pid, const char *name, const char *word) {
  static char b[1 << 21]; ssize_t n = slurp(pid, name, b, sizeof b);
  return n < 0 || memmem(b, (size_t)n, word, strlen(word)) != NULL;
}
// The fixed world. Each program draws its random bytes from a row of its own: fixed by the seed, by what started it, by its words, and by how many
// with the same words that one had started before. Two that are alike get two rows, as two real ones would.
#ifndef GRND_INSECURE
#define GRND_INSECURE 4
#endif
static int64_t world_starts, began, wall; static uint64_t world_seed;
static uint64_t mix(uint64_t x) { x += 0x9e3779b97f4a7c15u; x = (x ^ x >> 30) * 0xbf58476d1ce4e5b9u; x = (x ^ x >> 27) * 0x94d049bb133111ebu; return x ^ x >> 31; }
static int64_t running(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1000000000LL + t.tv_nsec; }
static void row_of(struct prog *p) {
  static char b[1 << 21]; uint64_t from = world_seed; char *up; pid_t parent = 0;
  if (slurp(p->pid, "status", b, 1 << 16) >= 0 && (up = strstr(b, "\nPPid:"))) parent = (pid_t)atoi(up + 6);
  struct prog *by = parent ? prog_at(parent) : NULL; if (by) from = by->seed;
  ssize_t n = slurp(p->pid, "cmdline", b, sizeof b);
  for (ssize_t i = 0; i < n; i++) from = mix(from ^ (unsigned char)b[i]);
  uint64_t same = 0; for (size_t i = 0; i < nprogs; i++) same += &progs[i] != p && progs[i].kind == from;
  p->kind = from; p->seed = mix(from ^ mix(same)); p->drawn = 0;
}
static void draw(struct prog *p, unsigned char *to, size_t n) { for (size_t i = 0; i < n; i += 8) { uint64_t x = mix(p->seed ^ mix(++p->drawn)); memcpy(to + i, &x, n - i < 8 ? n - i : 8); } }
static int put(pid_t pid, unsigned long addr, const void *from, size_t n) {
  struct iovec l = { (void *)(uintptr_t)from, n }, r = { (void *)addr, n }; return process_vm_writev(pid, &l, 1, &r, 1, 0) == (ssize_t)n;
}
// The kernel hands each new program 16 random bytes without being asked; Go orders its maps by them.
static void handed_over(struct prog *p) {
  unsigned long aux[128]; unsigned char b[16]; char at[64]; snprintf(at, sizeof at, "/proc/%d/auxv", p->pid);
  int fd = open(at, O_RDONLY | O_CLOEXEC); ssize_t n = fd < 0 ? -1 : read(fd, aux, sizeof aux); if (fd >= 0) close(fd);
  for (ssize_t i = 0; i + 1 < n / 8; i += 2) if (aux[i] == AT_RANDOM) { draw(p, b, sizeof b); if (put(p->pid, aux[i + 1], b, sizeof b)) return; }
  lost("the random bytes the kernel hands over could not be fixed");
}
// The program's row; one that never started here (a fork that runs on without an exec) gets one now.
static struct prog *drawing(pid_t tid) {
  pid_t pid = group_of(tid); struct prog *p = prog_at(pid); if (p) return p;
  if (nprogs == capprogs && !(progs = realloc(progs, (capprogs = capprogs ? capprogs * 2 : 256) * sizeof *progs))) _exit(125);
  p = &progs[nprogs++]; *p = (struct prog){ .pid = pid, .ready = 1 }; row_of(p); return p;
}
static int counts_on(__u64 clock) { return clock != CLOCK_REALTIME && clock != CLOCK_REALTIME_COARSE && clock != CLOCK_REALTIME_ALARM && clock != CLOCK_TAI; }
// Answers the call ourselves: 1 when `say` holds the answer, 0 when the kernel must (and then it is written down as before).
static int from_the_world(const struct seccomp_notif *ask, struct seccomp_notif_resp *say) {
  const struct seccomp_data *c = &ask->data; pid_t pid = (pid_t)ask->pid; const __u64 *a = c->args;
  if (!world || c->arch != AUDIT_ARCH_X86_64) return 0;
  int64_t now = world_starts * 1000000000LL + running() - began;
  // In a cage only whole seconds go by as the real ones do, so that a wait ends. Below that it is this program's count of looks, in us.
  if (cage_us && (c->nr == SYS_clock_gettime || c->nr == SYS_gettimeofday)) now = now / 1000000000 * 1000000000 + (int64_t)(++drawing(pid)->looks % 1000000) * 1000;
  // Sped up, each look by any program puts a step on it, so that what took no time at all took long, whether one program looked twice or two once.
  // A node with ready.mjs is left out: the test's own code there has that clock already, and this one is for node itself.
  if (step_elapsed && c->nr == SYS_clock_gettime && counts_on(a[0])) {
    struct timespec t; if (drawing(pid)->told || !a[1] || ((int)a[0] > CLOCK_TAI) || clock_gettime(a[0] == CLOCK_BOOTTIME ? CLOCK_BOOTTIME : CLOCK_MONOTONIC, &t)) return 0;
    int64_t at = t.tv_sec * 1000000000LL + t.tv_nsec + ++steps * step_elapsed; t = (struct timespec){ at / 1000000000, at % 1000000000 };
    return put(pid, a[1], &t, sizeof t);
  }
  if (step_date && (c->nr == SYS_clock_gettime || c->nr == SYS_gettimeofday || c->nr == SYS_time) && !drawing(pid)->told) now += ++steps * step_date;
  if (c->nr == SYS_clock_gettime && (a[0] == CLOCK_REALTIME || a[0] == CLOCK_REALTIME_COARSE)) { struct timespec t = { now / 1000000000, now % 1000000000 }; return a[1] && put(pid, a[1], &t, sizeof t); }
  if (c->nr == SYS_gettimeofday) { struct timeval t = { now / 1000000000, now % 1000000000 / 1000 }; return a[0] && !a[1] && put(pid, a[0], &t, sizeof t); }
  if (c->nr == SYS_time) { time_t t = now / 1000000000; say->val = t; return !a[0] || put(pid, a[0], &t, sizeof t); }
  if (c->nr == SYS_getrandom && !(a[2] & ~(__u64)(GRND_NONBLOCK | GRND_RANDOM | GRND_INSECURE))) {
    static unsigned char b[1 << 16]; size_t n = a[1] < sizeof b ? a[1] : sizeof b; // more than this: it is told how many it got, and asks for the rest
    draw(drawing(pid), b, n); say->val = (__s64)n; return !n || put(pid, a[0], b, n);
  }
  // ready.mjs asks where this link leads: the seed for what node draws without the kernel.
  if (c->nr == SYS_readlink) {
    char path[32], word[64]; unsigned char b[16];
    if (read_str(pid, a[0], path, sizeof path) || a[2] < 32) return 0;
    if (cage_us && !strcmp(path, "/.proved-skip/cage")) { // how its clock goes on, and the second it starts at
      int n = snprintf(word, sizeof word, "%s-%lld", cage_us, (long long)world_starts);
      if (n >= (int)sizeof word || (__u64)n > a[2]) return 0;
      say->val = n; return put(pid, a[1], word, (size_t)n);
    }
    if (strcmp(path, "/.proved-skip/seed")) return 0;
    draw(drawing(pid), b, sizeof b); for (int i = 0; i < 16; i++) snprintf(word + 2 * i, 3, "%02x", b[i]);
    say->val = 32; return put(pid, a[1], word, 32);
  }
  return 0;
}

// /dev/urandom, opened to read: the program gets a file with the next MiB of its row in that place. One that reads on finds an end, which the real
// one never has. 1 when it was answered here.
static int random_file(int listener, const struct seccomp_notif *ask) {
  const struct seccomp_data *c = &ask->data; char path[16]; static unsigned char b[1 << 20]; pid_t pid = (pid_t)ask->pid;
  int at = c->nr == SYS_openat;
  if (!world || c->arch != AUDIT_ARCH_X86_64 || (!at && c->nr != SYS_open) || (c->args[at + 1] & (O_WRONLY | O_RDWR | O_PATH))) return 0;
  if (read_str(pid, c->args[at], path, sizeof path) || (strcmp(path, "/dev/urandom") && strcmp(path, "/dev/random"))) return 0;
  int fd = memfd_create("random", MFD_CLOEXEC); if (fd < 0) return 0;
  draw(drawing(pid), b, sizeof b);
  struct seccomp_notif_addfd give = { .id = ask->id, .flags = SECCOMP_ADDFD_FLAG_SEND, .srcfd = (__u32)fd, .newfd_flags = c->args[at + 1] & O_CLOEXEC };
  int done = write(fd, b, sizeof b) == (ssize_t)sizeof b && lseek(fd, 0, SEEK_SET) == 0 && ioctl(listener, SECCOMP_IOCTL_NOTIF_ADDFD, &give) >= 0;
  close(fd); return done;
}

// A file that was written or looked at since the run began has a date of the real clock. It is shown as that moment on the fixed one. Any other date is
// left as it is: it was there before (then the file's dates are an input), or a program set it.
static int shown(int64_t *sec, int64_t *ns) {
  struct timespec n; clock_gettime(CLOCK_REALTIME, &n); int64_t t = *sec * 1000000000LL + *ns;
  if (t < wall - 10000000 || t > n.tv_sec * 1000000000LL + n.tv_nsec) return 0; // files are dated by the last tick, up to 10 ms back
  t += world_starts * 1000000000LL - wall; *sec = t / 1000000000; *ns = cage_us ? 0 : t % 1000000000; return 1;
}
// In a cage a file that was there before has the day before for every date but its mtime: when it was put on this machine says nothing about it.
// git goes by those dates to know its own index again, and is left alone; it tells nobody.
static int put_here(int64_t *sec, int64_t *ns) { *sec = world_starts - 86400; *ns = 0; return 1; }
// Whole seconds alone would hide an edit right after a look. So in a cage the n-th date a file is seen to have is n ms into its second, whatever the
// clock said (the kernel gives a change after a look another date, always). Which of two files is the newer within one second is not told.
static int64_t nth_date(uint64_t dev, uint64_t ino, int which, int64_t at) {
  enum { ROOM = 1 << 20 }; static struct { uint64_t dev, ino; int64_t last; int which, n; } seen[ROOM];
  size_t i = (size_t)(((ino * 2 + (uint64_t)which) * 0x9E3779B97F4A7C15ULL ^ dev * 0x2545F4914F6CDD1DULL) >> 40) % ROOM;
  for (size_t k = 0; k < ROOM; k++, i = (i + 1) % ROOM) {
    if (!seen[i].n) { seen[i].dev = dev; seen[i].ino = ino; seen[i].which = which; seen[i].last = at; seen[i].n = 1; return 1000000; }
    if (seen[i].dev != dev || seen[i].ino != ino || seen[i].which != which) continue;
    if (seen[i].last != at && seen[i].n < 999) { seen[i].last = at; seen[i].n++; }
    return seen[i].n * 1000000LL;
  }
  return 0;
}
static int dates(const struct seccomp_notif *ask) {
  const struct seccomp_data *c = &ask->data; const __u64 *a = c->args; pid_t pid = (pid_t)ask->pid; char path[PATH_MAX] = "", at[PATH_MAX + 64];
  if (!world || c->arch != AUDIT_ARCH_X86_64) return 0;
  int x = c->nr == SYS_statx, f = c->nr == SYS_fstat, two = x || c->nr == SYS_newfstatat, flags = x ? (int)a[2] : two ? (int)a[3] : c->nr == SYS_lstat ? AT_SYMLINK_NOFOLLOW : 0;
  if (!two && !f && c->nr != SYS_stat && c->nr != SYS_lstat) return 0;
  int dfd = two || f ? (int)a[0] : AT_FDCWD; unsigned long name = two ? a[1] : f ? 0 : a[0], to = x ? a[4] : two ? a[2] : a[1];
  if (name && read_str(pid, name, path, sizeof path)) return 0;
  if (!strncmp(path, "/proc", 5)) return 0; // another one for us than for it
  if (!path[0]) { // the open file itself
    if (!f && !(flags & AT_EMPTY_PATH)) return 0;
    if (dfd == AT_FDCWD) snprintf(at, sizeof at, "/proc/%d/cwd", pid); else snprintf(at, sizeof at, "/proc/%d/fd/%d", pid, dfd);
    flags &= ~(AT_EMPTY_PATH | AT_SYMLINK_NOFOLLOW);
  } else if (path[0] == '/') snprintf(at, sizeof at, "%s", path);
  else if (dfd == AT_FDCWD) snprintf(at, sizeof at, "/proc/%d/cwd/%s", pid, path); else snprintf(at, sizeof at, "/proc/%d/fd/%d/%s", pid, dfd, path);
  int64_t s, n; int any = 0; struct prog *by = cage_us ? prog_at(group_of(pid)) : NULL; int fixed = cage_us && !(by && by->git);
  if (x) {
    struct statx v; if (statx(AT_FDCWD, at, flags, (unsigned)a[3], &v)) return 0;
    struct statx_timestamp *all[] = { &v.stx_atime, &v.stx_btime, &v.stx_ctime, &v.stx_mtime };
    s = v.stx_ctime.tv_sec; n = v.stx_ctime.tv_nsec; int old = fixed && !shown(&s, &n);
    for (int i = 0; i < 4; i++) { s = all[i]->tv_sec; n = all[i]->tv_nsec; if (old && i < 3 ? put_here(&s, &n) : shown(&s, &n)) { if (cage_us && !old && i > 1) n = nth_date((uint64_t)v.stx_dev_major << 32 | v.stx_dev_minor, v.stx_ino, i, all[i]->tv_sec * 1000000000LL + all[i]->tv_nsec); any = 1; all[i]->tv_sec = s; all[i]->tv_nsec = (__u32)n; } }
    return any && put(pid, to, &v, sizeof v);
  }
  struct stat v; if (fstatat(AT_FDCWD, at, &v, flags)) return 0;
  struct timespec *all[] = { &v.st_atim, &v.st_ctim, &v.st_mtim };
  s = v.st_ctim.tv_sec; n = v.st_ctim.tv_nsec; int old = fixed && !shown(&s, &n);
  for (int i = 0; i < 3; i++) { s = all[i]->tv_sec; n = all[i]->tv_nsec; if (old && i < 2 ? put_here(&s, &n) : shown(&s, &n)) { if (cage_us && !old && i > 0) n = nth_date((uint64_t)major(v.st_dev) << 32 | minor(v.st_dev), v.st_ino, i + 1, all[i]->tv_sec * 1000000000LL + all[i]->tv_nsec); any = 1; all[i]->tv_sec = s; all[i]->tv_nsec = n; } }
  return any && put(pid, to, &v, sizeof v);
}

// In a cage: how full a disk is, is one answer. What kind it is comes from the cage's own mounts.
static int disk(const struct seccomp_notif *ask) {
  const struct seccomp_data *c = &ask->data; pid_t pid = (pid_t)ask->pid; char path[PATH_MAX], at[PATH_MAX + 64]; struct statfs v;
  if (!cage_us || c->arch != AUDIT_ARCH_X86_64 || (c->nr != SYS_statfs && c->nr != SYS_fstatfs)) return 0;
  if (c->nr == SYS_fstatfs) snprintf(at, sizeof at, "/proc/%d/fd/%d", pid, (int)c->args[0]);
  else if (read_str(pid, c->args[0], path, sizeof path) || !path[0]) return 0;
  else if (path[0] == '/') snprintf(at, sizeof at, "%s", path); else snprintf(at, sizeof at, "/proc/%d/cwd/%s", pid, path);
  if (statfs(at, &v)) return 0;
  v.f_blocks = 26214400; v.f_bfree = v.f_bavail = 20971520; v.f_files = 6553600; v.f_ffree = 6000000; v.f_bsize = v.f_frsize = 4096; memset(&v.f_fsid, 0, sizeof v.f_fsid);
  return put(pid, c->args[1], &v, sizeof v);
}

// The vDSO answers the clock inside the program, where no filter looks. At each program's start its functions are made to ask the kernel.
static size_t vdso_at[8]; static unsigned vdso_nr[8]; static int nvdso = -1;
static void vdso_map(void) {
  nvdso = 0; const char *v = (void *)getauxval(AT_SYSINFO_EHDR); if (!v) return;
  const Elf64_Ehdr *e = (void *)v; const Elf64_Phdr *ph = (void *)(v + e->e_phoff); const Elf64_Dyn *d = NULL;
  for (int i = 0; i < e->e_phnum; i++) if (ph[i].p_type == PT_DYNAMIC) d = (void *)(v + ph[i].p_offset);
  const Elf64_Sym *sym = NULL; const char *str = NULL;
  for (; d && d->d_tag; d++) { if (d->d_tag == DT_SYMTAB) sym = (void *)(v + d->d_un.d_ptr); if (d->d_tag == DT_STRTAB) str = v + d->d_un.d_ptr; }
  const Elf64_Shdr *sh = (void *)(v + e->e_shoff);
  for (int i = 0; sym && str && i < e->e_shnum; i++) if (sh[i].sh_type == SHT_DYNSYM) for (size_t k = 0; k < sh[i].sh_size / sizeof *sym; k++) {
    static const struct { const char *n; unsigned nr; } want[] = { { "__vdso_clock_gettime", SYS_clock_gettime }, { "__vdso_gettimeofday", SYS_gettimeofday }, { "__vdso_time", SYS_time }, { "__vdso_getrandom", 318 } };
    for (size_t w = 0; w < 4; w++) if (!strcmp(str + sym[k].st_name, want[w].n) && nvdso < 8) { vdso_at[nvdso] = sym[k].st_value; vdso_nr[nvdso++] = want[w].nr; }
  }
}
static void vdso_off(pid_t pid) {
  unsigned long aux[128]; char at[64]; uint64_t base = 0; if (nvdso < 0) vdso_map();
  snprintf(at, sizeof at, "/proc/%d/auxv", pid); int fd = open(at, O_RDONLY | O_CLOEXEC); ssize_t n = fd < 0 ? -1 : read(fd, aux, sizeof aux); if (fd >= 0) close(fd);
  for (ssize_t i = 0; i + 1 < n / 8; i += 2) if (aux[i] == AT_SYSINFO_EHDR) base = aux[i + 1];
  if (n <= 0 || !nvdso) { lost("the clock inside the program could not be turned off"); return; }
  if (!base) return; // it has none
  snprintf(at, sizeof at, "/proc/%d/mem", pid); fd = open(at, O_RDWR | O_CLOEXEC);
  for (int i = 0; i < nvdso; i++) { // mov $nr,%eax; syscall; ret
    unsigned char c[8] = { 0xb8, 0, 0, 0, 0, 0x0f, 0x05, 0xc3 }; if (vdso_nr[i] == 318) { memcpy(c + 1, &(uint32_t){ 318 }, 4); }  else memcpy(c + 1, &vdso_nr[i], 4);
    // vgetrandom asked with (NULL, 0, 0, state, ~0) is asking for its layout: -ENOSYS sends libc to the plain call.
    if (vdso_nr[i] == 318) memcpy(c, (unsigned char[]){ 0x48, 0xc7, 0xc0, 0xda, 0xff, 0xff, 0xff, 0xc3 }, 8);
    if (fd < 0 || pwrite(fd, c, 8, (off_t)(base + vdso_at[i])) != 8) { lost("the clock inside the program could not be turned off"); break; }
  }
  if (fd >= 0) close(fd);
}
static int hooked(pid_t pid) { // is ready.mjs the first thing it loads? What NODE_OPTIONS names comes before what the arguments name
  static char b[1 << 21]; ssize_t n = slurp(pid, "environ", b, sizeof b); const char *key = "NODE_OPTIONS=--require=";
  for (char *v = b; n > 0 && v < b + n; v += strlen(v) + 1) if (!strncmp(v, key, strlen(key))) {
    char *file = v + strlen(key); size_t len = strcspn(file, " ");
    return len > 9 && !memcmp(file + len - 9, "/ready.mjs" + 1, 9) && !started_with(pid, "cmdline", "--snapshot-blob");
  }
  return 0;
}
// The process number is another one each time. A plain shell asks for it at every start, so it counts only when its words hold $$ or PPID;
// git asks for it to name its temporary files (assumed not to matter); of node ready.mjs tells. Of any other program each call counts.
// In a cage the numbers start at one place and nobody else takes any, so there it is only noted which one was seen.
static void numbered(pid_t pid, const char *who) {
  char l[PATH_MAX + 32]; snprintf(l, sizeof l, cage_us ? "%2$d %1$s" : "process number %1$s", who, pid);
  if (first(cage_us ? 'Q' : 'T', l)) fprintf(out, "%c\t-\t%s\n", cage_us ? 'Q' : 'T', l);
}
// pgrep -n, -o, --newest, --oldest, --older: one of its own words, not a piece of the name it looks for.
static int asks_age(pid_t pid) {
  static char b[1 << 21]; ssize_t n = slurp(pid, "cmdline", b, sizeof b);
  for (char *w = b; n > 0 && w < b + n; w += strlen(w) + 1) if (w[0] == '-' && (w[1] == '-' ? w[2] == 'n' || w[2] == 'o' : strpbrk(w, "no") != NULL)) return 1;
  return n <= 0;
}
static void untold(const char *what, const char *who) { char l[PATH_MAX + 64]; snprintf(l, sizeof l, "%s %s", what, who); if (first('T', l)) fprintf(out, "T\t-\t%s\n", l); }
// OpenSSL stirs the processor's own counter into what it draws, and no filter sees that. libdw.so gives a program that is linked with it the kernel's
// bytes instead, which are fixed; without libdw.so, and for keys OpenSSL makes inside itself, nothing is.
static int stirs(pid_t pid, const char *exe) {
  static char b[1 << 21]; if (!strcmp(exe, "openssl")) return 1;
  ssize_t n = slurp(pid, "maps", b, sizeof b); return n < 0 || (memmem(b, (size_t)n, "/libcrypto", 10) && !memmem(b, (size_t)n, "/libdw.so", 9));
}
// bash seeds $RANDOM with its number and the microsecond.
static int bash_draws(const char *b, size_t n) { return memmem(b, n, "RANDOM", 6) || memmem(b, n, "EPOCHREALTIME", 13) || memmem(b, n, "SECONDS", 7); }
static int script_asks(const char *path, int bash) {
  static char b[1 << 21]; struct stat st; int fd = !stat(path, &st) && S_ISREG(st.st_mode) ? open(path, O_RDONLY | O_CLOEXEC) : -1;
  if (fd < 0) return 0;
  ssize_t n = read(fd, b, sizeof b); close(fd);
  if (n >= 4 && !memcmp(b, ELFMAG, 4)) return 0; // a library it is linked with, not a script
  if (bash) return n == (ssize_t)sizeof b || (n > 0 && bash_draws(b, (size_t)n));
  return n == (ssize_t)sizeof b || (n > 0 && (memmem(b, (size_t)n, "$$", 2) || memmem(b, (size_t)n, "PPID", 4) || memmem(b, (size_t)n, "/proc/self", 10)));
}
static void program_starts(pid_t pid) {
  char b[PATH_MAX]; struct prog *p = prog_at(pid);
  if (!p) { if (nprogs == capprogs && !(progs = realloc(progs, (capprogs = capprogs ? capprogs * 2 : 256) * sizeof *progs))) _exit(125); p = &progs[nprogs++]; }
  const char *e = exe_of(pid, b, sizeof b); *p = (struct prog){ pid, !strcmp(e, "node"), !strcmp(e, "git"), !strcmp(e, "sh") || !strcmp(e, "dash"), 0, .bash = !strcmp(e, "bash") };
  if (p->sh && (started_with(pid, "cmdline", "$$") || started_with(pid, "cmdline", "PPID"))) numbered(pid, "sh");
  if (cage_us && p->bash && (started_with(pid, "cmdline", "RANDOM") || started_with(pid, "cmdline", "EPOCHREALTIME") || started_with(pid, "cmdline", "SECONDS"))) untold("random", "bash ($RANDOM)");
  if (world) { row_of(p); handed_over(p); }
  // A node told to load ready.mjs runs no code of the test's before that. One that was not told is taken for ready: all it reads counts.
  p->told = p->node && hooked(pid); if (p->node && !p->told) p->ready = 1;
  vdso_off(pid);
}
static void untimed(pid_t tid, const char *what, long nr) {
  char b[PATH_MAX], l[PATH_MAX + 32]; pid_t pid = group_of(tid); struct prog *p = prog_at(pid);
  if (p && p->node && !p->ready) return;
  // git asks gettimeofday() at every start, for its own trace. The dates it writes come from time(), and dates in words ("2 weeks ago") are
  // worked out from gettimeofday(): a git with such words in its arguments counts.
  if (p && p->git && nr == SYS_gettimeofday) {
    static const char *const words[] = { "since", "until", "before", "after", "date", "ago", "expire", "@{", "gc", "maintenance", "prune", "reflog" }; int dated = 0;
    for (size_t i = 0; i < sizeof words / sizeof *words; i++) dated |= started_with(pid, "cmdline", words[i]);
    if (!dated) return;
  }
  snprintf(l, sizeof l, "%s %s", what, exe_of(pid, b, sizeof b)); if (first('T', l)) fprintf(out, "T\t-\t%s\n", l);
}

// These look a file up for its type, mode and owner only, whatever their arguments; they print no time and choose by none.
static int no_times(pid_t pid) { char b[PATH_MAX]; const char *e = exe_of(pid, b, sizeof b); return !strcmp(e, "rm") || !strcmp(e, "mkdir") || !strcmp(e, "rmdir") || !strcmp(e, "cat") || !strcmp(e, "ln") || !strcmp(e, "chmod"); }

static const char *tree; // $REC_TREE
static void emit_path(pid_t pid, char kind, unsigned long addr, int dfd) {
  char path[PATH_MAX], base[PATH_MAX], whole[2 * PATH_MAX], link[64];
  if (!addr) return; // names no file: rg and other Rust programs only ask whether the call exists
  if (read_str(pid, addr, path, sizeof path)) { lost(strerror(errno)); return; }
  if (strpbrk(path, "\n\t")) { lost("a path with a line break or a tab"); return; }
  if (!path[0]) return; // about an open file: its opening was seen
  if (!strncmp(path, READY, sizeof READY - 1)) { // ready.mjs speaks to us: "ready", or what the test's own code did that no call shows
    const char *w = path + sizeof READY - 1; struct prog *p = prog_at(group_of(pid));
    if (!strcmp(w, "seed") || !strcmp(w, "cage")) return; // the real world: ready.mjs asked for a seed, and there is none
    if (!strcmp(w, "ready")) { if (p) p->ready = 1; } else if (cage_us && !strcmp(w, "process number node")) numbered(group_of(pid), "node"); else if (*w == 'M') { if (first('M', w + 1)) fprintf(out, "M\t-\t%s\n", w + 1); }
    else if (first('T', w)) fprintf(out, "T\t-\t%s\n", w);
    return;
  }
  if (path[0] == '/') snprintf(whole, sizeof whole, "%s", path);
  else {
    if (dfd == AT_FDCWD) snprintf(link, sizeof link, "/proc/%d/cwd", pid);
    else snprintf(link, sizeof link, "/proc/%d/fd/%d", pid, dfd);
    ssize_t n = readlink(link, base, sizeof base - 1);
    if (n <= 0) { lost("dirfd"); return; }
    base[n] = 0;
    snprintf(whole, sizeof whole, "%s/%s", base, path);
  }
  if (!strncmp(whole, "/proc/self/", 11)) { if (snprintf(base, sizeof base, "/proc/%d/%s", pid, whole + 11) >= (int)sizeof base) { lost("a path too long"); return; } strcpy(whole, base); }
  // Every node reads this at its start for the size of the machine. Free memory, asked for later, counts as the whole file and never stays the same.
  if (!strcmp(whole, "/proc/meminfo")) { struct prog *p = prog_at(group_of(pid)); if (p && p->node && !p->ready) { if (first('H', "memory")) fprintf(out, "H\t-\tmemory\n"); return; } }
  // Every opening of a file of the tree is counted: a file opened just as often as node loaded it was read by nothing else. What
  // any other program looks at is named too (G): node's loader is the only reader that tells what it did with a file.
  if (tree && strchr("OSLA", kind) && !strncmp(whole, tree, strlen(tree)) && !strstr(whole, "/node_modules/")) {
    if (kind == 'O') fprintf(out, "C\t-\t%s\n", whole);
    snprintf(link, sizeof link, "/proc/%d/exe", pid);
    ssize_t n = readlink(link, base, sizeof base - 1);
    if ((n < 5 || memcmp(base + n - 5, "/node", 5)) && first('G', whole)) fprintf(out, "G\t-\t%s\n", whole);
  }
  // Its own number, and how it is doing, through /proc.
  if (!strncmp(whole, "/proc/", 6)) {
    static const char *const names[] = { "stat", "status", "statm", "io", "schedstat", "sched" }; const char *t = strrchr(whole, '/') + 1; char b[PATH_MAX];
    pid_t of = group_of(pid); struct prog *p = prog_at(of); int asks = !strcmp(whole, "/proc/self") || !strcmp(whole, "/proc/thread-self"), fares = 0;
    for (size_t i = 0; kind == 'O' && strcmp(whole, "/proc/stat") && i < sizeof names / sizeof *names; i++) fares |= !strcmp(t, names[i]);
    if ((asks || fares) && strchr("OLD", kind) && !(p && p->node && !p->ready)) {
      const char *who = exe_of(of, b, sizeof b);
      // These files also say when it started and what it used, and a cage fixes neither. pgrep reads them for the name, unless asked for an age.
      int name_only = (!strcmp(who, "pgrep") || !strcmp(who, "pkill")) && !asks_age(of);
      if (cage_us && fares && !name_only) { snprintf(base, sizeof base, "%.100s (%.10s)", who, t); untold("process-state", base); } else numbered(of, who);
    }
  }
  line(kind, whole);
  if (kind == 'O') { struct prog *p = prog_at(group_of(pid)); if (p && p->sh && script_asks(whole, 0)) numbered(p->pid, "sh"); if (cage_us && p && p->bash && script_asks(whole, 1)) untold("random", "bash ($RANDOM)"); }
  if (kind == 'S' || kind == 'L') { struct prog *p = prog_at(group_of(pid)); if ((!p || (!p->node && !p->git)) && !no_times(group_of(pid)) && first('M', whole)) fprintf(out, "M\t-\t%s\n", whole); }
  if (kind == 'X') interpreter(whole, 0);
}

static void emit_addr(pid_t pid, char kind, unsigned long at) {
  union { sa_family_t family; struct sockaddr_in v4; struct sockaddr_in6 v6; struct sockaddr_un here; } to;
  char b[128];
  if (!at) return;
  memset(&to, 0, sizeof to);
  if (!copy_arg(pid, at, &to.family, sizeof to.family) || (to.family == AF_INET && !copy_arg(pid, at, &to.v4, sizeof to.v4))
      || (to.family == AF_INET6 && !copy_arg(pid, at, &to.v6, 24))) { lost("sockaddr"); return; }
  if (to.family == AF_UNSPEC) return;
  if (to.family == AF_NETLINK) { if (first('H', "network")) fprintf(out, "H\t-\tnetwork\n"); return; }
  if (to.family == AF_UNIX) {
    char c;
    if (!copy_arg(pid, at + offsetof(struct sockaddr_un, sun_path), &c, 1)) { lost("sockaddr"); return; }
    if (c) emit_path(pid, kind == 'B' ? 'W' : 'K', at + offsetof(struct sockaddr_un, sun_path), AT_FDCWD);
    else if (kind != 'B') lost("a socket with a name and no path");
    return;
  }
  if (to.family != AF_INET && to.family != AF_INET6) { lost("another kind of network"); return; }
  int port = ntohs(to.v4.sin_port);
  const uint8_t *ip4 = to.family == AF_INET ? (uint8_t *)&to.v4.sin_addr : IN6_IS_ADDR_V4MAPPED(&to.v6.sin6_addr) ? to.v6.sin6_addr.s6_addr + 12 : NULL;
  if (kind == 'B') return; // whose port it is, listen() tells: a bind can fail because another server has it
  if (!port) return; // a name lookup sorting its answers: nothing is sent
  if ((ip4 && (ip4[0] == 127 || !(ip4[0] | ip4[1] | ip4[2] | ip4[3])))
      || (to.family == AF_INET6 && (IN6_IS_ADDR_LOOPBACK(&to.v6.sin6_addr) || IN6_IS_ADDR_UNSPECIFIED(&to.v6.sin6_addr)))) {
    snprintf(b, sizeof b, "%d", port); if (first('P', b)) fprintf(out, "P\t-\t%s\n", b); return;
  }
  char ip[INET6_ADDRSTRLEN] = "?";
  inet_ntop(to.family, to.family == AF_INET ? (void *)&to.v4.sin_addr : (void *)&to.v6.sin6_addr, ip, sizeof ip);
  snprintf(b, sizeof b, "%s port %d", ip, port); if (first('N', b)) fprintf(out, "N\t-\t%s\n", b);
}

static void on_syscall(pid_t pid, const struct seccomp_data *call) {
  if (call->arch != AUDIT_ARCH_X86_64) { lost("a 32-bit call"); return; }
  const struct sc *s = NULL;
  for (int i = 0; i < NTRACED; i++)
    if (traced[i].nr == (long)call->nr) { s = &traced[i]; break; }
  if (!s) return;
  unsigned long a[6];
  for (int i = 0; i < 6; i++) a[i] = call->args[i];
  if (s->kind == '!') {
    char to[PATH_MAX]; // Chrome locks its pages into this empty folder, from where they see no file at all
    if (s->nr == SYS_io_uring_setup) return; // refused
    if (s->nr != SYS_chroot || read_str(pid, a[0], to, sizeof to) || strncmp(to, "/proc/self/fdinfo", 17)) lost("another view of the disk");
    return;
  }
  if (s->kind == 'q') { // a tracer like this one: Linux allows one per program, so its own start fails under us. Say why.
    char b[PATH_MAX], l[PATH_MAX + 40];
    if (a[0] == SECCOMP_SET_MODE_FILTER && (a[1] & SECCOMP_FILTER_FLAG_NEW_LISTENER)) { snprintf(l, sizeof l, "a tracer of its own, started by %s", exe_of(group_of(pid), b, sizeof b)); lost(l); }
    return;
  }
  if (s->kind == 'v') { if (a[0] == ARCH_SET_FS) program_starts(pid); return; }
  if (s->kind == 't') { if (s->nr != SYS_clock_gettime || !counts_on(a[0])) untimed(pid, "clock", s->nr); return; }
  // 8 bytes without waiting: libc's own, for the name of a new temporary file or its heap. git asks for 8 at a time for such names alone
  // (git_mkstemps_mode in its wrapper.c), and for 4 where chance decides something (git_rand). Such names are assumed not to matter.
  if (s->kind == 'r') {
    struct prog *p = a[1] == 8 ? prog_at(group_of(pid)) : NULL;
    if (!(a[1] == 8 && (a[2] == GRND_NONBLOCK || (p && p->git)))) untimed(pid, "random", s->nr);
    return;
  }
  if (s->kind == 'f') { // the answer holds the free space. Most of coreutils asks at its start whether there is an SELinux: not there is an answer that stays
    char b[PATH_MAX], l[PATH_MAX + 32], at[PATH_MAX]; struct stat st;
    if (s->nr == SYS_statfs && !read_str(pid, a[0], at, sizeof at) && at[0] == '/' && stat(at, &st)) { emit_path(pid, 'A', a[0], AT_FDCWD); return; }
    if (cage_us) { if (s->nr == SYS_statfs) emit_path(pid, 'A', a[0], AT_FDCWD); return; } // disk() answers
    snprintf(l, sizeof l, "free-disk %s", exe_of(group_of(pid), b, sizeof b)); if (first('T', l)) fprintf(out, "T\t-\t%s\n", l);
    return;
  }
  if (s->kind == 'p') {
    char b[PATH_MAX]; pid_t of = group_of(pid); struct prog *p = prog_at(of);
    if (!p || (!p->node && !p->git && !p->sh)) {
      const char *who = exe_of(of, b, sizeof b); numbered(of, who);
      if (cage_us && stirs(of, who)) untold("random", who);
    }
    return;
  }
  if (s->kind == 's') { // not a plain socket
    if (a[0] == AF_NETLINK) { if (first('H', "network")) fprintf(out, "H\t-\tnetwork\n"); } else lost("a socket of another kind");
    return;
  }
  if (s->kind == 'l') { // the port it really has, whatever was asked for
    int whole = (int)syscall(SYS_pidfd_open, group_of(pid), 0), fd = whole < 0 ? -1 : (int)syscall(SYS_pidfd_getfd, whole, (int)a[0], 0); struct sockaddr_storage at; socklen_t n = sizeof at; char b[16];
    if (fd < 0 || getsockname(fd, (void *)&at, &n)) lost("a server whose port is not known");
    else if (at.ss_family == AF_INET || at.ss_family == AF_INET6) { int port = ntohs(((struct sockaddr_in *)&at)->sin_port); snprintf(b, sizeof b, "%d", port); if (!port) lost("a server whose port is not known"); else if (first('B', b)) fprintf(out, "B\t-\t%s\n", b); }
    if (fd >= 0) close(fd);
    if (whole >= 0) close(whole);
    return;
  }
  if (s->kind == 'H') {
    const char *n = s->nr == SYS_uname ? "uname" : s->nr == SYS_sysinfo ? "memory" : "cpus";
    if (first('H', n)) fprintf(out, "H\t-\t%s\n", n);
    return;
  }
  if (s->kind == 'm') { // struct msghdr starts with msg_name; mmsghdr with a msghdr
    unsigned long name;
    size_t step = sizeof(struct mmsghdr), count = s->nr == SYS_sendmmsg ? a[2] : 1;
    for (size_t i = 0; i < count && i < 1024; i++) { if (!copy_arg(pid, a[1] + i * step, &name, sizeof name)) { lost("msghdr"); return; } emit_addr(pid, 'N', name); }
    return;
  }
  if (s->kind == 'N' || s->kind == 'B') { emit_addr(pid, s->kind, a[s->path]); return; }
  int dfd = s->dirfd < 0 ? AT_FDCWD : (int)a[s->dirfd];
  if (s->kind == 'O') {
    uint64_t flags = a[s->path + 1];
    if (s->nr == SYS_openat2 && !copy_arg(pid, a[2], &flags, sizeof flags)) { lost("flags"); return; }
    if (flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC)) emit_path(pid, 'W', a[s->path], dfd);
    if (!(flags & O_WRONLY)) emit_path(pid, flags & O_DIRECTORY ? 'D' : 'O', a[s->path], dfd);
    return;
  }
  char kind = s->kind;
  if (s->nr == SYS_newfstatat && (a[3] & AT_SYMLINK_NOFOLLOW)) kind = 'L';
  if (s->nr == SYS_statx && (a[2] & AT_SYMLINK_NOFOLLOW)) kind = 'L';
  if (s->nr == SYS_linkat) emit_path(pid, 'O', a[1], (int)a[0]); // a second name for a file: read by either
  if (s->nr == SYS_link) emit_path(pid, 'O', a[0], AT_FDCWD);
  if (s->nr == SYS_renameat || s->nr == SYS_renameat2) { emit_path(pid, 'O', a[1], (int)a[0]); emit_path(pid, 'W', a[1], (int)a[0]); emit_path(pid, 'W', a[3], (int)a[2]); }
  if (s->nr == SYS_rename) { emit_path(pid, 'O', a[0], AT_FDCWD); emit_path(pid, 'W', a[0], AT_FDCWD); emit_path(pid, 'W', a[1], AT_FDCWD); }
  emit_path(pid, kind, a[s->path], dfd);
}

static void woken(int sig) { (void)sig; }

// Answers the filter's calls until `child` ends and returns how it ended, or, with no child, until the last process it covers
// is gone. Ubuntu lets us read a process only while it descends from us, so main() has us adopt the ones whose parent has
// gone, and an adopted process that ends has to be cleared away here.
static int answer(int listener, pid_t child) {
  struct pollfd on = { listener, POLLIN, 0 };
  sigset_t none;
  struct seccomp_notif ask;
  struct seccomp_notif_resp say;
  sigemptyset(&none);
  for (;;) {
    int st;
    for (pid_t gone; child && (gone = waitpid(-1, &st, WNOHANG)) > 0;) if (gone == child) return st;
    int n = ppoll(&on, 1, NULL, &none);
    if (n < 0 && errno != EINTR) return 125 << 8;
    if (n <= 0) continue;
    if (on.revents & POLLIN) {
      memset(&ask, 0, sizeof ask);
      if (ioctl(listener, SECCOMP_IOCTL_NOTIF_RECV, &ask)) continue; // killed while it waited
      memset(&say, 0, sizeof say);
      say.id = ask.id;
      if (random_file(listener, &ask)) continue;
      if (from_the_world(&ask, &say)) { ioctl(listener, SECCOMP_IOCTL_NOTIF_SEND, &say); continue; }
      say.val = 0;
      if (out && ask.data.nr != SYS_fstat) on_syscall((pid_t)ask.pid, &ask.data);
      if (dates(&ask) || disk(&ask)) { ioctl(listener, SECCOMP_IOCTL_NOTIF_SEND, &say); continue; } // written down as any other look at a file
      // What goes through io_uring is seen by no filter. Told that there is none, a program (libuv, so every node) uses plain calls.
      if (ask.data.arch == AUDIT_ARCH_X86_64 && ask.data.nr == SYS_io_uring_setup) say.error = -ENOSYS;
      else say.flags = SECCOMP_USER_NOTIF_FLAG_CONTINUE;
      ioctl(listener, SECCOMP_IOCTL_NOTIF_SEND, &say);
    } else if (on.revents & POLLHUP) { // nothing is left to answer: only the child's end is still to come
      if (!child) return 0;
      on.fd = -1;
    } // else POLLERR: a signal came while the kernel looked, so ask again (22 Dec: taken for the end, a check hung for good)
  }
}

static pid_t told;
static void pass_on(int sig) { if (told > 0) kill(told, sig); }

int main(int argc, char **argv) {
  if (argc < 3) { fprintf(stderr, "usage: rec <out-file> <cmd> [args...]\n"); return 2; }
  out = fopen(argv[1], "we");
  if (!out) { perror("ftrace: out-file"); return 2; }
  tree = getenv("REC_TREE"); unsetenv("REC_TREE");
  before = getenv("REC_BEFORE"); if (before) { before = strdup(before); unsetenv("REC_BEFORE"); }
  const char *in = getenv("REC_WORLD"); char *dash = NULL;
  if (in) {
    world_starts = strtoll(in, &dash, 10); if (*dash != '-' || !dash[1]) { fprintf(stderr, "rec: REC_WORLD is <second>-<seed>\n"); return 2; }
    for (const char *k = dash + 1; *k; k++) world_seed = mix(world_seed ^ (unsigned char)*k);
    struct timespec t; clock_gettime(CLOCK_REALTIME, &t); wall = t.tv_sec * 1000000000LL + t.tv_nsec;
    world = 1; began = running(); unsetenv("REC_WORLD");
  }
  const char *cage = getenv("REC_CAGE");
  if (cage) {
    cage_from = (pid_t)strtol(cage, &dash, 10); if (!world || *dash != '-' || !dash[1]) { fprintf(stderr, "rec: REC_CAGE is <number>-<us>-<us>, beside REC_WORLD\n"); return 2; }
    cage_us = strdup(dash + 1); unsetenv("REC_CAGE");
    step_elapsed = strtoll(cage_us, &dash, 10); step_date = *dash == '-' ? strtoll(dash + 1, NULL, 10) : 1;
    step_elapsed = step_elapsed > 1 ? step_elapsed * 1000 : 0; step_date = step_date > 1 ? step_date * 1000 : 0;
    for (pid_t at = 0; at < cage_from - 1;) { // the next one to start gets cage_from
      if ((at = fork()) == 0) _exit(0);
      if (at < 0 || at >= cage_from) { fprintf(stderr, "rec: no way to process number %d from %d\n", cage_from, at); return 2; }
      waitpid(at, NULL, 0);
    }
  }
  int pair[2], theirs, st = 125 << 8;
  sigset_t ended;
  sigemptyset(&ended);
  sigaddset(&ended, SIGCHLD);
  if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair)) { perror("ftrace"); return 2; }
  pid_t child = fork();
  if (child < 0) { perror("ftrace: fork"); return 2; }
  if (child == 0) {
    char go;
    prctl(PR_SET_PDEATHSIG, SIGKILL); // without us its calls would only fail
    int fd = install_filter();
    if (fd < 0) { perror("ftrace: already traced"); _exit(125); }
    if (write(pair[1], &fd, sizeof fd) != sizeof fd || read(pair[1], &go, 1) != 1) _exit(125);
    close(fd);
    if (world) personality(ADDR_NO_RANDOMIZE);
    execvp(argv[2], argv + 2);
    perror("ftrace: exec");
    _exit(127);
  }
  close(pair[1]);
  told = child;
  for (size_t i = 0; i < 6; i++) signal((int[]){ SIGTERM, SIGINT, SIGHUP, SIGQUIT, SIGUSR1, SIGUSR2 }[i], pass_on);
  signal(SIGCHLD, woken);
  sigprocmask(SIG_BLOCK, &ended, NULL); // it only arrives while answer() sleeps
  prctl(PR_SET_CHILD_SUBREAPER, 1);
  int root = (int)syscall(SYS_pidfd_open, child, 0);
  if (read(pair[0], &theirs, sizeof theirs) == sizeof theirs) {
    int listener = (int)syscall(SYS_pidfd_getfd, root, theirs, 0);
    if (listener < 0 || write(pair[0], "g", 1) != 1) { perror("ftrace: listener"); kill(child, SIGKILL); }
    else {
      // Each stop hands the turn to us and back. Told that the asker waits, Linux (6.6 on) wakes us on its own core, which costs next
      // to nothing; an older one says no and is only slower. Until 22 Dec we held a busy test's threads on one core instead, and
      // what they started stayed there: on a runner of four cores a test ran on one, and Node told it that one was all there is.
      ioctl(listener, SECCOMP_IOCTL_NOTIF_SET_FLAGS, SECCOMP_USER_NOTIF_FD_SYNC_WAKE_UP);
      st = answer(listener, child);
      // What the test and all it started that has ended worked, in ms of processor: a busy machine makes a test wait, not work more.
      int left;
      pid_t some;
      while ((some = waitpid(-1, &left, WNOHANG)) > 0) { }
      if (!some) fprintf(out, "R\t-\ta program it left running\n");
      struct rusage used;
      if (!getrusage(RUSAGE_CHILDREN, &used)) fprintf(out, "U\t-\t%ld\n", (used.ru_utime.tv_sec + used.ru_stime.tv_sec) * 1000 + (used.ru_utime.tv_usec + used.ru_stime.tv_usec) / 1000);
      // A full disk can leave a valid-looking prefix. Never certify a pass from a partial trace.
      int failed = ferror(out);
      if ((fclose(out) || failed) && st == 0) { fprintf(stderr, "ftrace: incomplete trace\n"); st = 125 << 8; }
      out = NULL;
      // A server the test left running lives on as it would untraced, and still needs its calls answered.
      if (fork() == 0) {
        setsid();
        for (int fd = 0; fd < 3; fd++) close(fd);
        answer(listener, 0);
        _exit(0);
      }
    }
  }
  waitpid(child, &st, 0); // when we never got to answer it
  if (WIFSIGNALED(st)) { signal(WTERMSIG(st), SIG_DFL); prctl(PR_SET_DUMPABLE, 0); raise(WTERMSIG(st)); } // whoever started us sees the same end
  return WIFEXITED(st) ? WEXITSTATUS(st) : 128 + WTERMSIG(st);
}
