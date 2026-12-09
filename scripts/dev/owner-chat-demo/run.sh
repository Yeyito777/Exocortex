#!/usr/bin/env bash
# Before/after demo of the owner-chat change: seed the busy day, start a private
# daemon, capture text frames (capture.ts) and PNGs (png.sh), stop the daemon.
#
#   run.sh before [WT]   WT defaults to <repo>/.worktrees/owner-chat-before (main at 358964a1)
#   run.sh after  [WT]   WT defaults to the worktree holding this script (owner-chat)
#   OUT=/path run.sh ... outputs (default ~/Workspace/research/owner-chat-20261209)
#   SKIP_PNG=1 / SKIP_TEXT=1 to do one half; QUIET_TAIL=N quiet turns after 21:52 (default 20).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SELF_WT="$(cd "$HERE/../../.." && pwd)"
REPO="$(dirname "$(git -C "$SELF_WT" rev-parse --path-format=absolute --git-common-dir)")"
VARIANT="${1:?before|after}"
case "$VARIANT" in
  before) WT="${2:-$REPO/.worktrees/owner-chat-before}"
          VIEWS='default=;ctrl-o=1b5b3131313b3575;ctrl-i=1b5b3131313b3575+1b5b3130353b3575' ;;
  # Chat, Messages (Ctrl+O), Work (Ctrl+O back, Ctrl+I), Detail (Ctrl+Shift+I).
  after)  WT="${2:-$SELF_WT}"
          VIEWS='chat=;messages=1b5b3131313b3575;work=1b5b3131313b3575+1b5b3130353b3575;detail=1b5b3130353b3675' ;;
  *) echo "before|after" >&2; exit 2 ;;
esac
OUT="${OUT:-$HOME/Workspace/research/owner-chat-20261209}"
CFG="$OUT/state/$VARIANT"
mkdir -p "$CFG"

"$HERE/daemon.sh" stop "$WT" "$CFG" >/dev/null 2>&1 || true
env -i HOME="$HOME" USER="$USER" PATH="$PATH" LANG=C.UTF-8 \
  bun "$HERE/build-fixture.ts" --worktree "$WT" --config "$CFG" --variant "$VARIANT" --quiet-tail "${QUIET_TAIL:-20}" > "$CFG/build.json"
FOCUS="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["paramount"])' "$CFG/build.json")"
"$HERE/daemon.sh" start "$WT" "$CFG"
trap '"$HERE/daemon.sh" stop "$WT" "$CFG" >/dev/null' EXIT

[[ -n "${SKIP_TEXT:-}" ]] || bun "$HERE/capture.ts" --worktree "$WT" --config "$CFG" --focus "$FOCUS" \
  --out "$OUT/frames" --prefix "$VARIANT" --views "$VIEWS"
[[ -n "${SKIP_PNG:-}" ]] || "$HERE/png.sh" "$WT" "$CFG" "$FOCUS" "$OUT/png" "$VARIANT" "$VIEWS" | grep -v '^launched'
