#define _POSIX_C_SOURCE 199309L
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include "parse.h"
#include "ref.h"
static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec + t.tv_nsec * 1e-9; }
static int cmp(const void *a, const void *b) { double x = *(const double *)a, y = *(const double *)b; return (x > y) - (x < y); }
int main(void) {
    size_t cap = 64u << 20; char *buf = malloc(cap);
    size_t n = gen(buf, cap, 12345, 18);
    uint64_t want = ref_sum_ints(buf, n);
    enum { R = 9 }; double t[R]; volatile uint64_t sink = 0;
    for (int r = 0; r < R; r++) { double a = now(); uint64_t s = sum_ints(buf, n); t[r] = now() - a; sink += s; if (s != want) { printf("WRONG RESULT\n"); return 1; } }
    qsort(t, R, sizeof *t, cmp);
    printf("median %.3f ms  %.3f GB/s  (%zu bytes)\n", t[R / 2] * 1e3, n / t[R / 2] / 1e9, n);
    return 0;
}
