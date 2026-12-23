#!/usr/bin/env python3
"""restore-db.py FIXTURE WORK: make WORK equal FIXTURE again, writing only the blocks that differ.

A run changes a few MB of the multi-GB database. Copying it anew for each run
wrote more to the disk than everything else on the machine, live daemon included.
"""
import os, sys

CHUNK = 1 << 20
fixture, work = (os.open(sys.argv[1], os.O_RDONLY), os.open(sys.argv[2], os.O_RDWR | os.O_CREAT, 0o600))
size = os.fstat(fixture).st_size
a, b = bytearray(CHUNK), bytearray(CHUNK)
written = since_sync = 0
for at in range(0, size, CHUNK):
    n = os.preadv(fixture, [a], at)
    if os.preadv(work, [b], at) == n and a == b:
        continue
    os.pwrite(work, memoryview(a)[:n], at)
    written += n
    since_sync += n
    if since_sync >= 64 * CHUNK:  # never a pile of dirty pages for others to wait behind
        os.fdatasync(work)
        since_sync = 0
os.ftruncate(work, size)
os.fdatasync(work)
print(f"restored {written >> 20} of {size >> 20} MB", file=sys.stderr)
