# Run by check-fleet.ts over the existing fleet connection. Keep the clone,
# dependencies and host filesystem read-only. Each run gets a new tmpfs.
set -eu
cache="$HOME/.cache/fleet/exocortex"
cd "$cache"
# As in fleet's services_wait(), leave the machine to its services first.
awk '/^some / { split($2,p,"="); exit p[2] > 20 }' /sys/fs/cgroup/system.slice/cpu.pressure
awk '/^some / { split($2,p,"="); exit p[2] >= 25 }' /proc/pressure/cpu
awk '/^MemAvailable:/ { exit $2 < 2621440 }' /proc/meminfo
if [ "$1" = probe ]; then
    cat source/.git/shallow
    exit
fi
exec systemd-run --user --scope -q --collect --expand-environment=no --slice=fleet.slice \
    -pMemorySwapMax=0 -pRuntimeMaxSec=10min nice -n 19 bwrap \
    --unshare-all --die-with-parent --new-session --clearenv \
    --setenv PATH /tools:/usr/bin --setenv HOME /tmp/home --setenv LANG C.UTF-8 \
    --setenv EXOCORTEX_CHECK_SCOPE off --setenv EXOCORTEX_CHECK_REMOTE Kitsune \
    --ro-bind "$cache/heic/usr/lib" /heic --setenv LD_LIBRARY_PATH /heic \
    --proc /proc --dev /dev --tmpfs /tmp --dir /tmp/home --ro-bind /usr /usr \
    --symlink usr/lib /lib --symlink usr/lib /lib64 --symlink usr/bin /bin \
    --ro-bind /etc/ld.so.cache /etc/ld.so.cache --ro-bind /etc/ImageMagick-7 /etc/ImageMagick-7 \
    --ro-bind /etc/fonts /etc/fonts --ro-bind /etc/localtime /etc/localtime \
    --ro-bind "$cache/bin" /tools --ro-bind "$cache/source/.git" /seed \
    --tmpfs /exocortex-check --ro-bind "$cache/source/node_modules/.bun" /exocortex-check/node_modules/.bun \
    --ro-bind "$cache/source/node_modules/.bin" /exocortex-check/node_modules/.bin \
    --ro-bind "$cache/source/node_modules/@typescript" /exocortex-check/node_modules/@typescript \
    --ro-bind "$cache/source/shared/node_modules" /exocortex-check/shared/node_modules \
    --ro-bind "$cache/source/daemon/node_modules" /exocortex-check/daemon/node_modules \
    --ro-bind "$cache/source/tui/node_modules" /exocortex-check/tui/node_modules \
    --chdir /exocortex-check sh -ec '
    test "$(bun -e "console.log(Bun.revision)")" = "$1"
    git config --global user.name Test
    git config --global user.email test@localhost
    git init -qb main
    echo /seed/objects > .git/objects/info/alternates
    cp /seed/shallow .git/shallow
    git checkout -q --detach "$(cat /seed/shallow)"
    git update-ref refs/remotes/origin/main HEAD
    cat > /tmp/check.diff
    test "$(wc -c < /tmp/check.diff)" -eq "$2"
    if [ "$3" -gt 0 ]; then head -c "$3" /tmp/check.diff | git apply --whitespace=nowarn --index -; fi
    test "$(git write-tree)" = "$4"
    if [ "$2" -gt "$3" ]; then tail -c "+$(( $3 + 1 ))" /tmp/check.diff | git apply --whitespace=nowarn --index -; fi
    shift 4
    # Reserve 42 for a real check failure. SSH and setup failures retry locally.
    bun scripts/dev/check.ts --local "$@" || exit 42
' check "$@"
