#!/usr/bin/env bash
# PNG screenshots of each view: the owner's st (/usr/local/bin/st) in a nested
# dwm env, running WT's TUI over `--ssh fakehost` (ssh = WT's ssh-wan-sim.ts,
# 100 ms RTT) against the daemon on CFG (daemon.sh). Keys go in as exact bytes
# through inject-relay.py's FIFO; the TUI gets a 200x50 pty and the shot is
# cropped to it.
#
#   png.sh WT CFG FOCUS OUTDIR PREFIX 'name=HEX+HEX;name=...' [ENV_NAME]
#   ST_BIN=path runs another st build (default /usr/local/bin/st).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WT="$(cd "$1" && pwd)"; CFG="$(cd "$2" && pwd)"; FOCUS="$3"; OUT="$4"; PREFIX="$5"; VIEWS="$6"; ENVNAME="${7:-ocdemo}"
COLS=200; ROWS=50; LOAD="${LOAD:-9}"; SETTLE="${SETTLE:-3.5}"
mkdir -p "$OUT"
RUN="$CFG/png-run"; rm -rf "$RUN"; mkdir -p "$RUN" "$CFG/fake-ssh-bin"
printf '#!/bin/sh\nexec bun %q "$@"\n' "$WT/scripts/dev/ssh-wan-sim.ts" > "$CFG/fake-ssh-bin/ssh"; chmod +x "$CFG/fake-ssh-bin/ssh"

# Same start state as capture.ts: Paramount focused, sidebar open, default view.
python3 -I - "$CFG" "$FOCUS" <<'EOF'
import json, sys
cfg, focus = sys.argv[1], sys.argv[2]
json.dump({"version": 2, "focusedConversationId": focus,
           "sidebar": {"open": True, "currentFolderId": None, "selectedItem": {"type": "conversation", "id": focus}, "scrollOffset": 0},
           "conversationScrollPositions": {}}, open(f"{cfg}/storage/tui-state.json", "w"))
c = json.load(open(f"{cfg}/config.json")); c["tui"] = {"hideSensitiveInfo": True}
json.dump(c, open(f"{cfg}/config.json", "w"), indent=2)
EOF

cat > "$RUN/tui.sh" <<EOF
#!/bin/sh
cd "$WT/tui" && exec env -i HOME="$HOME" USER="$USER" LANG=C.UTF-8 TERM="\$TERM" COLORTERM=truecolor \\
  PATH="$CFG/fake-ssh-bin:$PATH" EXOCORTEX_CONFIG_DIR="$CFG" WAN_ONE_WAY_MS=${WAN_ONE_WAY_MS:-50} \\
  bun run src/launch.ts --ssh fakehost 2>"$RUN/tui.stderr"
EOF
chmod +x "$RUN/tui.sh"
mkfifo "$RUN/keys"

dwm start "$ENVNAME" >/dev/null
# Only one TUI window, so the tiled st gets the whole screen.
if dwm -e "$ENVNAME" windows | awk '$4 == "ocdemo-tui"' | grep -q .; then echo "an ocdemo-tui st is already open in $ENVNAME" >&2; exit 1; fi
LAUNCH="$(dwm -e "$ENVNAME" run -- "${ST_BIN:-/usr/local/bin/st}" -t ocdemo-tui -e env RELAY_SAVE="$RUN/relay" python3 -I "$HERE/inject-relay.py" "$RUN/keys" "$COLS" "$ROWS" "$RUN/cell" -- "$RUN/tui.sh")"
ST_PID="$(sed -n 's/.*(PID \([0-9]*\))$/\1/p' <<< "$LAUNCH")"
[[ -n "$ST_PID" ]] || { echo "no st pid in: $LAUNCH" >&2; exit 1; }
cleanup() { kill "$ST_PID" 2>/dev/null || true; }
trap cleanup EXIT
sleep "$LOAD"
read -r CW CH < "$RUN/cell"
# The st window's place in the nested screen (below the nested dwm bar, inside
# dwm's 1 px border). st's row pitch here is a little over the 20 px it
# reports, so the shot keeps the window's full height and crop.py trims the
# blank rows under the TUI; the width is the TUI's 200 columns plus st's border.
read -r WX WY WH < <(dwm -e "$ENVNAME" windows | awk '$4 == "ocdemo-tui" { split($3, p, ","); split($2, s, "x"); print p[1], p[2], s[2] }')
GEOM="$((COLS * CW + 6))x$((WH - 2))+$((WX + 1))+$((WY + 1))"
dwm -e "$ENVNAME" move 1917 1058 >/dev/null 2>&1 || true

IFS=';' read -ra SPECS <<< "$VIEWS"
for spec in "${SPECS[@]}"; do
  name="${spec%%=*}"; keys="${spec#*=}"
  IFS='+' read -ra KEYS <<< "$keys"
  # `@name` runs HOOKS/name (live.sh: start a turn, wait for one to end) instead of a key.
  for key in "${KEYS[@]}"; do
    [[ -n "$key" ]] || continue
    if [[ "$key" == @* ]]; then "${HOOKS:?@hooks need HOOKS}/${key#@}"; else echo "$key" > "$RUN/keys"; sleep 0.3; fi
  done
  sleep "$SETTLE"
  dwm -e "$ENVNAME" screenshot -o "$RUN/$name.full.png" >/dev/null
  magick "$RUN/$name.full.png" -crop "$GEOM" +repage "$RUN/$name.crop.png"
  python3 -I - "$RUN/$name.crop.png" "$OUT/$PREFIX-$name.png" <<'EOF'
import sys
from PIL import Image
im = Image.open(sys.argv[1]).convert("RGB")
bg = im.getpixel((im.width - 1, im.height // 2))
last = max(y for y in range(im.height) if any(im.getpixel((x, y)) != bg for x in range(0, im.width, 2)))
im.crop((0, 0, im.width, min(im.height, last + 6))).save(sys.argv[2])
EOF
  echo "$OUT/$PREFIX-$name.png"
done
