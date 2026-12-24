// play <answer-folder> <exit code>: gives back what a program did last time. It writes the folder's `out` and `err` to its own output and
// error and ends with that code. The files the program wrote are already back in place when this starts (answers.ts).
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

static int pour(const char *dir, const char *name, int to) {
  char at[4096], b[1 << 16];
  if (snprintf(at, sizeof at, "%s/%s", dir, name) >= (int)sizeof at) return 1;
  int from = open(at, O_RDONLY | O_CLOEXEC);
  if (from < 0) return 1;
  for (;;) {
    ssize_t n = read(from, b, sizeof b);
    if (n <= 0) { close(from); return n < 0; }
    for (ssize_t done = 0, k; done < n; done += k)
      if ((k = write(to, b + done, (size_t)(n - done))) < 0) return 1;
  }
}

int main(int argc, char **argv) {
  if (argc != 3 || pour(argv[1], "out", 1) || pour(argv[1], "err", 2)) { fputs("recall: a stored answer could not be given back\n", stderr); return 125; }
  return atoi(argv[2]);
}
