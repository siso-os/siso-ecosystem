#!/bin/sh
# generated-file-guard.sh: PreToolUse:Bash|Write|Edit|MultiEdit|NotebookEdit. Blocks writes into docs/generated (built on demand by npm run docs) and docs/receipts (written only by npm run prove); deleting stays allowed.
# The logic lives in command-guard.ts (one normaliser for every guard); guard.sh fails closed.
d=${0%/*}
[ "$d" = "$0" ] && d=.
[ -f "$d/guard.sh" ] || { printf 'BLOCKED (generated-file-guard): %s/guard.sh is missing; the guard fails closed.\nFix: restore .agents/hooks from the kit (siso-kit sync).\nSee: .agents/hooks/guard.sh\n' "$d" >&2; exit 2; }
set -- generated-file-guard
# shellcheck source=guard.sh
. "$d/guard.sh"
