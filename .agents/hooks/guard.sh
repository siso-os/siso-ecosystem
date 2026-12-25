#!/bin/sh
# guard.sh <guard>: the shared runner behind every thin hook entry. It pipes the hook JSON on stdin to command-guard.ts
# and fails closed: when node is missing or too old to run TypeScript, when command-guard.ts is missing, or when the
# guard exits with anything but 0 (allow) or 2 (block), the call is blocked. No external commands are used, so a
# stripped PATH still reaches the block instead of an error that waves the call through.
# A machine with a released guard installed (`siso deliver --machine`) runs that one in every checkout, so a branch is not held to the
# rules of the day it was cut; packages/kit/machine-node.sh says when this checkout's own copy runs instead.
guard=${1:-}
here=${0%/*}
[ "$here" = "$0" ] && here=.
fail() {
  printf 'BLOCKED (%s): %s; the guard fails closed.\nFix: %s\nSee: .agents/hooks/guard.sh\n' "$guard" "$1" "$2" >&2
  exit 2
}
node_bin=${SISO_NODE:-}
# SISO_NODE may name the install itself. One that cannot run, a link that hangs, is no install: this checkout's own copy judges.
installed=${HOME:-}/.local/share/siso-bedrock/guard/node
if [ "${node_bin:-$installed}" = "$installed" ]; then if [ -x "$installed" ]; then node_bin=$installed; else node_bin=''; fi; fi
if [ -z "$node_bin" ]; then node_bin=$(command -v node 2>/dev/null) || node_bin=''; fi
if [ -z "$node_bin" ] || [ ! -x "$node_bin" ]; then
  fail "${node_bin:-node} was not found" 'install Node >= 22.18 (it runs the TypeScript guard directly), or set SISO_NODE to its path.'
fi
[ -f "$here/command-guard.ts" ] || fail "$here/command-guard.ts is missing" 'restore .agents/hooks from the kit (siso-kit sync).'
# The preload compiles Node's TypeScript stripper with Liftoff only: a guard is a short process, so this halves its CPU.
"$node_bin" '--import=data:text/javascript,import%20v8%20from%22node:v8%22;v8.setFlagsFromString(%22--liftoff-only%22)' "$here/command-guard.ts" "$guard"
code=$?
[ "$code" -eq 0 ] && exit 0
[ "$code" -eq 2 ] && exit 2
fail "the guard exited $code (Node >= 22.18 is needed for TypeScript)" 'run the hook by hand to see the error: echo "{}" | sh .agents/hooks/guard.sh '"$guard"
