#!/usr/bin/env bash
# A long worktree list must not turn an early match into a failed pipeline.
set -euo pipefail

root="$(mktemp -d)"
trap 'rm -rf "$root"' EXIT
export HOME="$root/home"
mkdir -p "$HOME" "$root/repo/scripts/dev"
cp "$(dirname "$0")"/{clean-worktree,worktree-common.sh} "$root/repo/scripts/dev/"
cd "$root/repo"
git init -q
git -c user.name=Test -c user.email=test@example.invalid commit -q --allow-empty -m initial
git worktree add -q -b early .worktrees/early

# Emit real entries first, then enough more to fill the pipe even if the
# reader exits after seeing "early". All mutations still go to the temp repo.
git() {
  command git "$@" || return $?
  if [[ "${3-} ${4-} ${5-}" == "worktree list --porcelain" ]]; then
    printf 'worktree /synthetic/other-%s\n\n' {1..8192}
  fi
}
export -f git
scripts/dev/clean-worktree early
test ! -d .worktrees/early
! command git show-ref --verify --quiet refs/heads/early
