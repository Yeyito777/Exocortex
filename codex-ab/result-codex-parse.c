#include "parse.h"
#include <immintrin.h>

typedef __m256i Vec;

static inline Vec byte(int n) { return _mm256_set1_epi8((char)n); }

static inline Vec pack(Vec a, Vec b) {
    return _mm256_permute4x64_epi64(_mm256_packus_epi16(a, b), 0xd8);
}

typedef struct {
    Vec value, odd_digit, local;
} Pairs;

static inline Pairs pair_info(const char *p, unsigned *carry) {
    Vec a = _mm256_loadu_si256((const Vec *)p);
    Vec b = _mm256_loadu_si256((const Vec *)(p + 32));
    Vec even = pack(_mm256_and_si256(a, _mm256_set1_epi16(255)),
                    _mm256_and_si256(b, _mm256_set1_epi16(255)));
    Vec odd = pack(_mm256_srli_epi16(a, 8), _mm256_srli_epi16(b, 8));
    Vec d0 = _mm256_cmpgt_epi8(even, byte('/'));
    Vec d1 = _mm256_cmpgt_epi8(odd, byte('/'));
    Vec m0 = _mm256_cmpeq_epi8(even, byte('-'));
    Vec m1 = _mm256_cmpeq_epi8(odd, byte('-'));
    Vec full = _mm256_and_si256(d0, d1);
    /* One bit per pair. Adding a start bit carries through all subsequent
       two-digit pairs and stops at the first pair containing a delimiter. */
    unsigned digits = (unsigned)_mm256_movemask_epi8(full);
    unsigned starts = (unsigned)_mm256_movemask_epi8(_mm256_or_si256(m0, m1));
    uint64_t signs = (uint64_t)digits + 2 * (uint64_t)starts + *carry;
    *carry = (unsigned)(signs >> 32);
    unsigned incoming = (unsigned)signs ^ digits;
    Vec repeated = _mm256_shuffle_epi8(
        _mm256_set1_epi32((int)incoming),
        _mm256_setr_epi64x(0, 0x0101010101010101LL, 0x0202020202020202LL, 0x0303030303030303LL));
    Vec bits = _mm256_set1_epi64x((long long)0x8040201008040201ULL);
    Vec is_neg = _mm256_cmpeq_epi8(_mm256_and_si256(repeated, bits), bits);
    is_neg = _mm256_or_si256(m0, _mm256_and_si256(is_neg, d0));

    Vec e = _mm256_subs_epu8(even, byte('0'));
    Vec o = _mm256_subs_epu8(odd, byte('0'));
    Vec tens = _mm256_shuffle_epi8(_mm256_broadcastsi128_si256(_mm_setr_epi8(
                                       0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 0, 0, 0, 0, 0, 0)),
                                   e);
    Vec v = _mm256_blendv_epi8(e, _mm256_add_epi8(tens, o), d1);
    v = _mm256_sign_epi8(v, _mm256_or_si256(is_neg, byte(1)));

    /* Encode the first delimiter in a pair as 96 minus its byte offset.
       A suffix maximum locates the closest delimiter in this 128-bit lane. */
    Vec pos = _mm256_broadcastsi128_si256(
        _mm_setr_epi8(96, 94, 92, 90, 88, 86, 84, 82, 80, 78, 76, 74, 72, 70, 68, 66));
    Vec x = _mm256_andnot_si256(full, _mm256_add_epi8(pos, d0));
    x = _mm256_max_epu8(x, _mm256_srli_si256(x, 1));
    x = _mm256_max_epu8(x, _mm256_srli_si256(x, 2));
    x = _mm256_max_epu8(x, _mm256_srli_si256(x, 4));
    x = _mm256_max_epu8(x, _mm256_srli_si256(x, 8));
    return (Pairs){v, d1, x};
}

static inline Vec following_lengths(Vec local, Vec next) {
    Vec pos = _mm256_broadcastsi128_si256(
        _mm_setr_epi8(94, 92, 90, 88, 86, 84, 82, 80, 78, 76, 74, 72, 70, 68, 66, 64));
    Vec adjacent = _mm256_permute2x128_si256(local, next, 0x21);
    Vec boundary = _mm256_sub_epi8(_mm256_shuffle_epi8(adjacent, byte(0)), byte(32));
    /* The 18-digit limit guarantees a delimiter in the following 32 bytes. */
    return _mm256_sub_epi8(pos, _mm256_max_epu8(_mm256_srli_si256(local, 1), boundary));
}

static const int8_t weights[6][16] = {{1, 10, 100},       {[3] = 1, 10, 100},  {[6] = 1, 10, 100},
                                      {[9] = 1, 10, 100}, {[12] = 1, 10, 100}, {[12] = 1, 10, 100}};

static uint64_t scalar(const char *p, size_t len, unsigned neg) {
    uint64_t sum = 0, value = 0;
    for (size_t i = 0; i < len; ++i) {
        unsigned c = (unsigned char)p[i];
        if (c >= '0')
            value = value * 10 + c - '0';
        else {
            sum += neg ? -value : value;
            value = 0;
            neg = c == '-';
        }
    }
    return sum + (neg ? -value : value);
}

uint64_t sum_ints(const char *buf, size_t len) {
    enum { TILE = 64 };
    size_t i = 0;
    unsigned neg = 0;
    uint64_t total = 0;
    if (len < 128)
        return scalar(buf, len, 0);

    while (len - i >= 128) {
        size_t n = (len - i) / 64 - 1;
        if (n > TILE)
            n = TILE;
        Vec vals[TILE], exps[TILE];
        Pairs current = pair_info(buf + i, &neg);
        unsigned ahead = neg;
        for (size_t j = 0; j < n; j++) {
            neg = ahead;
            Pairs next = pair_info(buf + i + 64 * (j + 1), &ahead);
            exps[j] =
                _mm256_and_si256(current.odd_digit, following_lengths(current.local, next.local));
            vals[j] = current.value;
            current = next;
        }

        /* Each lookup selects 1, 10 or 100 for its three decimal places.
           Adding 112 sets the shuffle zero bit at exponents 16 and 17.
           The last table instead shifts places 15..17 into slots 12..14. */
        Vec sums[6] = {0};
#pragma GCC unroll 2
        for (size_t j = 0; j < n; j++) {
            Vec low = _mm256_add_epi8(exps[j], byte(112));
            Vec high = _mm256_sub_epi8(exps[j], byte(3));
#pragma GCC unroll 6
            for (int limb = 0; limb < 6; limb++) {
                Vec w =
                    _mm256_broadcastsi128_si256(_mm_loadu_si128((const __m128i *)weights[limb]));
                Vec mul = _mm256_shuffle_epi8(w, limb == 5 ? high : low);
                Vec part = _mm256_maddubs_epi16(mul, vals[j]);
                sums[limb] =
                    _mm256_add_epi32(sums[limb], _mm256_madd_epi16(part, _mm256_set1_epi16(1)));
            }
        }
        uint64_t subtotal = 0;
        for (int limb = 5; limb >= 0; limb--) {
            int32_t lanes[8];
            _mm256_storeu_si256((Vec *)lanes, sums[limb]);
            int32_t s = 0;
            for (int k = 0; k < 8; k++)
                s += lanes[k];
            subtotal = subtotal * 1000 + (uint64_t)s;
        }
        total += subtotal;
        i += 64 * n;
    }
    /* Digits before i already include their full place weight. The tail
       therefore needs only the sign of a number crossing this boundary. */
    return total + scalar(buf + i, len - i, neg);
}
