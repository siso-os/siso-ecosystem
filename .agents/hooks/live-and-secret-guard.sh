#!/bin/sh
# live-and-secret-guard.sh: PreToolUse:Bash|Read|Grep. Blocks commands that reach a LIVE host (gates.config.json liveHosts + $SISO_LIVE_HOSTS, none built in) and reads or prints of secrets: env dumps, key and env files, token printers, secret-named variables.
# The logic lives in command-guard.ts (one normaliser for every guard); guard.sh fails closed.
d=${0%/*}
[ "$d" = "$0" ] && d=.
[ -f "$d/guard.sh" ] || { printf 'BLOCKED (live-and-secret-guard): %s/guard.sh is missing; the guard fails closed.\nFix: restore .agents/hooks from the kit (siso-kit sync).\nSee: .agents/hooks/guard.sh\n' "$d" >&2; exit 2; }
set -- live-and-secret-guard
# shellcheck source=guard.sh
. "$d/guard.sh"
