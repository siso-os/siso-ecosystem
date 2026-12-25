#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <node_api.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static int g_saved[3] = {-1, -1, -1};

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

static napi_value create_server(napi_env env, napi_callback_info info) {
  /* The harness gives four independently spawned processes one listener.
   * Keep it across clean execs. Never share dup2 state across JS threads. */
  if (fcntl(3, F_SETFD, 0) != 0) {
    napi_throw_error(env, NULL, "missing shared listener"); return NULL;
  }
  for (int i = 0; i < 3; i++) {
    g_saved[i] = fcntl(i, F_DUPFD_CLOEXEC, 10);
    if (g_saved[i] < 0) { napi_throw_error(env,NULL,"stdio"); return NULL; }
  }
  napi_value ret;
  napi_create_int32(env, 3, &ret);
  return ret;
}

static napi_value recycle(napi_env env, napi_callback_info info) {
  const char *node = getenv("GHOST_NODE_BIN");
  execl(node, node, "--disable-warning=ExperimentalWarning", getenv("GHOST_JS"), (char *)NULL);
  _exit(125);
}

static napi_value accept_job(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);

  int32_t srv_fd = -1;
  napi_get_value_int32(env, args[0], &srv_fd);

  int cfd;
  do { cfd = accept4(srv_fd, NULL, NULL, SOCK_CLOEXEC); } while (cfd < 0 && errno == EINTR);
  if (cfd < 0) {
    napi_throw_error(env, NULL, "accept failed");
    return NULL;
  }

  uint32_t json_len = 0;
  struct iovec iov = {.iov_base = &json_len, .iov_len = sizeof(json_len)};
  union {
    char buf[CMSG_SPACE(sizeof(int) * 3)];
    struct cmsghdr align;
  } u;
  memset(&u, 0, sizeof(u));
  struct msghdr msg;
  memset(&msg, 0, sizeof(msg));
  msg.msg_iov = &iov;
  msg.msg_iovlen = 1;
  msg.msg_control = u.buf;
  msg.msg_controllen = sizeof(u.buf);

  ssize_t r;
  do { r = recvmsg(cfd, &msg, MSG_CMSG_CLOEXEC); } while (r < 0 && errno == EINTR);
  if (r != (ssize_t)sizeof(json_len)) {
    close(cfd);
    napi_value undef;
    napi_get_undefined(env, &undef);
    return undef;
  }

  int fds[3] = {-1, -1, -1};
  for (struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg); cmsg; cmsg = CMSG_NXTHDR(&msg, cmsg)) {
    if (cmsg->cmsg_level == SOL_SOCKET && cmsg->cmsg_type == SCM_RIGHTS &&
        cmsg->cmsg_len == CMSG_LEN(sizeof(fds))) {
      memcpy(fds, CMSG_DATA(cmsg), sizeof(fds));
    }
  }
  if (fds[0] < 0 || fds[1] < 0 || fds[2] < 0 || json_len > 16 * 1024 * 1024) {
    for (int i = 0; i < 3; i++) if (fds[i] >= 0) close(fds[i]);
    close(cfd);
    napi_value undef;
    napi_get_undefined(env, &undef);
    return undef;
  }

  char *payload = (char *)malloc(json_len + 1);
  if (!payload || read_all(cfd, payload, json_len) < 0) {
    free(payload);
    for (int i = 0; i < 3; i++) close(fds[i]);
    close(cfd);
    napi_value undef;
    napi_get_undefined(env, &undef);
    return undef;
  }
  payload[json_len] = '\0';

  fflush(stdout);
  fflush(stderr);
  for (int i = 0; i < 3; i++) {
    if (dup2(fds[i], i) < 0) _exit(125);
    close(fds[i]);
  }

  napi_value obj, v_cfd, v_json;
  napi_create_object(env, &obj);
  napi_create_int32(env, cfd, &v_cfd);
  napi_create_string_utf8(env, payload, json_len, &v_json);
  napi_set_named_property(env, obj, "clientFd", v_cfd);
  napi_set_named_property(env, obj, "payload", v_json);
  free(payload);
  return obj;
}

static napi_value finish_job(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);

  int32_t cfd = -1, code = 0;
  napi_get_value_int32(env, args[0], &cfd);
  napi_get_value_int32(env, args[1], &code);

  fflush(stdout);
  fflush(stderr);
  for (int i = 0; i < 3; i++) {
    if (dup2(g_saved[i], i) < 0) _exit(125);
  }
  write_all(cfd, &code, sizeof(code));
  close(cfd);

  napi_value undef;
  napi_get_undefined(env, &undef);
  return undef;
}

static napi_value init(napi_env env, napi_value exports) {
  napi_value fn1, fn2, fn3;
  napi_create_function(env, "createServer", NAPI_AUTO_LENGTH, create_server, NULL, &fn1);
  napi_create_function(env, "acceptJob", NAPI_AUTO_LENGTH, accept_job, NULL, &fn2);
  napi_create_function(env, "finishJob", NAPI_AUTO_LENGTH, finish_job, NULL, &fn3);
  napi_set_named_property(env, exports, "createServer", fn1);
  napi_set_named_property(env, exports, "acceptJob", fn2);
  napi_set_named_property(env, exports, "finishJob", fn3);
  napi_value restart;
  napi_create_function(env, "recycle", NAPI_AUTO_LENGTH, recycle, NULL, &restart);
  napi_set_named_property(env, exports, "recycle", restart);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
