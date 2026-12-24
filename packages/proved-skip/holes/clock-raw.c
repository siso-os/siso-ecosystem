// a program with no library loader: the clock from the vDSO, before it opens anything
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
int main(int c, char **v) { return c > 1 && time(0) < atoll(v[1]) ? 0 : 1; }
