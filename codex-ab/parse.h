#pragma once
#include <stddef.h>
#include <stdint.h>
/* Sum of all integers in buf[0..len). See TASK.md for the format. */
uint64_t sum_ints(const char *buf, size_t len);
