// fnv.c: two file names that rec.c's old 64-bit FNV-1a took for one, found by walking until two walks meet (distinguished points, 4 threads).
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifndef PRE
#define PRE "/opt/h/" // a name is this and 16 hex digits
#endif
static uint64_t start_h;
static inline uint64_t f(uint64_t x) { uint64_t h = start_h; for (int i = 60; i >= 0; i -= 4) h = (h ^ (uint8_t)"0123456789abcdef"[x >> i & 15]) * 1099511628211ull; return h; }
#define SLOTS (1 << 20)
static struct { uint64_t end, from, len; } tab[SLOTS]; static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER; static volatile int done;
static void meet(uint64_t a, uint64_t la, uint64_t b, uint64_t lb) {
  while (la > lb) { a = f(a); la--; } while (lb > la) { b = f(b); lb--; }
  if (a == b) return; for (;;) { uint64_t x = f(a), y = f(b); if (x == y) break; a = x; b = y; }
  done = 1; printf("%016llx %016llx\n", (unsigned long long)a, (unsigned long long)b); fflush(stdout);
}
static void *walk(void *p) { uint64_t s = (uint64_t)(uintptr_t)p * 0x9E3779B97F4A7C15ull + 12345;
  while (!done) { s = s * 6364136223846793005ull + 1442695040888963407ull; uint64_t x = s, n = 0; while ((x & 0xFFFFF) && n < (1u << 25) && !done) { x = f(x); n++; } if (x & 0xFFFFF) continue;
    pthread_mutex_lock(&mu); size_t i = (x >> 20) & (SLOTS - 1); while (tab[i].len && tab[i].end != x) i = (i + 1) & (SLOTS - 1); if (tab[i].len) { if (!done) meet(tab[i].from, tab[i].len, s, n); } else { tab[i].end = x; tab[i].from = s; tab[i].len = n ? n : 1; } pthread_mutex_unlock(&mu); }
  return 0; }
int main(void) { start_h = 1469598103934665603ull ^ (uint8_t)'O'; for (const char *p = PRE; *p; p++) start_h = (start_h ^ (uint8_t)*p) * 1099511628211ull;
  pthread_t t[4]; for (long i = 0; i < 4; i++) pthread_create(&t[i], 0, walk, (void *)(i + 1)); for (int i = 0; i < 4; i++) pthread_join(t[i], 0); }
