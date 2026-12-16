#!/bin/sh
# worktree-guard.sh: PreToolUse:Bash. Blocks shared-checkout damage: git reset --hard, force-push or delete of a trunk, git stash, git add -A/./--all, git commit -a, git clean -f, checkout/restore of everything, rm -rf of / ~ . .. or the repo, kill by name.
# The logic lives in command-guard.ts (one normaliser for every guard); guard.sh fails closed.
d=${0%/*}
[ "$d" = "$0" ] && d=.
[ -f "$d/guard.sh" ] || { printf 'BLOCKED (worktree-guard): %s/guard.sh is missing; the guard fails closed.\nFix: restore .agents/hooks from the kit (siso-kit sync).\nSee: .agents/hooks/guard.sh\n' "$d" >&2; exit 2; }
set -- worktree-guard
# shellcheck source=guard.sh
. "$d/guard.sh"
