#include "parse.h"

uint64_t sum_ints(const char *buf, size_t len) {
    uint64_t sum = 0;
    size_t i = 0;
    while (i < len) {
        char c = buf[i];
        if (c == '-' || (c >= '0' && c <= '9')) {
            int neg = 0;
            if (c == '-') { neg = 1; i++; }
            uint64_t v = 0;
            while (i < len && buf[i] >= '0' && buf[i] <= '9') {
                v = v * 10 + (uint64_t)(buf[i] - '0');
                i++;
            }
            sum += neg ? (uint64_t)0 - v : v;
        } else {
            i++;
        }
    }
    return sum;
}
