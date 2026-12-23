# Performance benchmark

`scripts/dev/perfbench/run REPO LABEL [groups]` starts REPO's daemon on a
throwaway copy of a fixture database and times what a client sees, to the last
byte of each answer. Groups: `sidebar open scroll full tools edit turn long start`
(default all, about a minute). Results: `~/.cache/exo-perf/results/LABEL.json`,
with the daemon's log beside it. `scripts/dev/perfbench/compare A B` prints two
runs side by side.

- The daemon runs in a bwrap sandbox: no network, no real config or logins, a
  scripted fake model. A copied chat can never act on anything. Keep it that way.
- "other clients wait" is the round trip of a ping sent every 5 ms from another
  thread while the group runs: how long the daemon was unavailable to anyone.
- `STALLS=1` also runs `scripts/dev/stall-watch.py`, which says what each freeze
  was made of (running, waiting for a CPU, blocked on disk); it works on any
  daemon or TUI PID. `PROF=1` writes a CPU profile (LABEL.prof.md). `KEEP=1`
  keeps the run's files. `BUN_JSC_logGC=1` logs collections (LABEL.err).
- `IOSTORM=1` writes and syncs files beside the daemon for the whole run, the
  condition that froze the live one (Dec 23 2026). It slows every process that
  saves to the same disk, so keep it to short groups.
- whale is usually busy: compare runs made back to back, twice each.

The fixture holds real chats: `~/.cache/exo-perf/fixture.sqlite3` (0700
directory), built by `make-fixture.py` from a copy of the live database. Never
commit it or anything printed from it.
