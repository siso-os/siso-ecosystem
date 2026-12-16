#!/bin/sh
d=${0%/*}
[ "$d" = "$0" ] && d=.
[ -f "$d/guard.sh" ] || {
  printf 'BLOCKED (bash-guard): %s/guard.sh is missing; the guard fails closed.\nFix: restore .agents/hooks from the kit (siso-kit sync).\n' "$d" >&2
  printf 'See: .agents/hooks/guard.sh\n' >&2
  exit 2
}
set -- bash-guard
# shellcheck source=guard.sh
. "$d/guard.sh"
