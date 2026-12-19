#!/bin/sh
# stop-verify.sh: Stop. When the work tree has changes, npm run check:fast must pass before the agent finishes (SISO_STOP_VERIFY_SCRIPT overrides the script). Skipped for a standing-owner seat (SISO_SEAT_KIND=standing-owner); workers keep it.
# The logic lives in command-guard.ts (one normaliser for every guard); guard.sh fails closed.
d=${0%/*}
[ "$d" = "$0" ] && d=.
[ -f "$d/guard.sh" ] || { printf 'BLOCKED (stop-verify): %s/guard.sh is missing; the guard fails closed.\nFix: restore .agents/hooks from the kit (siso-kit sync).\nSee: .agents/hooks/guard.sh\n' "$d" >&2; exit 2; }
set -- stop-verify
# shellcheck source=guard.sh
. "$d/guard.sh"
