#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
#include <spawn.h>
#include <sys/stat.h>
#include <limits.h>
#include <fcntl.h>

extern char **environ;

/* Only the opt-in experiment redirects these known commands. The proxy
 * runs after exec and after libc's file actions, never on a live JS heap. */
static const char *base(const char *file) {
  const char *slash = strrchr(file, '/');
  return slash ? slash + 1 : file;
}

static int version_slot(const char *tool, char *const argv[]) {
  if (!argv[1] || argv[2]) return -1;
  if (!strcmp(tool, "node") && !strcmp(argv[1], "--version")) return 0;
  if (!strcmp(argv[1], "version") || !strcmp(argv[1], "--version")) {
    if (!strcmp(tool, "gitleaks")) return 1;
    if (!strcmp(tool, "betterleaks")) return 2;
  }
  return -1;
}

#ifndef PROXY
static const char *getvar(char *const env[], const char *key) {
  size_t n = strlen(key);
  for (int i = 0; env && env[i]; i++)
    if (!strncmp(env[i], key, n) && env[i][n] == '=') return env[i] + n + 1;
  return NULL;
}

static const char *route(const char *file, char *const argv[], char *const env[]) {
  if (!argv[0] || !argv[1] || strcmp(file,argv[0])) return file;
  const char *bin = base(file);
  int version = version_slot(bin, argv);
  if (version < 0 && (strcmp(bin, "node") || argv[1][0] == '-')) return file;
  const char *proxy = getvar(env, "GHOST_CLIENT");
  if (!proxy || !getvar(env, "GHOST_SOCK") || getvar(env,"NODE_CHANNEL_FD")) return file;
  return proxy;
}
#define SPAWN(name) \
int name(pid_t *pid, const char *file, const posix_spawn_file_actions_t *actions, \
         const posix_spawnattr_t *attr, char *const argv[], char *const env[]) { \
  __typeof__(&name) orig = dlsym(RTLD_NEXT, #name); \
  return orig(pid, route(file, argv, env), actions, attr, argv, env); \
}
SPAWN(posix_spawn)
SPAWN(posix_spawnp)
int execve(const char *file, char *const argv[], char *const env[]) {
  __typeof__(&execve) orig = dlsym(RTLD_NEXT, "execve");
  return orig(route(file, argv, env), argv, env);
}
int execvp(const char *file, char *const argv[]) {
  __typeof__(&execvp) orig = dlsym(RTLD_NEXT, "execvp");
  return orig(route(file, argv, environ), argv);
}
int execvpe(const char *file, char *const argv[], char *const env[]) {
  __typeof__(&execvpe) orig = dlsym(RTLD_NEXT, "execvpe");
  return orig(route(file, argv, env), argv, env);
}

#else
static int ends_with(const char *s, const char *suffix) {
  if (!s || !suffix) return 0;
  size_t ls = strlen(s), lf = strlen(suffix);
  return ls >= lf && strcmp(s + ls - lf, suffix) == 0;
}

static int write_all(int fd, const void *buf, size_t n) {
  const uint8_t *p = (const uint8_t *)buf;
  while (n > 0) {
    ssize_t w = write(fd, p, n);
    if (w < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    p += w;
    n -= (size_t)w;
  }
  return 0;
}

static int read_all(int fd, void *buf, size_t n) {
  uint8_t *p = (uint8_t *)buf;
  while (n > 0) {
    ssize_t r = read(fd, p, n);
    if (r < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (r == 0) return -1;
    p += r;
    n -= (size_t)r;
  }
  return 0;
}

typedef struct {
  char *data;
  size_t len;
  size_t cap;
} Buf;

static int buf_grow(Buf *b, size_t need) {
  if (b->len + need <= b->cap) return 0;
  size_t nc = b->cap ? b->cap * 2 : 4096;
  while (nc < b->len + need) nc *= 2;
  char *nd = (char *)realloc(b->data, nc);
  if (!nd) return -1;
  b->data = nd;
  b->cap = nc;
  return 0;
}

static int buf_cat(Buf *b, const char *s, size_t n) {
  if (buf_grow(b, n) < 0) return -1;
  memcpy(b->data + b->len, s, n);
  b->len += n;
  return 0;
}

static int buf_str(Buf *b, const char *s) { return buf_cat(b, s, strlen(s)); }

static int buf_json_str(Buf *b, const char *s) {
  if (buf_cat(b, "\"", 1) < 0) return -1;
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    unsigned char c = *p;
    if (c == '"') { if (buf_cat(b, "\\\"", 2) < 0) return -1; }
    else if (c == '\\') { if (buf_cat(b, "\\\\", 2) < 0) return -1; }
    else if (c == '\n') { if (buf_cat(b, "\\n", 2) < 0) return -1; }
    else if (c == '\r') { if (buf_cat(b, "\\r", 2) < 0) return -1; }
    else if (c == '\t') { if (buf_cat(b, "\\t", 2) < 0) return -1; }
    else if (c < 0x20) {
      char esc[8];
      snprintf(esc, sizeof(esc), "\\u%04x", c);
      if (buf_cat(b, esc, 6) < 0) return -1;
    } else {
      if (buf_cat(b, (const char *)&c, 1) < 0) return -1;
    }
  }
  return buf_cat(b, "\"", 1);
}

static int send_fds_and_len(int sock, uint32_t json_len) {
  int fds[3] = {0, 1, 2};
  struct iovec iov = {.iov_base = &json_len, .iov_len = sizeof(json_len)};
  union {
    char buf[CMSG_SPACE(sizeof(fds))];
    struct cmsghdr align;
  } u;
  memset(&u, 0, sizeof(u));
  struct msghdr msg;
  memset(&msg, 0, sizeof(msg));
  msg.msg_iov = &iov;
  msg.msg_iovlen = 1;
  msg.msg_control = u.buf;
  msg.msg_controllen = sizeof(u.buf);
  struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
  cmsg->cmsg_level = SOL_SOCKET;
  cmsg->cmsg_type = SCM_RIGHTS;
  cmsg->cmsg_len = CMSG_LEN(sizeof(fds));
  memcpy(CMSG_DATA(cmsg), fds, sizeof(fds));
  ssize_t s;
  do { s = sendmsg(sock, &msg, 0); } while (s < 0 && errno == EINTR);
  return s == (ssize_t)sizeof(json_len) ? 0 : -1;
}

static void try_ghost_exec(char *const argv[], char *const envp[]) {
  const char *g_sock_path = getenv("GHOST_SOCK");
  if (!g_sock_path || !argv[1] || ends_with(argv[1], ".test.ts")) return;
  if (!ends_with(argv[1], ".ts") && !ends_with(argv[1], ".mjs")) return;
  const char *script = base(argv[1]);
  if (strncmp(script,"siso-",5) && strcmp(script,"siso.ts") && strncmp(script,"probe-",6)) return;
  for (int i = 3; i < 64; i++) if (fcntl(i, F_GETFD) >= 0) return;
  int sock = socket(AF_UNIX, SOCK_STREAM, 0);
  if (sock < 0) return;

  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  strncpy(addr.sun_path, g_sock_path, sizeof(addr.sun_path) - 1);
  if (connect(sock, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
    close(sock);
    return;
  }

  char cwd[4096];
  if (!getcwd(cwd, sizeof(cwd))) { close(sock); return; }

  Buf b = {0};
  if (buf_str(&b, "{\"cwd\":") < 0 || buf_json_str(&b, cwd) < 0 || buf_str(&b, ",\"argv\":[") < 0) goto fail;
  for (int i = 0; argv[i]; i++) {
    if (i > 0 && buf_cat(&b, ",", 1) < 0) goto fail;
    if (buf_json_str(&b, argv[i]) < 0) goto fail;
  }
  if (buf_str(&b, "],\"env\":[") < 0) goto fail;
  if (envp) {
    for (int i = 0; envp[i]; i++) {
      if (i > 0 && buf_cat(&b, ",", 1) < 0) goto fail;
      if (buf_json_str(&b, envp[i]) < 0) goto fail;
    }
  }
  if (buf_str(&b, "]}") < 0) goto fail;

  uint32_t len = (uint32_t)b.len;
  /* A sent request might have side effects. Never replay a lost response. */
  if (send_fds_and_len(sock, len) < 0 || write_all(sock, b.data, b.len) < 0) _exit(125);

  int32_t exit_code = 1;
  if (read_all(sock, &exit_code, sizeof(exit_code)) < 0) _exit(125);
  close(sock);
  free(b.data);
  _exit((int)exit_code);

fail:
  close(sock);
  free(b.data);
}

/* Epoch entries are sampled from the installed tools. Only inject an
 * output on exact program, option, inode and change timestamp matches. */
int main(int argc, char **argv) {
  if (argc < 2) return 125;
  const char *file = argv[0], *tool = base(file);
  int slot = version_slot(tool, argv);
  if (!strchr(file,'/')) {
    char *dirs = strdup(getenv("PATH") ?: ""), *cursor = dirs, *dir;
    static char candidate[PATH_MAX];
    while ((dir = strsep(&cursor, ":"))) {
      if (snprintf(candidate, sizeof(candidate), "%s/%s", *dir ? dir : ".", file) >= PATH_MAX) continue;
      if (access(candidate, X_OK) == 0) { file = candidate; break; }
    }
    free(dirs);
  }
  struct stat st;
  if (slot >= 0 && stat(file, &st) == 0) {
    char key[64], stamp[192];
    snprintf(key,sizeof(key),"GHOST_V%d_%c",slot,argv[1][0] == '-' ? 'D' : 'V');
    const char *record = getenv(key);
    snprintf(stamp,sizeof(stamp),"%lu:%lu:%ld:%09ld:",st.st_dev,st.st_ino,st.st_ctim.tv_sec,st.st_ctim.tv_nsec);
    if (record && !strncmp(record,stamp,strlen(stamp))) {
      const char *out = record + strlen(stamp);
      int fd = open(getenv("GHOST_STATS"), O_WRONLY|O_APPEND|O_CLOEXEC);
      if (fd >= 0) { write_all(fd, "version\n", 8); close(fd); }
      return write_all(1,out,strlen(out)) ? 1 : 0;
    }
  }
  const char *node = getenv("GHOST_NODE_BIN");
  if (node && !strcmp(file, node)) try_ghost_exec(argv, environ);
  __typeof__(&execvp) orig = dlsym(RTLD_NEXT, "execvp");
  unsetenv("GHOST_CLIENT");
  orig(argv[0], argv);
  return errno == ENOENT ? 127 : 126;
}
#endif
