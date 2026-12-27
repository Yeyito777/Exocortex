#!/usr/bin/env bash
# Make Exocortex and Bun available to interactive shells and to commands run by
# SSH, including the `exocortexd proxy` command used by `/ssh` in the TUI.
# In zsh, also let agents' commands treat a pattern that matches nothing as bash
# does: agents write bash, and zsh's error silently drops the rest of a command.
set -euo pipefail

: "${HOME:?HOME must be set}"

BIN_DIR="${BIN_DIR:-$HOME/.local/bin}"
BUN_BIN="${BUN_BIN:-$(command -v bun)}"
LOGIN_SHELL="${EXOCORTEX_LOGIN_SHELL:-${SHELL:-}}"
MARKER="# exocortex: managed non-interactive PATH"

if [[ -z "$LOGIN_SHELL" ]] && command -v getent >/dev/null 2>&1; then
  LOGIN_SHELL="$(getent passwd "$(id -un)" | cut -d: -f7)"
fi

case "${LOGIN_SHELL##*/}" in
  zsh)
    PROFILE="${ZDOTDIR:-$HOME}/.zshenv"
    ;;
  bash)
    # Bash reads .bashrc when sshd starts a non-interactive remote command.
    # The managed line is kept at the top, before common interactive-only
    # early returns.
    PROFILE="$HOME/.bashrc"
    ;;
  *)
    printf '  ⚠ Could not configure PATH for unsupported login shell: %s\n' \
      "${LOGIN_SHELL:-unknown}"
    printf "    Add %s and %s to that shell's non-interactive PATH.\n" \
      "$BIN_DIR" "$(dirname "$BUN_BIN")"
    exit 0
    ;;
esac

# Render paths inside a double-quoted shell assignment. Paths below HOME use a
# literal $HOME so the profile remains valid if the home directory is mounted
# at a different location later.
shell_path_literal() {
  local path="$1"
  if [[ "$path" == "$HOME/"* ]]; then
    path="\$HOME/${path#"$HOME/"}"
  fi
  path="${path//\\/\\\\}"
  path="${path//\"/\\\"}"
  path="${path//\`/\\\`}"
  # Preserve the intentional $HOME above while protecting any other dollar
  # signs in an unusual installation path.
  path="${path//\$/\\\$}"
  path="${path/#\\\$HOME/\$HOME}"
  printf '%s' "$path"
}

EXOCORTEX_PATH="$(shell_path_literal "$BIN_DIR")"
BUN_PATH="$(shell_path_literal "$(dirname "$BUN_BIN")")"
MANAGED_LINE="export PATH=\"$EXOCORTEX_PATH:$BUN_PATH:\$PATH\" $MARKER"

mkdir -p "$(dirname "$PROFILE")"
touch "$PROFILE"

temporary="$(mktemp "${PROFILE}.tmp.XXXXXX")"
trap 'rm -f "$temporary"' EXIT

# Replaces the line that carries the marker, or adds the line at the top.
put_managed_line() {
  local marker="$1" line="$2"
  if grep -Fq "$marker" "$PROFILE"; then
    MANAGED="$line" awk -v marker="$marker" '
      index($0, marker) {
        if (!replaced) print ENVIRON["MANAGED"]
        replaced = 1
        next
      }
      { print }
    ' "$PROFILE" > "$temporary"
  else
    {
      printf '%s\n' "$line"
      cat "$PROFILE"
    } > "$temporary"
  fi
  # Writing through the original file preserves its ownership and permissions.
  cat "$temporary" > "$PROFILE"
}

if [[ "${LOGIN_SHELL##*/}" == zsh ]]; then
  GLOB_MARKER="# exocortex: agents' unmatched patterns, as in bash"
  put_managed_line "$GLOB_MARKER" \
    "[[ -z \"\$EXOCORTEX_PARENT_CONV_ID\" || -o interactive ]] || setopt no_nomatch $GLOB_MARKER"
fi
put_managed_line "$MARKER" "$MANAGED_LINE"
printf '  ✓ Configured interactive and SSH command PATH in %s\n' "$PROFILE"
