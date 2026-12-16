#!/bin/sh
# block-sleep.sh: PreToolUse:Bash. Blocks foreground waits: sleep in any spelling (/bin/sleep, command sleep, timeout N sleep, S=sleep; $S, quoted splits), read -t, tail -f, watch, and sleeps inside node/python/perl one-liners.
# The logic lives in command-guard.ts (one normaliser for every guard); guard.sh fails closed.
d=${0%/*}
[ "$d" = "$0" ] && d=.
[ -f "$d/guard.sh" ] || { printf 'BLOCKED (block-sleep): %s/guard.sh is missing; the guard fails closed.\nFix: restore .agents/hooks from the kit (siso-kit sync).\nSee: .agents/hooks/guard.sh\n' "$d" >&2; exit 2; }
set -- block-sleep
# shellcheck source=guard.sh
. "$d/guard.sh"
