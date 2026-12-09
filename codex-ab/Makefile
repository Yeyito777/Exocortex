CC ?= cc
CFLAGS ?= -O2 -march=native -std=c11 -Wall -Wextra
test: test.c parse.c parse.h ref.h
	$(CC) $(CFLAGS) -g -fsanitize=address,undefined -fno-sanitize-recover=all -o test test.c parse.c && ./test
bench: bench.c parse.c parse.h ref.h
	$(CC) $(CFLAGS) -o bench bench.c parse.c && ./bench
.PHONY: test bench
