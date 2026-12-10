#!/usr/bin/env bash
# Start/stop a worktree daemon on a private config dir (EXOCORTEX_CONFIG_DIR),
# by recorded PID only. The environment is cleared so no inherited socket,
# Claude Code account or API key reaches it; CFG/secrets is private and empty.
#
#   daemon.sh start WT CFG     prints the socket path
#   daemon.sh stop  WT CFG
set -euo pipefail
ACTION="${1:?start|stop}"; WT="$(cd "${2:?worktree}" && pwd)"; CFG="$(cd "${3:?config dir}" && pwd)"
NAME="$(basename "$WT")"
PID_FILE="$CFG/demo-daemon.pid"
LOG="$CFG/demo-daemon.log"
[[ ! -e "$CFG/secrets/.borrowed-from-main" ]] || { echo "refusing: $CFG/secrets is borrowed from main" >&2; exit 1; }

clean_env() {
  # DEMO_DEEPSEEK_KEY (live.sh): a made-up key for the fake model, never a real one from the environment.
  # EXOCORTEX_SUPERVISE_EXTERNAL_DAEMONS=0: never the owner's tool daemons (cald, mail, WhatsApp, ...), even run from the main checkout.
  env -i HOME="$HOME" USER="$USER" PATH="$PATH" LANG=C.UTF-8 TERM="${TERM:-xterm-256color}" \
    EXOCORTEX_CONFIG_DIR="$CFG" EXOCORTEX_SUPERVISE_EXTERNAL_DAEMONS=0 ${DEMO_DEEPSEEK_KEY:+DEEPSEEK_API_KEY="$DEMO_DEEPSEEK_KEY"} "$@"
}
socket() { (cd "$WT" && clean_env bun -e 'import { socketPath } from "./shared/src/paths"; process.stdout.write(socketPath())'); }

case "$ACTION" in
  start)
    if [[ -f "$PID_FILE" ]] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then echo "running pid $(cat "$PID_FILE") socket $(socket)"; exit 0; fi
    SOCK="$(socket)"; rm -f "$SOCK"
    rm -f "$PID_FILE"
    # The inner bash writes its own PID and then execs the daemon in place.
    (cd "$WT/daemon" && clean_env bash -c 'echo $$ > "$0"; exec -a "exocortexd-test:$1-demo" bun run "$2/daemon/src/main.ts" --instance "$1"' \
      "$PID_FILE" "$NAME" "$WT" >>"$LOG" 2>&1 </dev/null) &
    for _ in $(seq 1 50); do [[ -s "$PID_FILE" ]] && break; sleep 0.1; done
    for _ in $(seq 1 150); do [[ -S "$SOCK" ]] && break; kill -0 "$(cat "$PID_FILE")" 2>/dev/null || { echo "daemon exited; see $LOG" >&2; exit 1; }; sleep 0.1; done
    [[ -S "$SOCK" ]] || { echo "no socket after 15 s; see $LOG" >&2; exit 1; }
    echo "started pid $(cat "$PID_FILE") socket $SOCK"
    ;;
  stop)
    [[ -f "$PID_FILE" ]] || { echo "not running"; exit 0; }
    PID="$(cat "$PID_FILE")"
    if kill -0 "$PID" 2>/dev/null; then
      # Our own child only: check its label before signalling.
      ps -o args= -p "$PID" | grep -qF -- "exocortexd-test:$NAME-demo run $WT/daemon/src/main.ts" || { echo "refusing: pid $PID is not $WT's demo daemon" >&2; exit 1; }
      (cd "$WT/daemon" && clean_env bun run src/control-cli.ts prepare-stop >/dev/null 2>&1) || true
      kill -TERM "$PID"
      for _ in $(seq 1 100); do kill -0 "$PID" 2>/dev/null || break; sleep 0.1; done
    fi
    rm -f "$PID_FILE"; echo "stopped"
    ;;
  *) echo "start|stop" >&2; exit 2 ;;
esac
