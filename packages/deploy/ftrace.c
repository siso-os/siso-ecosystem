// ftrace.c: record every path a process tree looks at, without root. Ported from the Frontier-1 proof of concept;
// packages/deploy/traced-cache.ts compiles it (gcc -O2, cached by source hash) and keys test verdicts on its output.
//
//   ftrace <out-file> <cmd> [args...]
//
// The child installs a seccomp filter that asks us (SECCOMP_RET_USER_NOTIF) about
// the path-taking syscalls only, so we wake on those and on nothing else (reads,
// writes, forks and the event loop run at full speed). Each one is one line:
//   O <abs path>   opened            D <abs path>   opened as a directory
//   S <abs path>   stat/access/socket X <abs path>   exec'd
//   W <abs path>   write attempted   N <address>    talks to another machine
//   L <port>       talks to a server on this machine
//   G <folder> <arg0> <arg1> ...     whose looks into a .git follow, until the next G (parted by \x1f; "G ?": it cannot be asked again)
// Missing paths are recorded too: "it was absent" is an input.
// Works unprivileged inside bubblewrap. Linux >= 5.19, aarch64 and x86_64.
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
#include <sys/prctl.h>
#include <sys/resource.h>
#include <poll.h>
#include <sys/ioctl.h>
#include <sys/syscall.h>
#include <sys/socket.h>
#include <stdint.h>
#include <sys/uio.h>
#include <sys/un.h>
#include <sys/wait.h>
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
  { SYS_linkat, 3, 2, 'W' },      { SYS_symlinkat, 2, 1, 'W' },
  { SYS_fchmodat, 1, 0, 'W' },    { SYS_fchownat, 1, 0, 'W' },
  { SYS_utimensat, 1, 0, 'W' },   { SYS_truncate, 0, -1, 'W' },
  { SYS_connect, 1, -1, 'N' },    { SYS_sendto, 4, -1, 'N' },
  { SYS_mount, 0, -1, '!' },      { SYS_chroot, 0, -1, '!' }, // from here on a path may name another file than it does for us
#ifdef SYS_open // x86_64 keeps the old names
  { SYS_open, 0, -1, 'O' },      { SYS_stat, 0, -1, 'S' },
  { SYS_lstat, 0, -1, 'S' },     { SYS_access, 0, -1, 'S' },
  { SYS_readlink, 0, -1, 'S' },
  { SYS_unlink, 0, -1, 'W' }, { SYS_mkdir, 0, -1, 'W' }, { SYS_rename, 0, -1, 'W' }, { SYS_rmdir, 0, -1, 'W' }, { SYS_creat, 0, -1, 'W' },
  { SYS_link, 1, -1, 'W' }, { SYS_symlink, 1, -1, 'W' }, { SYS_chmod, 0, -1, 'W' }, { SYS_chown, 0, -1, 'W' },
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

// Who looks into a .git, and from where: git may be asked the same again later, and then its answer counts, not the files it is kept in.
// A command that settings of its own send to another repository, or whose arguments do not fit one line, is only a "?".
static void emit_asker(pid_t pid, const char *path) {
  static char last[1 << 16], line[1 << 16], env[1 << 20];
  static const char *const other[] = { "GIT_DIR=", "GIT_WORK_TREE=", "GIT_INDEX_FILE=", "GIT_OBJECT_DIRECTORY=", "GIT_ALTERNATE_OBJECT_DIRECTORIES=",
    "GIT_COMMON_DIR=", "GIT_NAMESPACE=", "GIT_CONFIG", "GIT_REPLACE_REF_BASE=", "GIT_NO_REPLACE_OBJECTS=", "GIT_GRAFT_FILE=", "GIT_SHALLOW_FILE=" };
  const char *git = path;
  while ((git = strstr(git, "/.git")) && git[5] && git[5] != '/') git += 5; // .github, .gitignore
  if (!git) return;
  char link[64];
  snprintf(link, sizeof link, "/proc/%d/cwd", pid);
  ssize_t n = readlink(link, line, PATH_MAX), args = -1, got = slurp(pid, "environ", env, sizeof env);
  int ok = n > 0 && n < PATH_MAX && got >= 0;
  for (char *e = env; ok && e < env + got; e += strlen(e) + 1)
    for (size_t i = 0; i < sizeof other / sizeof other[0]; i++) if (!strncmp(e, other[i], strlen(other[i]))) ok = 0;
  if (ok) { line[n] = 0x1f; args = slurp(pid, "cmdline", line + n + 1, sizeof line - (size_t)n - 1); }
  ok = ok && args > 1;
  for (ssize_t i = 0; ok && i < n + args; i++) { if (line[i] == '\n' || (line[i] == 0x1f && i != n)) ok = 0; if (!line[i]) line[i] = 0x1f; }
  if (!ok) strcpy(line, "?");
  if (strcmp(line, last)) { strcpy(last, line); fprintf(out, "G %s\n", line); }
}

static const char *temp; // $TMPDIR, where a test keeps its own folders

// A test's own folder may hold a link to a file of the checkout (a stand-in `git` does): what it reads there is that file, so
// name it too. follow 0: the call is about the link itself (its removal), not about what it leads to.
static void emit_linked(char kind, const char *path, int follow) {
  char at[PATH_MAX], real[PATH_MAX], *name = NULL;
  size_t n = temp ? strlen(temp) : 0;
  if (strncmp(path, "/tmp/", 5) && (!n || strncmp(path, temp, n) || path[n] != '/')) return;
  snprintf(at, sizeof at, "%s", path);
  if (!follow) { name = strrchr(at, '/'); *name++ = 0; }
  if (!realpath(at, real)) return;
  if (strcmp(at, real)) fprintf(out, name ? "%c %s/%s\n" : "%c %s\n", kind, real, name);
}

static void emit_path(pid_t pid, char kind, unsigned long addr, int dfd, int follow) {
  char path[PATH_MAX], base[PATH_MAX], whole[2 * PATH_MAX], link[64];
  if (!addr) return; // names no file: rg and other Rust programs only ask whether the call exists
  if (read_str(pid, addr, path, sizeof path)) { fprintf(out, "! path: %s\n", strerror(errno)); return; }
  if (strchr(path, '\n')) { fputs("! path with a line break\n", out); return; }
  if (!path[0]) return;
  if (path[0] == '/') { emit_asker(pid, path); fprintf(out, "%c %s\n", kind, path); emit_linked(kind, path, follow); return; }
  if (dfd == AT_FDCWD) snprintf(link, sizeof link, "/proc/%d/cwd", pid);
  else snprintf(link, sizeof link, "/proc/%d/fd/%d", pid, dfd);
  ssize_t n = readlink(link, base, sizeof base - 1);
  if (n <= 0) { fputs("! dirfd\n", out); return; }
  base[n] = 0;
  snprintf(whole, sizeof whole, "%s/%s", base, path);
  emit_asker(pid, whole);
  fprintf(out, "%c %s\n", kind, whole);
  emit_linked(kind, whole, follow);
}

static void on_syscall(pid_t pid, const struct seccomp_data *call) {
  const struct sc *s = NULL;
  for (int i = 0; i < NTRACED; i++)
    if (traced[i].nr == (long)call->nr) { s = &traced[i]; break; }
  if (!s) return;
  unsigned long a[6];
  for (int i = 0; i < 6; i++) a[i] = call->args[i];
  if (s->kind == '!') {
    char to[PATH_MAX]; // Chrome locks its pages into this empty folder, from where they see no file at all
    if (s->nr != SYS_chroot || read_str(pid, a[0], to, sizeof to) || strncmp(to, "/proc/self/fdinfo", 17)) fputs("! another view of the disk\n", out);
    return;
  }
  if (s->kind == 'N') {
    union { sa_family_t family; struct sockaddr_in v4; struct sockaddr_in6 v6; struct sockaddr_un here; } to;
    if (!a[s->path]) return; // connected sendto has no destination
    memset(&to, 0, sizeof to);
    if (!copy_arg(pid, a[s->path], &to.family, sizeof to.family)
        || (to.family == AF_INET && !copy_arg(pid, a[s->path], &to.v4, sizeof to.v4))
        || (to.family == AF_INET6 && !copy_arg(pid, a[s->path], &to.v6, 24))) { fputs("! sockaddr\n", out); return; }
    // a question to the kernel is not the network, and neither is a server on this machine
    if (to.family == AF_UNSPEC || to.family == AF_NETLINK) return;
    if (to.family == AF_UNIX) { // a path like any other: whose server it is shows from where it lies
      if (copy_arg(pid, a[s->path] + offsetof(struct sockaddr_un, sun_path), to.here.sun_path, 1) && to.here.sun_path[0])
        emit_path(pid, 'S', a[s->path] + offsetof(struct sockaddr_un, sun_path), AT_FDCWD, 1);
      return;
    }
    const uint8_t *ip4 = to.family == AF_INET ? (uint8_t *)&to.v4.sin_addr : IN6_IS_ADDR_V4MAPPED(&to.v6.sin6_addr) ? to.v6.sin6_addr.s6_addr + 12 : NULL;
    if ((to.family == AF_INET || to.family == AF_INET6) && !to.v4.sin_port) return; // a name lookup sorting its answers: nothing is sent
    if ((ip4 && (ip4[0] == 127 || !(ip4[0] | ip4[1] | ip4[2] | ip4[3])))
        || (to.family == AF_INET6 && (IN6_IS_ADDR_LOOPBACK(&to.v6.sin6_addr) || IN6_IS_ADDR_UNSPECIFIED(&to.v6.sin6_addr)))) {
      fprintf(out, "L %u\n", ntohs(to.v4.sin_port));
      return;
    }
    char ip[INET6_ADDRSTRLEN] = "?";
    inet_ntop(to.family, to.family == AF_INET ? (void *)&to.v4.sin_addr : (void *)&to.v6.sin6_addr, ip, sizeof ip);
    fprintf(out, "N %s port %u\n", ip, ntohs(to.v4.sin_port));   // the port sits at the same place in both
    return;
  }
  int dfd = s->dirfd < 0 ? AT_FDCWD : (int)a[s->dirfd];
  if (s->kind == 'O') {
    uint64_t flags = a[s->path + 1];
    if (s->nr == SYS_openat2 && !copy_arg(pid, a[2], &flags, sizeof flags)) { fputs("! flags\n", out); return; }
    emit_path(pid, flags & O_DIRECTORY ? 'D' : 'O', a[s->path], dfd, 1);
    if (flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC)) emit_path(pid, 'W', a[s->path], dfd, 1);
    return;
  }
  emit_path(pid, s->kind, a[s->path], dfd, s->kind != 'W');
  if (s->nr == SYS_renameat || s->nr == SYS_renameat2) emit_path(pid, 'W', a[3], (int)a[2], 0);
  if (s->nr == SYS_linkat) emit_path(pid, 'O', a[1], (int)a[0], 1); // a second name for a file: read by either
#ifdef SYS_rename
  if (s->nr == SYS_rename) emit_path(pid, 'W', a[1], AT_FDCWD, 0);
  if (s->nr == SYS_link) emit_path(pid, 'O', a[0], AT_FDCWD, 1);
#endif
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
      if (out) on_syscall((pid_t)ask.pid, &ask.data);
      memset(&say, 0, sizeof say);
      say.id = ask.id;
      say.flags = SECCOMP_USER_NOTIF_FLAG_CONTINUE;
      ioctl(listener, SECCOMP_IOCTL_NOTIF_SEND, &say);
    } else if (on.revents & POLLHUP) { // nothing is left to answer: only the child's end is still to come
      if (!child) return 0;
      on.fd = -1;
    } // else POLLERR: a signal came while the kernel looked, so ask again (22 Dec: taken for the end, a check hung for good)
  }
}

int main(int argc, char **argv) {
  if (argc < 3) { fprintf(stderr, "usage: ftrace <out-file> <cmd> [args...]\n"); return 2; }
  out = fopen(argv[1], "we");
  if (!out) { perror("ftrace: out-file"); return 2; }
  temp = getenv("TMPDIR");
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
    execvp(argv[2], argv + 2);
    perror("ftrace: exec");
    _exit(127);
  }
  close(pair[1]);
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
      struct rusage used;
      if (!getrusage(RUSAGE_CHILDREN, &used)) fprintf(out, "U %ld\n", (used.ru_utime.tv_sec + used.ru_stime.tv_sec) * 1000 + (used.ru_utime.tv_usec + used.ru_stime.tv_usec) / 1000);
      fclose(out);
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
  return WIFEXITED(st) ? WEXITSTATUS(st) : 128 + WTERMSIG(st);
}
