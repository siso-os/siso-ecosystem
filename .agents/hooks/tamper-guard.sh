#!/bin/sh
# tamper-guard.sh: PreToolUse:Bash|Write|Edit|MultiEdit|NotebookEdit. Blocks edits to the enforcement (.agents/hooks, .claude/settings*.json, rules.json, mutants.json, bin/siso-check.ts, .github/workflows, gates.config.json, layers.json, kit.lock) and hook skipping, unless the human launched the session with SISO_ENFORCEMENT_EDIT=1.
# The logic lives in command-guard.ts (one normaliser for every guard); guard.sh fails closed.
d=${0%/*}
[ "$d" = "$0" ] && d=.
[ -f "$d/guard.sh" ] || { printf 'BLOCKED (tamper-guard): %s/guard.sh is missing; the guard fails closed.\nFix: restore .agents/hooks from the kit (siso-kit sync).\nSee: .agents/hooks/guard.sh\n' "$d" >&2; exit 2; }
set -- tamper-guard
# shellcheck source=guard.sh
. "$d/guard.sh"
