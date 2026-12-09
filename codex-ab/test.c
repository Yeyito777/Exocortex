#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "parse.h"
#include "ref.h"
static int fails = 0;
static void check(const char *s, size_t len, const char *what) {
    /* Copy into an exact-size heap buffer so reads past len are caught by ASan. */
    char *b = malloc(len ? len : 1); memcpy(b, s, len);
    uint64_t want = ref_sum_ints(b, len), got = sum_ints(b, len);
    if (want != got) { if (fails < 10) fprintf(stderr, "FAIL %s: len=%zu want=%llu got=%llu\n", what, len, (unsigned long long)want, (unsigned long long)got); fails++; }
    free(b);
}
int main(void) {
    const char *fixed[] = {"", "0", "-0", "7", "-7", "12,34", "1\n2 3", "999999999999999999", "-999999999999999999",
        "000000000000000001", "1,,,2", "1 \n,2", ",,,", "\n", "-1,-2,-3", "123456789012345678,-123456789012345678", "5,"};
    for (size_t i = 0; i < sizeof fixed / sizeof *fixed; i++) check(fixed[i], strlen(fixed[i]), fixed[i]);
    char *buf = malloc(1 << 16);
    for (uint64_t seed = 1; seed <= 3000; seed++) {
        size_t cap = 1 + (size_t)(seed * 2654435761u % 4000);
        size_t n = gen(buf, cap, seed, 1 + (int)(seed % 18));
        check(buf, n, "random");
        /* every prefix-truncation of small buffers (can end mid-number or right after '-' digit) */
        if (seed < 200) for (size_t k = 0; k <= n; k++) if (k == 0 || buf[k-1] != '-') check(buf, k, "prefix");
    }
    /* all-max-length and all-tiny streams */
    for (int md = 1; md <= 18; md++) { size_t n = gen(buf, 1 << 16, 99 + md, md); check(buf, n, "maxdigits"); }
    free(buf);
    if (fails) { printf("TESTS FAILED: %d\n", fails); return 1; }
    printf("TESTS PASSED\n"); return 0;
}
