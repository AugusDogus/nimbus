#!/bin/sh
set -eu
# The default hooks directory is shared by worktrees. Leave other branches alone.
if git config --get core.hooksPath >/dev/null; then
  echo "Git already uses a custom hooks directory. Call .githooks/pre-commit from your existing pre-commit hook." >&2
  exit 1
fi
hooks=$(git rev-parse --git-path hooks)
mkdir -p "$hooks"
hook=$hooks/pre-commit
shim='#!/bin/sh
[ ! -x .githooks/pre-commit ] || exec .githooks/pre-commit'
if [ -e "$hook" ] || [ -L "$hook" ]; then
  if [ -x "$hook" ] && [ "$(cat "$hook")" = "$shim" ]; then exit 0; fi
  echo "Kept existing $hook. Call .githooks/pre-commit from it to enable Nimbus checks." >&2
  exit 1
fi
(set -C; printf '%s\n' "$shim" > "$hook")
chmod +x "$hook"
echo "Enabled Nimbus pre-commit checks."
