# When the daemon freezes

One thread answers every client, so whatever blocks it freezes everyone.
`daemon/src/freeze-monitor.ts` is always on and logs each freeze of 100 ms or
more to the daemon log:

    perf: event_loop_lag {"lagMs":360,"freezes":[{"job":"command new_conversation","ms":360,
      "running":11,"waitingForCpu":20,"blocked":329,"diskFaults":0,"parts":{"save chat":352}}],"jobs":{…}}

- `running`: on a CPU. `waitingForCpu`: ready, but other programs had the CPUs.
  `blocked`: asleep in the kernel, almost always a disk write or read; with
  `diskFaults`, reading its own memory back from swap or the program from disk.
  macOS reports only the whole process's CPU time and calls the rest blocked.
- `job` is the named work the freeze was in and `parts` the named work inside
  it. `between X and Y` (or `after X`) means none was named: it lies between those.
  It is listed behind the named jobs when they do not account for the freeze.
  Such a freeze is only seen by a tick (every 50 ms) that comes late, so one
  under 150 ms can be missed; `ms` includes up to 50 ms before it began.
- `jobs` is the time per job since the previous tick.

Name main-thread work that may be slow with `job("what it does", () => …)`; it
costs 0.15 µs. Only its synchronous part counts, up to the first `await`;
`mark("where")` names points in a long async function instead. Every call into
the SQLite store is already a job (`store appendMessages`).

The database is written in a worker
([design](./sqlite-conversation-store/design.md#connection-and-transaction-model)).
Where the main thread still waits for it, the job is `save: X` (a write that
blocks) or `wait for save: X` (a read behind one).

Starting a process stops the thread that starts it until the program is loaded
from disk (Bun uses `vfork`). Commands whose output is only collected go through
`runCommand` (`daemon/src/commands.ts`), which starts them in a worker. Others
(shell commands, agent servers, anything with live pipes) start on the main
thread, each named: `start command`.

File calls: use `fs/promises` on the turn path and in timers. Small files read
many times a turn (config.json, the instructions, tool texts) go through
`shared/src/kept-files.ts`, which keeps them in memory while they are unchanged.

At startup the chat list needs every row of `conversations`, and those pages lie
all over the database file. The command worker reads them into the system's file
cache, many at once (`table-read-ahead.ts`), while the main thread loads the
list in the table's own order; otherwise it waits for the disk once per page.

To see the kernel function a live freeze sleeps in, run
`scripts/dev/stall-watch.py PID` beside it.

## Priority and memory

`scripts/setup/install-daemon.sh` gives the systemd unit `CPUWeight=10000` and
`MemorySwapMax=0`. The daemon uses less than one CPU, but at a load of 100 on 12
CPUs its main thread waited for one 4-5 times as long with a weight of 1000,
which `scripts/dev/check` gives itself too. What agents run must not get either: shell commands and
Claude Code run in transient units (`tools/shell-runner.ts`,
`providers/anthropic/relay-client.ts`), and the Codex and Antigravity servers,
whose models' commands are their own children, in scopes that end with the
daemon (`outsideDaemonUnit`).

When the machine is short of memory, a request for a new page can make the main
thread write other programs' memory to disk first (`rq_qos_wait` in the freeze
line, with the number of `new pages`). Bun's allocator returned freed memory
after 0.1 s and fetched it again: about 950 pages a turn on the main thread.
`run-daemon.sh` makes it wait 5 s (`MIMALLOC_PURGE_DELAY`,
`MIMALLOC_PURGE_HOLES_MIN_INTERVAL`): about 200 pages, for 5-15 MB more held
afterwards and 40-60 MB more at the peak (perfbench `faults`). Never returning
half-used pages (`MIMALLOC_PURGE_HOLES=0`) halves it again but holds 75 MB more.
