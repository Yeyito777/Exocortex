#!/usr/bin/env python3
"""Watch a process's main thread from outside and say what its freezes are made of.

    stall-watch.py PID [--seconds 60] [--min-ms 150]

Samples /proc every 10 ms. A stretch in which the thread never returned to its
event loop (epoll_wait) for --min-ms is one freeze, split into: running on a
CPU, waiting for a CPU, blocked (with the kernel function it slept in) and page
faults read from disk or swap. `memory` is how long something in the process's
control group waited for the kernel to free memory meanwhile, `new pages` the
thread's own page faults. Read-only and unprivileged: same user as PID.
"""
import argparse, collections, time
a = argparse.ArgumentParser(); a.add_argument("pid", type=int); a.add_argument("--seconds", type=float, default=60); a.add_argument("--min-ms", type=float, default=150)
o = a.parse_args(); base = f"/proc/{o.pid}/task/{o.pid}/"
def read(name):
    with open(base + name) as f: return f.read()
with open(f"/proc/{o.pid}/cgroup") as f: pressure = "/sys/fs/cgroup" + f.read().strip().split("::")[1] + "/memory.pressure"
def memory():
    try:
        with open(pressure) as f: return int(f.readline().rsplit("total=", 1)[1]) / 1e3
    except OSError: return 0
def sample():
    stat = read("stat").rsplit(") ", 1)[1].split(); cpu, wait, _ = map(int, read("schedstat").split())
    return stat[0], read("wchan") or "0", int(stat[9]), cpu, wait, int(stat[7])
end = time.monotonic() + o.seconds; start = None; first = None; before = 0; seen = collections.Counter(); total = collections.Counter(); n = 0; lastcpu = None
IDLE = {"ep_poll", "do_epoll_wait", "do_epoll_pwait"}
try:
    while time.monotonic() < end:
        t = time.monotonic(); s = sample(); idle = s[1] in IDLE
        if idle:
            if start is not None and (t - start) * 1000 >= o.min_ms:
                wall = (t - start) * 1000; cpu = (s[3] - first[3]) / 1e6; wait = (s[4] - first[4]) / 1e6; blocked = max(0, wall - cpu - wait)
                n += 1; total.update(wall=wall, cpu=cpu, wait=wait, blocked=blocked)
                print(f"{time.strftime('%H:%M:%S')} {wall:7.0f} ms  running {cpu:6.0f}  waiting for CPU {wait:6.0f}  blocked {blocked:6.0f}  disk faults {s[2]-first[2]:5d}  memory {memory()-before:5.0f}  new pages {s[5]-first[5]:5d}  {dict(seen.most_common(4))}", flush=True)
            start = None; seen.clear()
        else:
            if start is None: start, first, before = t, s, memory()
            if s[0] != "R": seen[f"{s[0]}:{s[1]}"] += 1
        time.sleep(0.01)
except (FileNotFoundError, ProcessLookupError): print("process ended")
print(f"{n} freezes; ms: " + ", ".join(f"{k} {v:.0f}" for k, v in total.items()))
