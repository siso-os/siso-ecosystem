/* Loads the library as any program would and asks it, a line at a time: "ask <wait ms>", "trust 0" or "epoch 0".
 * An answer is one line of numbers and then the bytes. cc -O2 reader.c -ldl -o reader; reader <library> <root> <shared file> */
#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

typedef int64_t (*ask_t)(const uint8_t *, size_t, const uint8_t *, size_t, uint64_t, uint32_t, uint8_t *, size_t, uint8_t *, size_t);
typedef uint64_t (*epoch_t)(const uint8_t *, size_t);
typedef uint32_t (*trap_t)(void);
static uint64_t now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return (uint64_t)t.tv_sec * 1000000000u + (uint64_t)t.tv_nsec; }

int main(int argc, char **argv) {
  if (argc != 4) return 2;
  void *lib = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
  if (!lib) { fprintf(stderr, "%s\n", dlerror()); return 3; }
  void (*enter)(void) = (void (*)(void))dlsym(lib, "blood_thread_enter");
  void (*leave)(void) = (void (*)(void))dlsym(lib, "blood_thread_leave");
  trap_t trap = (trap_t)dlsym(lib, "blood_last_trap_code");
  ask_t ask = (ask_t)dlsym(lib, "siso_fabric_ask");
  epoch_t epoch = (epoch_t)dlsym(lib, "siso_fabric_epoch");
  if (!ask || !epoch || !trap) { fprintf(stderr, "a symbol is missing\n"); return 3; }
  if (enter) enter();
  const uint8_t *root = (const uint8_t *)argv[2], *at = (const uint8_t *)argv[3];
  size_t cap = 1 << 20;
  uint8_t *out = malloc(cap), notes[128];
  char verb[16];
  unsigned long long wait;
  while (scanf("%15s %llu", verb, &wait) == 2) {
    memset(notes, 0, sizeof notes);
    uint64_t t = now();
    int64_t n = strcmp(verb, "epoch") == 0 ? (int64_t)epoch(at, strlen((const char *)at))
      : ask(root, strlen((const char *)root), at, strlen((const char *)at), wait, strcmp(verb, "trust") == 0, out, cap, notes, sizeof notes);
    uint64_t took = now() - t;
    uint32_t code = trap();
    /* a trap gives 0 back, and 0 bytes would read as an answer */
    if (code != 0) n = -9;
    printf("%lld %.3f %u", (long long)n, (double)took / 1e6, code);
    for (int i = 0; i < 16; i++) { uint64_t v; memcpy(&v, notes + i * 8, 8); printf(" %llu", (unsigned long long)v); }
    putchar('\n');
    if (n > 0 && strcmp(verb, "epoch") != 0) fwrite(out, 1, (size_t)n, stdout);
    fflush(stdout);
  }
  if (leave) leave();
  return 0;
}
