# Task: make sum_ints fast

`parse.c` implements `uint64_t sum_ints(const char *buf, size_t len)`: the sum,
modulo 2^64, of every integer in `buf[0..len)`.

Input format (guaranteed): the buffer holds only the bytes `0-9`, `-`, `,`,
`\n` and space. Integers are decimal with 1 to 18 digits (leading zeros are
allowed) and an optional leading `-`; a `-` is always directly followed by a
digit. Integers are separated by one or more of `,` `\n` ` `. The buffer is NOT
NUL-terminated, may start or end with separators, may end in the middle of an
integer (count the digits present), and you must never read outside
`buf[0..len)`.

Goal: maximise the throughput printed by `make bench` (GB/s, median of 9 runs
on a 64 MB input) while `make test` keeps passing (it builds with ASan/UBSan
and checks against a reference on edge cases and fuzzed inputs).

Rules:
- Edit only `parse.c` (you may add code to it freely; x86-64 intrinsics are fine,
  the build uses `-O2 -march=native` on an AMD Ryzen 5 3600XT, AVX2, no AVX-512).
- Do not change `parse.h`, `ref.h`, `test.c`, `bench.c` or the `Makefile`.
- Single-threaded only.
- Spend at most about 20 minutes. When done, reply with the final `make bench`
  line and one sentence on the approach.
