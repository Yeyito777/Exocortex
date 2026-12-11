#!/usr/bin/env bash
# Live turns on the owner's path: the busy-day fixture, Paramount moved onto a
# fake model (fake-model.ts: thinks HOLD s, answers, never calls tools), and
# PNGs while an owner turn runs, once it answered, and while a quiet turn
# (an exo delegation) runs. No real model is reachable: private config, empty
# secrets, a made-up key and a localhost baseUrl.
#
#   live.sh LABEL WT 'VIEWKEYS'   e.g. live.sh before <main worktree> ''   live.sh after <this worktree> ''
#   OUT=/path (default ~/Workspace/research/owner-chat-20261209/live), HOLD=25, PORT=18734,
#   CHAT_DELAY=S (the quiz answer's send_user_message held back S s)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LABEL="${1:?label}"; WT="$(cd "${2:?worktree}" && pwd)"; VIEWKEYS="${3:-}"
OUT="${OUT:-$HOME/Workspace/research/owner-chat-20261209/live}"
HOLD="${HOLD:-25}"; PORT="${PORT:-18734}"
CFG="$OUT/state/$LABEL"; mkdir -p "$CFG"
export DEMO_DEEPSEEK_KEY="sk-demo-not-a-real-key"

"$HERE/daemon.sh" stop "$WT" "$CFG" >/dev/null 2>&1 || true
env -i HOME="$HOME" USER="$USER" PATH="$PATH" LANG=C.UTF-8 \
  bun "$HERE/build-fixture.ts" --worktree "$WT" --config "$CFG" --variant after --quiet-tail "${QUIET_TAIL:-20}" > "$CFG/build.json"
FOCUS="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["paramount"])' "$CFG/build.json")"
python3 -I - "$CFG" "$PORT" <<'PY'
import json, sys
cfg, port = sys.argv[1], sys.argv[2]
c = json.load(open(f"{cfg}/config.json"))
c.setdefault("providers", {})["deepseek"] = {"baseUrl": f"http://127.0.0.1:{port}"}
# New conversations (Ctrl+P) start on the fake model too.
c.setdefault("defaults", {})["conversation"] = {"provider": "deepseek", "model": "deepseek-v4-pro", "effort": "high", "fastMode": False}
json.dump(c, open(f"{cfg}/config.json", "w"), indent=2)
PY

bun "$HERE/fake-model.ts" --port "$PORT" --hold "$HOLD" --tool "${TOOL:-30}" --chat-delay "${CHAT_DELAY:-0}" > "$CFG/fake-model.log" 2>&1 &
MODEL_PID=$!
# Not in $(…): the daemon inherits the script's stdout, so a substitution would wait for it to exit.
"$HERE/daemon.sh" start "$WT" "$CFG" > "$CFG/start.out"
SOCK="$(sed -n 's/.* socket //p' "$CFG/start.out")"
trap '"$HERE/daemon.sh" stop "$WT" "$CFG" >/dev/null; kill "$MODEL_PID" 2>/dev/null || true' EXIT
bun "$HERE/ipc.ts" "$SOCK" set-model "$FOCUS"

HOOKS="$CFG/hooks"; mkdir -p "$HOOKS"
printf '#!/bin/sh\nexec bun %q %q owner %q %q\n' "$HERE/ipc.ts" "$SOCK" "$FOCUS" "anything else for today?" > "$HOOKS/owner"
printf '#!/bin/sh\nexec bun %q %q quiet %q %q\n' "$HERE/ipc.ts" "$SOCK" "$FOCUS" "[mail sweep] 2 new messages in the inbox" > "$HOOKS/quiet"
printf '#!/bin/sh\nsleep 6\n' > "$HOOKS/later"
printf '#!/bin/sh\nsleep 1.5\n' > "$HOOKS/soon"
printf '#!/bin/sh\nexec bun %q %q owner %q %q\n' "$HERE/ipc.ts" "$SOCK" "$FOCUS" "check the build please" > "$HOOKS/ownertool"
printf '#!/bin/sh\nsleep %s\n' "$((HOLD + 4))" > "$HOOKS/finish"
chmod +x "$HOOKS"/*
# His message typed while the turn runs (key bytes only, into the prompt; the fake model gets it).
# CONFIRM: keys after Enter, e.g. 0d to take the queue prompt's default where it still asks.
TYPED="$(python3 -I -c 'print("also book the Copa flight".encode().hex())')"
SEND="${TYPED}+0d${CONFIRM:++$CONFIRM}"
ASK="$(python3 -I -c 'print("what time is the tutorial?".encode().hex())')"
THANKS="$(python3 -I -c 'print("great, thanks".encode().hex())')"
QUIZ="$(python3 -I -c 'print("what is the quiz on?".encode().hex())')"
MIDTERM="$(python3 -I -c 'print("and the midterm?".encode().hex())')"
# VIEWS: a different shot list (live.sh's own: owner/quiet turns over IPC);
# typed: his own message typed and sent from an idle chat, shot at once, 1.5 s, 7.5 s and done;
# steer: his "check the build" turn sits in a slow bash call (TOOL s) and he sends
# a message meanwhile, shot at once, 1.5 s, 7.5 s, once delivered and done;
# new: the same in a new conversation (Ctrl+P); newopen: only the new draft, to check its model first.
case "${VIEWS:-}" in
  new) VIEWS="new-open=10;new-0=${ASK}+0d;new-1=@soon;new-live=@later;new-done=@finish" ;;
  newopen) VIEWS="new-open=10" ;;
  steer) VIEWS="steer-tool=@ownertool+@later;steer-0=${SEND};steer-1=@soon;steer-live=@later;steer-delivered=@finish+@finish;steer-done=@finish" ;;
  typed) VIEWS="typed-0=${ASK}+0d;typed-1=@soon;typed-live=@later;typed-done=@finish" ;;
  # brief: "great, thanks" (a 👍 on it) and a question about the quiz (a quoted reply), typed in Chat.
  brief) VIEWS="brief-thanks=${THANKS}+0d+@later;brief-quiz=${QUIZ}+0d+@later;brief-messages=1b5b3131313b3575" ;;
  # reply: after the quoted answer, r on it (Esc, Ctrl+N into the history, k k, r), the bar while typing, then sent.
  # replysteer: the same while his "check the build" turn sits in a slow tool call (a steer).
  replysteer) VIEWS="rs-quiz=${QUIZ}+0d+@later;rs-tool=@ownertool+@soon;rs-bar=1b+0e+6b+6b+72+${MIDTERM};rs-sent=0d+@soon;rs-done=@finish+@finish" ;;
  reply) VIEWS="reply-quiz=${QUIZ}+0d+@later;reply-bar=1b+0e+6b+6b+72+${MIDTERM};reply-sent=0d+@later;reply-messages=1b5b3131313b3575" ;;
  "") VIEWS="idle=${VIEWKEYS};owner-live=@owner+@later;sent-while-working=${SEND}+@later;owner-done=@finish;second-done=@finish;quiet-live=@quiet+@later;quiet-done=@finish" ;;
esac
HOOKS="$HOOKS" SETTLE="${SETTLE:-1}" "$HERE/png.sh" "$WT" "$CFG" "$FOCUS" "$OUT/png" "$LABEL" "$VIEWS" | grep -v '^launched'
