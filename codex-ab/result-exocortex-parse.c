#include "parse.h"
#include <immintrin.h>
#include <string.h>

typedef __m256i V;
#define B(x) _mm256_set1_epi8(x)
#define W(x) _mm256_set1_epi16(x)
#define D(x) _mm256_set1_epi32(x)
#define AND _mm256_and_si256
#define OR _mm256_or_si256
#define SUB _mm256_sub_epi8
#define MAX _mm256_max_epu8
#define SHUF _mm256_shuffle_epi8
#define LOAD(p) _mm256_loadu_si256((const V*)(p))
#define REP(...) _mm256_broadcastsi128_si256(_mm_setr_epi8(__VA_ARGS__))

static inline uint64_t lane_sum(V v) {
    int32_t a[8]; memcpy(a,&v,32);
    uint64_t s=0; for(int j=0;j<8;j++) s+=(uint64_t)(int64_t)a[j]; return s;
}
static uint64_t scalar(const char *p,size_t n) {
    uint64_t s=0,v=0,sign=0;
    for(size_t i=0;i<n;i++) if(p[i]>='0') v=10*v+(p[i]-'0'); else {
        s+=(v^sign)-sign; sign=-(uint64_t)(p[i]=='-'); v=0;
    }
    return s+(v^sign)-sign;
}
// In each 16-byte lane a separator at offset j has priority 64-j.
// A suffix maximum therefore identifies the nearest separator to the right.
static inline V local(V raw) {
    V seq=REP(64,63,62,61,60,59,58,57,56,55,54,53,52,51,50,49);
    V x=AND(_mm256_cmpgt_epi8(B('0'),raw),seq);
    x=MAX(x,_mm256_srli_si256(x,1));
    x=MAX(x,_mm256_srli_si256(x,2));
    x=MAX(x,_mm256_srli_si256(x,4));
    return MAX(x,_mm256_srli_si256(x,8));
}
uint64_t sum_ints(const char *buf,size_t len){
    if(len<96) return scalar(buf,len);
    size_t n=(len-32)&~(size_t)31;  // reserve one in-bounds lookahead vector
    uint64_t sum=0,carry=0;
    V raw=LOAD(buf),near=local(raw);
    V wide[6]={0};
    for(size_t i=0;i<n;){
        // The largest contribution of two adjacent digits to one base-1000
        // column is 9*100 + 9*10. Flush after 32 vectors to fit int16_t.
        V sums[6]={0};
        size_t end=n-i>32*32 ? i+32*32:n;
        for(;i<end;i+=32){
            // Adding the minus bits carries through the following digit bits,
            // clearing precisely those digits that belong to negative numbers.
            unsigned bits=_mm256_movemask_epi8(_mm256_cmpgt_epi8(raw,B(',')));
            unsigned m=_mm256_movemask_epi8(_mm256_cmpeq_epi8(raw,B('-')));
            uint64_t pos=(uint64_t)bits+m+carry;
            carry=pos>>32;
            V re=SHUF(D((int)pos),_mm256_setr_epi64x(0,0x0101010101010101LL,0x0202020202020202LL,0x0303030303030303LL));
            V bmask=_mm256_set1_epi64x(0x8040201008040201ULL);
            V neg=_mm256_cmpeq_epi8(AND(re,bmask),B(0));
            V dig=_mm256_subs_epu8(raw,B('0'));
            dig=SUB(_mm256_xor_si256(dig,neg),neg);
            raw=LOAD(buf+i+32);
            V next=local(raw);
            // A number has at most 18 digits, so checking the next two lanes
            // suffices even if the immediately following lane is all digits.
            V look1=_mm256_permute2x128_si256(near,next,0x21);
            V edge=SHUF(MAX(_mm256_subs_epu8(look1,B(16)),_mm256_subs_epu8(next,B(32))),B(0));
            V e=SUB(REP(63,62,61,60,59,58,57,56,55,54,53,52,51,50,49,48),MAX(near,edge));
            near=next;
            // e is the number of digits to the right. Each shuffle selects
            // weights 1, 10, 100 in just one base-1000 column. The end
            // columns need special indices since pshufb indexes modulo 16.
            V l=_mm256_min_epu8(e,B(15));
            V h=_mm256_subs_epu8(e,B(14));
#define ACC(j,x,...) sums[j]=_mm256_add_epi16(sums[j],_mm256_maddubs_epi16(SHUF(REP(__VA_ARGS__),x),dig))
            ACC(0,l,1,10,100,0,0,0,0,0,0,0,0,0,0,0,0,0);
            ACC(1,e,0,0,0,1,10,100,0,0,0,0,0,0,0,0,0,0);
            ACC(2,e,0,0,0,0,0,0,1,10,100,0,0,0,0,0,0,0);
            ACC(3,e,0,0,0,0,0,0,0,0,0,1,10,100,0,0,0,0);
            ACC(4,e,0,0,0,0,0,0,0,0,0,0,0,0,1,10,100,0);
            ACC(5,h,0,1,10,100,0,0,0,0,0,0,0,0,0,0,0,0);
#undef ACC
        }
        for(int j=0;j<6;j++) wide[j]=_mm256_add_epi32(wide[j],_mm256_madd_epi16(sums[j],W(1)));
        if (i % (32*65536) == 0 || i == n) {
            uint64_t s=0;
            for(int j=5;j>=0;j--) {
                s=s*1000+lane_sum(wide[j]);
                wide[j]=B(0);
            }
            sum+=s;
        }
    }
    // Prefix digits of a straddling number already have their full weights.
    size_t k=n; uint64_t v=0;
    while(k<len && buf[k]>='0') v=10*v+buf[k++]-'0';
    sum+=carry?-v:v;
    return sum+scalar(buf+k,len-k);
}
