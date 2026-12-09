# TUI stall profiling

How to measure whether the TUI's main thread freezes, and on what, instead of
guessing from symptoms.

## The stall profiler

`EXOCORTEX_PROFILE_STALLS=FILE` makes a TUI write, on exit, every stretch its
event loop was blocked for 16 ms or more (a 2 ms interval that fired late),
every labelled span of 8 ms or more (`wire`: a socket read and the events it
carried, `event:<type>`, `render`, `input`), and a mark per presented frame
(`frame <conv> msgs=N off=M lines=L/H w=W`: L laid-out history rows in an
H-row area W wide, or `held` when render presented nothing), per
input and per arriving history payload (`event conversation_loaded`,
`conversation_history_loaded`, `display_blocks_loaded`, …), so first content
and a settled window can be read off the timeline. Off, it costs one function call per event, frame and input
([stallprofile.ts](../tui/src/stallprofile.ts)).

## The harness

[`scripts/dev/tui-stall-profile.ts`](../scripts/dev/tui-stall-profile.ts) runs
a real TUI in a pseudo-terminal, scripts mouse/keyboard bytes at given times,
and prints the longest stalls, the busiest spans and (with `--marks`) the
frame timeline:

```bash
scripts/dev/testd start <worktree>           # or a read-only tap, below
bun scripts/dev/tui-stall-profile.ts --ssh --st --focus CONV \
  --keys "$(printf '\e[<0;10;4M' | od -An -tx1 | tr -d ' \n')@3000" --seconds 8 --marks
```

- `--ssh` goes through `ssh-wan-sim.ts` (100 ms RTT by default); `--real-ssh
  ALIAS` uses real OpenSSH, and `--remote-command CMD` replaces the remote
  `exocortexd proxy`. It runs on macOS too (a small python3 pty relay replaces
  BSD `script`, which refuses a non-terminal stdin).
- `--st` answers the terminal queries the way the owner's st does (Kitty
  graphics, cell size, smooth scroll and image clip regions), so image and
  smooth-scroll paths run as on the Mac; `--save-output FILE` keeps what the
  TUI wrote to the terminal, and `--output-timing FILE` when each chunk
  arrived: [`scripts/dev/tui-frames.ts`](../scripts/dev/tui-frames.ts) OUT
  TIMING then prints the screen after every frame with its time (`--from MS`,
  `--lines A-B`, `--grep TEXT`), to see what a click shows frame by frame.
- `--scroll CONV=0.5` gives conversations a saved reading position.
- `--tui-prefix 'systemd-run --user --scope -q --unit=NAME'` puts the TUI alone
  in a cgroup; writing its `memory.high` pushes its heap to swap, to see what a
  swapped-out TUI costs (the Mac's situation below).
- `--cpu-prof DIR`, `--heap-prof DIR`: Bun's markdown profiles of the TUI.

`vmmap` on macOS suspends the process it inspects for 0.5-1 s: snapshotting a
measured TUI's memory shows up as an unlabelled stall of that size.

## Watching a real daemon read-only

[`scripts/dev/readonly-daemon-tap.ts`](../scripts/dev/readonly-daemon-tap.ts)
stands in for `exocortexd proxy` and forwards only read-only commands (loads,
history, tool outputs, images, accounts, subscribe), strips `clientHost`
(so client_bash is never routed to the measured TUI) and drops client_exec
events. With it, a measured TUI sees the main daemon's live streams, tasks and
full sidebar without being able to send, queue, abort or edit anything:

```bash
WAN_PROXY_ENTRY=$PWD/scripts/dev/readonly-daemon-tap.ts TAP_SOCKET=/path/to/main/exocortexd.sock \
  bun scripts/dev/tui-stall-profile.ts --ssh --st --focus CONV ...
```

## What it found (Oct 26 2026)

The owner reported a small freeze opening the busy paramount conversation over
`/ssh` from the Mac. Measured:

- The TUI's own work on that open is small: the longest block is 20-40 ms on
  whale and on the Mac (bun 1.3.14 and 1.4.2), at startup, on a sidebar
  switch, after scrolling back, opening it unread or while it streams. A
  25-minute live run watching it stream blocked 124 ms in total, 45 ms at most.
  The click paints "Loading conversation…" at once; the page lands one round
  trip later (~200 ms on the real link) and its backfill one more.
- What does freeze: the Mac was at 18 GB of 19.5 GB swap with ~62 GB of pages
  in the compressor, and had swapped out about two thirds of the owner's
  long-running TUI (85 MB of ~125 MB) and 89 MB of st. Pushing a TUI's heap to
  swap on whale (`--tui-prefix` + `memory.high`) makes the next click block
  150-230 ms while it pages back in; a fresh probe never sees it.

## Folded work on the wire (Oct 27 2026)

The owner reported freezes opening conversations whose single message holds a
very large number of tool calls (subagent turns of ~1,000 blocks and ~840 KB).
Measured on copies in a test daemon, folded view (the default), real TUI over
the simulated link (100 ms RTT, 2.5 MB/s; and 160 ms, 0.5 MB/s, about the
owner's measured Mac-to-whale throughput):

- Not the TUI's CPU: opening such a conversation blocked 25-35 ms at most.
- The wire: folded history shows a turn's reply only, but its pages carried
  every hidden tool call's input and summary (75-80% of the bytes; outputs
  were already left out). A page holds 128 KB, so scrolling past one
  1,000-call message took 6 sequential round trips (0.8 s, 1.4 s on the slow
  link) and a conversation with several took 22 (3.2 s, 5.4 s; 2.9 MB).
- Ctrl+O on a loaded giant turn blocks 60-130 ms rendering every call
  (syntax highlighting dominates). Unchanged; only the history around the view
  is shown in full now, so pressing it at the bottom no longer pays it.

Folded pages now leave that work out (`history-folded-elision`,
[daemon IPC](daemon-ipc.md#opening-a-conversation)); Ctrl+O, Ctrl+I and search
fetch it first ([elided-blocks.ts](../tui/src/events/elided-blocks.ts)). Same
runs after: opens 30-55% fewer bytes; those scrolls need no further page (0.8 s
/ 1.4 s to 0) or 4 instead of 22 (3.2 s to 1.0 s, 5.4 s to 1.3 s); Ctrl+O at the
bottom waits one round trip (~115 ms, ~190 ms on the slow link) and blocks
25 ms instead of 40-65 ms.

Follow-ups the same day:

- Showing all of an already-loaded huge message's work (Ctrl+O scrolled up,
  Ctrl+I) took 50-240 ms of render, about half of it syntax highlighting
  (every rule tried at every character) and a fifth heredoc scanning of
  commands with no `<<`. The highlighter now finds each token with one search
  of the rule set joined as an ordered alternation (output byte-identical,
  tested against the old one) and those scans are skipped: 50 -> 27, 238 -> 94,
  64 -> 27, 79 -> 47 ms ([bench](../scripts/dev/bench-tui-unfold.ts)). Making
  highlighting lazy (only rows in view) would save at most ~20 ms more on the
  worst of them, so it was not worth the plumbing.
- An open prefetches the newest screen's folded work right after its first
  paint (at most 32 KB; 0.9-4 KB on the wire): Ctrl+O and Ctrl+I at the bottom
  over 100 ms RTT went from 140-165 ms to 9-19 ms. First content is unchanged.
  The frame marks now say `view=folded|work|detail`.

## A conversation that delegates (Oct 28 2026)

The owner found opening 1793172749114-og7m06 (a top-level OpenAI chat whose
turns its subagents' reports split into ~90 short entries) still slow over
`/ssh`. Measured on a copy with its subagents, 60x79 history, 100 ms RTT:

- The TUI folds those reports to nothing, but the daemon's folded row
  estimate counted them as prompts, and each split-off fragment kept its last
  tool call (often a 20 KB `apply_patch`) although no finished turn shows it.
  The open and its backfill drew 10 rows, so the TUI held "Loading
  conversation…" and paged the whole conversation in serially: first content
  at 363 ms (656 ms at 160 ms RTT and 0.5 MB/s) against ~118 ms for an
  ordinary chat, 3 extra pages, 295 KB.
- At an `/ssh` startup the open and backfill land while only the connection
  progress paints, with no history layout, so the fill check gave up: the
  view held 1.5 s, then painted part of the conversation and waited for input.

Now the estimate leaves own subagents' messages out, finished entries' last
tool calls are elided too, and a fill check that came before the first
layout runs on that frame: 136 ms (244 ms on the slow link), one page,
152 KB; the startup open is complete in its first frame.
