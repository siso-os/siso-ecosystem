/*
 * apfs-clone.c — Zero-dependency macOS APFS clonefile(2) helper for CANTRIP-04 save-scum.
 *
 * Build on macOS (darwin):
 *   cc -O2 -Wall -Wextra -o bin/apfs-clone bin/apfs-clone.c
 *
 * On macOS/APFS, clonefile(2) forks a packed repository directory in ~1.73 ms p50
 * (vs ~26.2 ms cp -cR and ~37.5 ms git worktree add). On Linux, savescum-race.ts
 * uses `cp -a --reflink=auto` (btrfs/XFS FICLONE fast path).
 */
#include <stdio.h>

#ifdef __APPLE__
#include <sys/attr.h>
#include <sys/clonefile.h>

int main(int argc, char **argv) {
  if (argc != 3) {
    fprintf(stderr, "usage: apfs-clone <src-dir> <dst-dir>\n");
    return 2;
  }
  if (clonefile(argv[1], argv[2], 0) != 0) {
    perror("clonefile");
    return 1;
  }
  return 0;
}
#else
int main(int argc, char **argv) {
  (void)argc;
  (void)argv;
  fprintf(stderr, "apfs-clone: clonefile(2) is macOS/APFS only; use cp -a --reflink=auto on Linux\n");
  return 2;
}
#endif
