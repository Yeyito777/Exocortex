#pragma once
#include <stddef.h>
#include <stdint.h>
static uint64_t ref_sum_ints(const char *buf, size_t len) {
    uint64_t sum = 0; size_t i = 0;
    while (i < len) {
        char c = buf[i];
        if (c == '-' || (c >= '0' && c <= '9')) {
            int neg = 0; if (c == '-') { neg = 1; i++; }
            uint64_t v = 0;
            while (i < len && buf[i] >= '0' && buf[i] <= '9') { v = v * 10 + (uint64_t)(buf[i] - '0'); i++; }
            sum += neg ? (uint64_t)0 - v : v;
        } else i++;
    }
    return sum;
}
/* Deterministic generator: mixed-length numbers, 1-3 separators. */
static uint64_t rng_state;
static uint64_t rnd(void) { rng_state ^= rng_state << 13; rng_state ^= rng_state >> 7; rng_state ^= rng_state << 17; return rng_state; }
static size_t gen(char *out, size_t cap, uint64_t seed, int maxdigits) {
    static const char seps[3] = {',', '\n', ' '};
    rng_state = seed ? seed : 1; size_t n = 0;
    for (;;) {
        int d; uint64_t r = rnd();
        int pick = (int)(r % 100);
        if (pick < 40) d = 1 + (int)(rnd() % 3); else if (pick < 75) d = 4 + (int)(rnd() % 4); else if (pick < 92) d = 8 + (int)(rnd() % 5); else d = 13 + (int)(rnd() % 6);
        if (d > maxdigits) d = maxdigits;
        size_t need = (size_t)d + 1 + 3;
        if (n + need >= cap) break;
        if (rnd() % 4 == 0) out[n++] = '-';
        for (int k = 0; k < d; k++) out[n++] = (char)('0' + rnd() % 10);
        int ns = 1 + (int)(rnd() % 3); if (rnd() % 2) ns = 1;
        for (int k = 0; k < ns; k++) out[n++] = seps[rnd() % 3];
    }
    return n;
}
