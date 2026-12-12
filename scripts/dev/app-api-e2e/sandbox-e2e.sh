#!/usr/bin/env bash
# sandbox-e2e.sh — sandboxed app conversation end-to-end check (sandbox-e2e.ts) on a worktree's test
# daemon, with real Claude Haiku calls (PROVIDER=openai: GPT-6.3 Astra at high effort, the daemon's own
# tools under bubblewrap). Starts the worktree's test daemon and stops it at the end.
#
# Usage: [PROVIDER=openai] scripts/dev/app-api-e2e/sandbox-e2e.sh <worktree>

set -euo pipefail

HERE="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
COMMON_GIT_DIR="$(git -C "$HERE" rev-parse --path-format=absolute --git-common-dir)"
ROOT="$(dirname "$COMMON_GIT_DIR")"
NAME="${1:?Usage: sandbox-e2e.sh <worktree>}"
WT="$ROOT/.worktrees/$NAME"
[[ -d "$WT/daemon" ]] || { echo "No worktree $WT" >&2; exit 2; }
TESTD="$ROOT/scripts/dev/testd"
SOCKET="$(cd "$WT" && bun -e 'import { socketPath } from "./shared/src/paths"; process.stdout.write(socketPath())')"
export SOCKET
# A Minecraft jar from Gradle's cache, if there is one, to compile against.
MC_JAR="$(find "$HOME/.gradle/caches" -name 'minecraft-merged-deobf-*.jar' -print -quit 2>/dev/null || true)"
export MC_JAR

trap '"$TESTD" stop "$NAME" >/dev/null 2>&1 || true' EXIT
"$TESTD" stop "$NAME" >/dev/null 2>&1 || true
"$TESTD" start "$NAME"
sleep 2
DATA_DIR="$WT/config/data/instances/$NAME"
DAEMON_PID="$(cat "$WT/config/runtime/$NAME/exocortexd.pid")"
export DATA_DIR DAEMON_PID
timeout 1200 bun "$HERE/sandbox-e2e.ts"
