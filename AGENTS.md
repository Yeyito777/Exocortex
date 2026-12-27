# Agent notes

- Never stop an Exocortex daemon with `pkill`, `killall` or a command-line
  pattern (`bun run src/main.ts` also matches the main daemon). Use
  `scripts/dev/testd start|stop <worktree>` or `scripts/dev/exotest`, or kill
  only a PID you recorded yourself. See [docs/dev-daemons.md](docs/dev-daemons.md).
- Never stop the main daemon (`exocortexd-main …`); restart it only through the
  exo tool's restart action.
- Worktree daemons read the main logins and never write or refresh them
  (docs/dev-daemons.md#credentials-in-worktree-daemons). Never point a
  worktree's `config/secrets` back at the main directory.
- While iterating, run `bun run check --changed` (only the tests and
  typechecks your changes can reach); before a merge, run `bun run check` at
  the repo root (all typechecks and test suites in parallel). When several
  agents share a checkout, coordinate one broad run after their edits.
  Both checks use Kitsune automatically when whale is busy and Kitsune is
  free. They print the location and fall back locally at low priority if
  unavailable. Use `--local` to force a local run. Tests must poll, fail
  fast and pass alongside every other file. See [docs/testing.md](docs/testing.md).
