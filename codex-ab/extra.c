#define _DEFAULT_SOURCE
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>
#include "parse.h"
#include "ref.h"
/* Extra verifier: unaligned starts, data flush against PROT_NONE guard pages on both sides. */
static char *region; static size_t pg;
static int fails;
static void run(const char *src, size_t len) {
    /* layout: [guard][data pages][guard]; place data so it ends exactly at the trailing guard */
    char *end = region + pg + 16 * pg; char *b = end - len; memcpy(b, src, len);
    if (sum_ints(b, len) != ref_sum_ints(b, len)) { if (fails++ < 5) fprintf(stderr, "end-flush FAIL len=%zu\n", len); }
    b = region + pg; memcpy(b, src, len); /* starts right after the leading guard */
    if (sum_ints(b, len) != ref_sum_ints(b, len)) { if (fails++ < 5) fprintf(stderr, "start-flush FAIL len=%zu\n", len); }
}
int main(void) {
    pg = (size_t)sysconf(_SC_PAGESIZE);
    region = mmap(NULL, 18 * pg, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    mprotect(region, pg, PROT_NONE); mprotect(region + 17 * pg, pg, PROT_NONE);
    static char src[16 * 4096];
    for (uint64_t seed = 1; seed <= 20000; seed++) {
        size_t cap = 1 + (size_t)(seed * 40503u % 700);
        size_t n = gen(src, cap, seed * 7919, 1 + (int)(seed % 18));
        run(src, n);
        if (n > 1 && src[n - 1] != '-') run(src + 1, n - 1); /* odd offsets inside the source */
    }
    /* pathological: only separators, only 18-digit negatives, single long number, '-'-dense */
    memset(src, ' ', 5000); run(src, 5000);
    size_t n = 0; while (n + 20 < 16 * 4096) { src[n++] = '-'; for (int k = 0; k < 18; k++) src[n++] = '9'; src[n++] = ','; } run(src, n);
    n = 0; while (n + 3 < 16 * 4096) { src[n++] = '-'; src[n++] = '1'; src[n++] = '\n'; } run(src, n);
    for (size_t L = 0; L <= 300; L++) { size_t m = 0; while (m < L) { src[m] = (char)('0' + m % 10); m++; } for (size_t k = 0; k < L; k += 19) src[k] = ','; run(src, L); }
    printf(fails ? "EXTRA FAILED %d\n" : "EXTRA PASSED\n", fails); return fails != 0;
}
