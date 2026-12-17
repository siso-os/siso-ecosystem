// ftrace.c: record every path a process tree looks at, without root. Ported from the Frontier-1 proof of concept;
// packages/deploy/traced-cache.ts compiles it (gcc -O2, cached by source hash) and keys test verdicts on its output.
//
//   ftrace <out-file> <cmd> [args...]
//
// The child installs a seccomp filter that returns SECCOMP_RET_TRACE for the
// path-taking syscalls only, so the tracer wakes on those and on nothing else
// (reads, writes and the event loop run at full speed). Each hit is one line:
//   O <abs path>   opened            D <abs path>   opened as a directory
//   S <abs path>   stat/access/link  X <abs path>   exec'd
//   W <abs path>   write attempted   N <family>     non-local socket address
// Missing paths are recorded too: "it was absent" is an input.
// Works unprivileged inside bubblewrap. Linux >= 5.3, aarch64 and x86_64.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/ptrace.h>
#include <sys/syscall.h>
#include <sys/socket.h>
#include <stdint.h>
#include <sys/uio.h>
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
static unsigned char seen[1 << 19]; // one bit per pid, up to pid_max 4194304
static unsigned char live[1 << 19]; // tracees seen and not yet reaped: what is left to kill once the root exits

static void install_filter(void) {
  struct sock_filter f[2 * NTRACED + 3];
  int n = 0;
  f[n++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr));
  for (int i = 0; i < NTRACED; i++) {
    f[n++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (unsigned)traced[i].nr, 0, 1);
    f[n++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_TRACE);
  }
  f[n++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW);
  struct sock_fprog prog = { .len = (unsigned short)n, .filter = f };
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) || prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog)) {
    perror("ftrace: seccomp");
    _exit(126);
  }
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

static void on_syscall(pid_t pid) {
  struct __ptrace_syscall_info info;
  if (ptrace(PTRACE_GET_SYSCALL_INFO, pid, sizeof info, &info) <= 0 || info.op != PTRACE_SYSCALL_INFO_SECCOMP) {
    fputs("! syscall\n", out);
    return;
  }
  const struct sc *s = NULL;
  for (int i = 0; i < NTRACED; i++)
    if (traced[i].nr == (long)info.seccomp.nr) { s = &traced[i]; break; }
  if (!s) return;
  unsigned long a[6];
  for (int i = 0; i < 6; i++) a[i] = info.seccomp.args[i];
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

int main(int argc, char **argv) {
  if (argc < 3) { fprintf(stderr, "usage: ftrace <out-file> <cmd> [args...]\n"); return 2; }
  out = fopen(argv[1], "we");
  if (!out) { perror("ftrace: out-file"); return 2; }
  pid_t child = fork();
  if (child < 0) { perror("ftrace: fork"); return 2; }
  if (child == 0) {
    ptrace(PTRACE_TRACEME, 0, 0, 0);
    raise(SIGSTOP);
    install_filter();
    execvp(argv[2], argv + 2);
    perror("ftrace: exec");
    _exit(127);
  }
  int st, code = 1, root_exited = 0;
  waitpid(child, &st, 0);
  seen[child >> 3] |= (unsigned char)(1 << (child & 7));
  live[child >> 3] |= (unsigned char)(1 << (child & 7));
  ptrace(PTRACE_SETOPTIONS, child, 0,
         PTRACE_O_TRACESECCOMP | PTRACE_O_TRACEFORK | PTRACE_O_TRACEVFORK | PTRACE_O_TRACECLONE |
             PTRACE_O_TRACEEXEC | PTRACE_O_EXITKILL);
  ptrace(PTRACE_CONT, child, 0, 0);
  for (;;) {
    pid_t p = waitpid(-1, &st, __WALL);
    if (p < 0) { if (errno == EINTR) continue; break; }
    if (WIFEXITED(st) || WIFSIGNALED(st)) {
      live[p >> 3] &= (unsigned char)~(1 << (p & 7));
      if (p == child) {
        code = WIFEXITED(st) ? WEXITSTATUS(st) : 128 + WTERMSIG(st);
        root_exited = 1;
        break;
      }
      continue;
    }
    if (!WIFSTOPPED(st)) continue;
    int sig = WSTOPSIG(st), event = st >> 16, inject = 0;
    int first = !(seen[p >> 3] & (1 << (p & 7)));
    seen[p >> 3] |= (unsigned char)(1 << (p & 7));
    live[p >> 3] |= (unsigned char)(1 << (p & 7));
    if (sig == SIGTRAP && event == PTRACE_EVENT_SECCOMP) on_syscall(p);
    else if (sig == SIGTRAP && event) {
      // fork, clone or exec notice: nothing to pass on. A new tracee is live before its own attach stop reaches us.
      unsigned long np = 0;
      if ((event == PTRACE_EVENT_FORK || event == PTRACE_EVENT_VFORK || event == PTRACE_EVENT_CLONE)
          && ptrace(PTRACE_GETEVENTMSG, p, 0, &np) == 0 && np > 0 && np < (unsigned long)sizeof live * 8)
        live[np >> 3] |= (unsigned char)(1 << (np & 7));
    }
    else if (sig == SIGSTOP && first) { /* a new child's attach stop */ }
    else inject = sig;
    ptrace(PTRACE_CONT, p, 0, inject);
  }
  // The root is gone: whatever it left behind (a detached pg-pool-daemon, a postgres postmaster) is still our tracee and
  // would hold this loop until its own idle timeout (660 s). Kill every live tracee and stop. A pid stays in `live` until
  // we reap its exit, and an unreaped tracee's pid cannot be reused, so the kill never reaches a stranger. EXITKILL backs
  // this up for one that forks between the scan and our exit.
  if (root_exited) {
    for (size_t i = 0; i < sizeof live; i++) {
      if (!live[i]) continue;
      for (int b = 0; b < 8; b++) {
        if (live[i] & (1 << b)) kill((pid_t)(i * 8 + (size_t)b), SIGKILL);
      }
    }
  }
  fclose(out);
  return code;
}
