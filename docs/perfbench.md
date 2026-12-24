# Performance benchmark

`scripts/dev/perfbench/run REPO LABEL [groups]` starts REPO's daemon on a
throwaway copy of a fixture database and times what a client sees, to the last
byte of each answer. Groups: `sidebar open cold scroll full tools edit move queue turn watch faults quiet long restart start`
(default all, about a minute). Results: `~/.cache/exo-perf/results/LABEL.json`,
with the daemon's log beside it. `scripts/dev/perfbench/compare A B` prints two
runs side by side.

- The daemon runs in a bwrap sandbox: no network, no real config or logins, a
  scripted fake model. A copied chat can never act on anything. Keep it that way.
- "other clients wait" is the round trip of a ping sent every 5 ms from another
  thread while the group runs: how long the daemon was unavailable to anyone.
- In the turn group, "a tool call to the next request" is the daemon's own cost
  of a round (the tool's process included). "Overhead per round" also counts how
  late the fake model's 40 short sleeps ran, so it follows the machine's load.
- `faults` counts the pages the daemon asks the kernel for, per
  open and per turn, and the memory it holds. When memory is short each one can
  freeze the main thread. The daemon gets the allocator settings of REPO's
  `run-daemon.sh`; `MIMALLOC_PURGE_DELAY=100 run …` overrides one.
- `restart` (needs `PROVIDER=claude`) restarts the daemon while 24 big chats are
  at work, as the live one does: how long it takes to cut off and save their
  turns, to be gone, and to show the sidebar again. It then sends prompts to six
  of them, and fails if one takes the place of a turn that goes on.
- `STALLS=1` also runs `scripts/dev/stall-watch.py`, which says what each freeze
  was made of (running, waiting for a CPU, blocked on disk); it works on any
  daemon or TUI PID. `PROF=1` writes a CPU profile (LABEL.prof.md). `KEEP=1`
  keeps the run's files. `BUN_JSC_logGC=1` logs collections (LABEL.err).
- `PROVIDER=claude` runs the turn groups through a stand-in for Claude Code
  (`fake-claude`) in place of the OpenRouter-shaped model: what nearly every
  live chat does. Compare a turn's cost there; OpenRouter's rounds get dearer
  because each request carries the whole chat. `ROUNDS=480` lengthens the long turn.
- `bigchat` (only when named, with `PROVIDER=claude`, half a minute) sends messages to
  a Claude chat of 12,000 rows, each to a daemon just started that has nothing of
  it in memory ([short loads](async-conversation-loading.md#the-recent-part-of-a-claude-chat)).
- The database is `~/.cache/exo-perf/fixture-v16.sqlite3`, in the live one's
  format. A checkout that cannot open it (from before split display entries)
  gets `fixture.sqlite3`; `FIXTURE=` names another. Don't compare the two: in the old
  format a big chat's pages take several times longer to read, and a newer daemon converts it
  during the run, from 10 s after its start.
- `INLINE=1` writes the database on the daemon's main thread
  (`diagnostics.inlineSaves`), to compare with the writer.
- `SYSCALLS=1` records every file call of the daemon's main thread with its
  duration (LABEL.strace; times are longer than normal under strace).
- `PRELOAD=file.ts` loads a script into the daemon first, e.g. to count calls.
- `IOSTORM=1` writes and syncs files beside the daemon for the whole run, the
  condition that froze the live one (Dec 23 2026). It slows every process that
  saves to the same disk, so keep it to short groups.
- whale is usually busy: compare runs made back to back, twice each.

## The TUI

`scripts/dev/perfbench/run-tui REPO LABEL [groups]` starts REPO's daemon and its
real TUI in a pty (211x45), presses keys and reads the screen. Groups: `start
switch sidebar scroll views type stream agents` (default all, about three minutes).
Times run from the key press to the last byte of the frame that shows its
effect; "CPU ms each" is the TUI's own CPU per press.

- `agents` switches chats while 10 agents work and splits each switch into its
  stages, from the logs of both processes (kept as LABEL.log and LABEL.tui.log),
  with what the daemon was busy with during the slowest. After `scroll` it
  includes two chats left scrolled far up.
- `warm` (only when named, two minutes) opens the same chats in a TUI just
  started and in one that has opened 20 others.

- `DUMP=1` writes the screens (LABEL.screens.txt), `STALLS=1` the main thread's
  blocked stretches and spans ([tui-stall-profiling.md](tui-stall-profiling.md)),
  `PROF=1` a CPU profile of the TUI.
- `scripts/dev/bench-tui-open.ts` times only the TUI's work for opening chats
  (parse, apply, draw), in seconds and without a daemon. It reads the answers
  `BENCH_INSIDE=record-opens.ts scripts/dev/perfbench/run REPO LABEL` recorded
  (LABEL.events.jsonl). Its CPU column holds still on a busy machine.

## The TUI over SSH

`scripts/dev/perfbench/tui-ssh REPO` runs `ssh.ts`: the real TUI over a
simulated 100 ms link (`ssh-wan-sim.ts`, no bandwidth limit), opening chats for
the first time, again, left scrolled up and after a restart, then starting, then
typing while it starts. About a minute per checkout. `REPOS=a,b` compares
checkouts in one run, each with its own daemon; `VERBOSE=1` shows what each
freeze was made of. Repeat with the order reversed: the machine's load moves
these times more than most changes do. `tui-ssh REPO SCRIPT.ts` runs another
script in the same sandbox.

The fixtures hold real chats: `~/.cache/exo-perf/fixture*.sqlite3` (0700
directory), built by `make-fixture.py` from a copy of the live database. Never
commit them or anything printed from them.
