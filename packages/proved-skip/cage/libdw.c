// libdw.so, for a program that is linked with OpenSSL. OpenSSL stirs the processor's cycle counter, its process number and the nanosecond into
// each draw, so PostgreSQL would draw other bytes each time however fixed the kernel's are. This gives it the kernel's, which recorder.c fixes.
// It is all that has to be loaded into a program: clock, dates, free space and random bytes are answered at the system call, where a program
// without a loader or with an environment of its own asks too. OpenSSL's own keys do not come through here: recorder.c says so of `openssl`.
#include <sys/random.h>
#include <sys/types.h>
static int drawn(unsigned char *to, long n) {
  while (n > 0) { ssize_t k = getrandom(to, (size_t)n, 0); if (k <= 0) return 0; to += k; n -= k; }
  return n == 0;
}
int RAND_bytes(unsigned char *to, int n) { return drawn(to, n); }
int RAND_priv_bytes(unsigned char *to, int n) { return drawn(to, n); }
int RAND_status(void) { return 1; }
int RAND_poll(void) { return 1; }
