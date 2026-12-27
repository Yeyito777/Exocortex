# Tests

```bash
bun run check                      # everything, including all three typechecks
bun run check --changed            # only what this branch's changes can reach
bun run check --local              # stay on this machine at low priority
bun run check --ssh HOST --changed # do that work on a trusted SSH host
bun run check daemon tui           # some steps: typecheck, shared, daemon, tui
scripts/dev/test-select.ts --explain FILE   # which change picked FILE, and through what
bun run check --jobs 4             # workers per suite
EXOCORTEX_TYPECHECK=tsgo bun run check typecheck  # compare with tsgo
bun run typecheck                  # the three typechecks with tsc
bun run check --update-timings     # also rewrite test/timings/*.json
cd daemon && bun test src/foo.test.ts   # one file
cd daemon && bun test              # one suite, serially (~55 s for the daemon)
```

`scripts/dev/check.ts` runs the three typechecks and the shared, daemon and
TUI suites at the same time. It prints one line per step, then each failure
with its file and test name and the error, and exits 1 on any failure.

While iterating, run `bun run check --changed`; before merging, run the full
`bun run check`.

## Checking on another machine

Both commands print where they run. On whale they use Kitsune automatically
when fleet considers whale busy (at least 25% CPU pressure over ten seconds),
the existing fleet connection and slots are free, and Kitsune has CPU and
memory available. Use `--local` to stay here. An unavailable worker or a
broken link falls back to a local check. A failing test on Kitsune fails the
check. If the checkout changes while it runs, rerun against the new contents.

Kitsune uses a private, offline temporary checkout in fleet.slice, two workers
per suite and a read-only seed with test dependencies under
`~/.cache/fleet/exocortex`. Git patches reconstruct the local comparison tree
and then the tracked working edits. No credentials or local environment are
forwarded. Untracked files, changes outside the supported source and test
paths, a dependency or Bun mismatch, `--update-timings`, more than two workers
per suite or a typechecker override keep the run local. Review and mark new
sources with `git add -N path` to include them. Use `fleet off kitsune` to
pause automatic use across checkouts and `fleet on kitsune` to resume.

### Choosing a specific host

`bun run check --ssh HOST` runs the full check there. Add `--changed`, a step
or `--jobs N` as locally. Use a trusted Unix host with noninteractive SSH, the
same Bun revision, Git, ImageMagick 7, ffmpeg and the other test dependencies.
It needs an existing clone at `~/Workspace/exocortex` containing the base
commit. Set `EXOCORTEX_CHECK_REPO` locally to use a different absolute path
on the host. Fetch on the host first if its clone is behind the branch point.

The only source upload is the tracked Git diff from the local merge base
with `origin/main` (or `--base REF`). Review it before sending. This includes
uncommitted edits. Untracked files stop the check, so review new source files
and use `git add -N path` to include them. Ignored local data and the local
environment stay here. A fresh temporary clone on the host uses its own
dependencies from `bun install --frozen-lockfile`. It disappears after the
check, without switching the host's working copy or copying artifacts back.
Use `--update-timings` locally. SSH errors fail the command without starting
a local suite.

## What it does

- **Incremental typechecks.** On Bun 1.5 or newer the runner calls
  `bun check --no-script -i -p <package>`. The flag `--no-script` prevents the
  package's own check script from calling itself. Bun keeps separate
  `*.bun-check.tsbuildinfo` files under `node_modules/.cache/tsc/`. On older
  Bun versions, or with `EXOCORTEX_TYPECHECK=tsgo`, the runner uses the pinned
  TypeScript native preview in `node_modules/.bin/tsgo` with its own cache,
  falling back to tsc if absent. A diagnostic or crash fails the check.
- **Sharing a checkout.** When agents work together, have one run the broad
  check after their edits. Concurrent `bun run check --changed` calls in the
  same checkout wait for the active run. A waiter can use its success if
  the Git refs, tracked and untracked file metadata (contents for snapshots),
  Bun revision and environment (except launcher identity) match before and
  after the run.
  Otherwise it selects again and runs. The coordination file under
  `node_modules/.cache/exocortex-check/` stores only a digest and where the check ran. A crash
  releases the SQLite lock. Later invocations always run afresh, as do
  explicit steps, additional options and the full pre-merge command.
- **Suites run `bun test --parallel`.** Each test file runs in a fresh global
  in one of N worker processes. The daemon gets 7/6 of the CPU count and
  the others half, rounded and with a minimum of two. At a one-minute load
  above three per CPU, the runner halves these targets. Files start slowest
  first, ordered by
  `test/timings/<suite>.json` (tracked) and by this checkout's last run
  (`node_modules/.cache/exocortex-check/`). `FIRST_IN_FRESH_WORKER` in check.ts starts
  `tui/src/updatecheck.test.ts` first in a fresh worker: after other files,
  bun 1.4.2 can wedge its worker for good
  (`scripts/dev/repro/bun-isolate-hang.sh`; it hit other files too, and
  bun 1.4.4 doesn't hang).
- **Every file has its own config dir.** `test/setup-config.ts` (the preload
  in each `bunfig.toml`) makes a fresh `EXOCORTEX_CONFIG_DIR` per file, and
  refuses the live config. Nothing a test does reaches the main daemon. It
  also points `CLAUDE_CODE_BIN` at a missing file, so no test runs the real
  Claude Code CLI or uses the user's Claude login, and runs bash-tool commands
  as direct children rather than one `systemd-run` unit each, so they stay in
  the check's scope (`tools/bash.test.ts` tests the unit path).
- **One temp root per run.** The check points `TMPDIR` at `/tmp/exck-…` and
  removes it at the end, also after a failure, a timeout or Ctrl-C. Plain
  `bun test` sweeps its own leftover config dirs.
- **Low local priority.** The runner requests nice 19, inherited by its
  workers. On Linux it also uses a transient systemd scope with
  `CPUWeight=1` and `IOWeight=1` to leave room for interactive work. Without
  `systemd-run` or a user manager the check runs in place, as with
  `EXOCORTEX_CHECK_SCOPE=off`. When the check ends, anything left in its scope
  is killed, and it stops if the process that started it dies.
- **`--changed` picks by what the change reaches.** `scripts/dev/test-select.ts`
  follows each test file's imports and the files its code names in strings
  (an entry point it spawns, a prompt it reads) to the files changed since
  the branch left `origin/main`, uncommitted and untracked ones included
  (`--base REF` for another base). Typechecks run for the packages whose code
  changed and the packages that import from them. When a modified TypeScript
  module emits identical JavaScript, the selector still includes tests reading
  the source or its directory. Runtime edits in other files still propagate
  through that module. A changed test always runs. Deleting or moving a test
  still selects importers and readers of the old file and its directory.
  The selector runs everything and says why for package, lock, bunfig or
  tsconfig files, `test/`, the check scripts, non-test files deleted or
  renamed in a package, or a package file no code names. Files outside the
  packages that no code names (docs) pick nothing.
- **Nothing hangs.** Each test has a 5 s timeout by default. Each step runs in its own
  session. A step still running after `--timeout` (default 90 s) is listed
  with its processes and killed along with them. Under load, both default
  timeouts grow up to sixfold.

## Writing tests that stay fast

- **Don't sleep on a real timer.** Make the wait injectable and shrink it in
  the test, e.g. `setOpenAIWaitsForTest`, `setRelayHelloTimeoutsForTest`,
  `setClientExecLivenessForTest`, `setQueuePumpDelayForTest` (the daemon
  queue's readiness poll), `setUsageLimitRetryFloorForTest`,
  `setExternalToolsDebounceForTest`, or freeze the clock with `setSystemTime`.
  Restore the default after the test, and keep a test on the real value where
  the timing itself is what's tested.
- **Poll for the outcome, with a bound.** `for (… i < N && !done(); …) await
  Bun.sleep(10)` returns as soon as the work is done and fails if it never
  is. A fixed `sleep(100)` before an assert is slow when it passes and flaky
  under load.
- **Never race two things.** Gate the slower side on something the test
  controls (a file, a promise), as in `tools/bash-backgrounding.test.ts`.
- **Assume other files run at the same time.** Use `tmpdir()` and
  `mkdtemp`, never fixed paths, ports or checkout directories (point
  `EXOCORTEX_TEST_EXTERNAL_TOOLS_DIR` at a temp dir to add external tools).
  Restore any module or `process.env` state you change; plain `bun test`
  runs every file in one global.
- **Keep files short in time.** A file runs on one worker, so the slowest
  file sets the floor for its suite. Split one that grows past a few seconds,
  as `tools/bash.test.ts` was.
- **Kill what you spawn.** Kill process groups, not just the leader, and give
  `spawnSync` a `timeout`.
