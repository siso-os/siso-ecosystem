// Exercise the actual libc entry points with their normal child status.
#define _GNU_SOURCE
#include <spawn.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>
extern char **environ;
int main(int argc, char **argv) {
    if (argc < 4) return 125;
    char **args = argv + 2;
    if (!strcmp(argv[1], "exec")) { execve(*args, args, environ); return 126; }
    if (!strcmp(argv[1], "execvp")) { execvp(*args, args); return 126; }
    pid_t pid;
    int rc = !strcmp(argv[1], "spawn") ?
      posix_spawn(&pid, *args, NULL, NULL, args, environ) :
      posix_spawnp(&pid, *args, NULL, NULL, args, environ);
    int status;
    if (rc || waitpid(pid, &status, 0) != pid || !WIFEXITED(status)) return 125;
    return WEXITSTATUS(status);
}
