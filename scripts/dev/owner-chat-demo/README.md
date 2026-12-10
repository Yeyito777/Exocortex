# Owner-chat before/after demo

Screenshots of a busy day in a Paramount-like conversation, before (main) and
after (this branch), in every view, on the owner's path: the TUI talking to a
worktree daemon over `--ssh` through `scripts/dev/ssh-wan-sim.ts` (100 ms RTT).

```bash
git -C <repo> worktree add --detach <repo>/.worktrees/owner-chat-before 358964a1
# then, in it: sync_dependency_artifacts + bun install (scripts/dev/worktree-common.sh)
scripts/dev/owner-chat-demo/run.sh before   # main's TUI + daemon
scripts/dev/owner-chat-demo/run.sh after    # this worktree's
```

Outputs (default `~/Workspace/research/owner-chat-20261209`, override with `OUT=`):
`frames/<variant>-<view>.txt` (screen text), `frames/<variant>.out/.timing`
(raw terminal bytes for `scripts/dev/tui-frames.ts`), `png/<variant>-<view>.png`.
Views: before `default`, `ctrl-o`, `ctrl-i`; after `chat`, `messages` (Ctrl+O),
`work` (Ctrl+O back, Ctrl+I), `detail` (Ctrl+Shift+I).

- `build-fixture.ts`: seeds the day (18 Paramount turns: 3 typed owner turns,
  1 owner Discord DM, 6 mails, 4 Chrono wakes, 3 subagent reports, 1 exo
  message; 3 subagents in a `subagents` folder; 3 other conversations), plus
  the day before (5 owner exchanges, 9 quiet turns; `--no-prior-day` drops it)
  so Chat has more than a screen above today, and a quiet late evening after
  21:52 (`--quiet-tail N`, run.sh `QUIET_TAIL=N`, default 20) so the newest
  history page is all quiet work.
  `after` stamps `ownerReply`, uses terser quiet finals and adds three
  `send_user_message` calls with their `sent_message` entries
  (`sentMessageEntry`, the one place that shape lives). Paramount is pinned and
  marked unread in both (the TUI opens on it, so the mark clears on view).
- `daemon.sh`: the worktree's daemon on a private `EXOCORTEX_CONFIG_DIR` (no
  supervised tool daemons, `EXOCORTEX_SUPERVISE_EXTERNAL_DAEMONS=0`) with an
  empty `secrets/` (no borrowed marker) and a cleared environment, so no
  real login is reachable (anthropic=✗); stopped by its recorded PID only.
- `capture.ts`: text frames in a pty that answers like his st (adapted from
  `scripts/dev/tui-stall-profile.ts`, which writes tui-state.json into the
  checkout instead of the private config).
- `png.sh` + `inject-relay.py`: /usr/local/bin/st in nested dwm env `ocdemo`;
  the relay gives the TUI a 200x50 pty inside st and writes exact key bytes
  from a FIFO (st still answers the TUI's queries). No text is ever typed.
