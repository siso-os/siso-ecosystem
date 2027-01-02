#!/bin/sh
# guard.sh <guard>: the shared runner behind every thin hook entry. It pipes the hook JSON on stdin to command-guard.ts
# and fails closed: when node is missing or too old to run TypeScript, when command-guard.ts is missing, or when the
# guard exits with anything but 0 (allow) or 2 (block), the call is blocked. No external commands are used, so a
# stripped PATH still reaches the block instead of an error that waves the call through.
# siso-command-guard, when it is here, answers first: it lets a plainly harmless call through without starting node, and hands
# every other one to command-guard.ts. It knows the rules it was built from and doubts every call under any others.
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
judge() {
  "$node_bin" '--import=data:text/javascript,import%20v8%20from%22node:v8%22;v8.setFlagsFromString(%22--liftoff-only%22)' "$here/command-guard.ts" "$guard"
}
# The named binary, or else the one `siso hydrate-native` keeps, or else this checkout's own build.
native=${SISO_COMMAND_GUARD_BIN:-}
if [ -z "$native" ] && [ "${SISO_NATIVE_OFF:-}" != 1 ]; then
  for f in "${SISO_ECOSYSTEM_NATIVE_DIR:-/nonexistent}"/siso-command-guard-* \
    "${SISO_NATIVE_BIN_DIR:-${HOME:-}/.cache/siso-ecosystem/bin}"/siso-command-guard-* \
    "$here/../../crates/siso-command-guard/target/release/siso-command-guard"; do
    if [ -f "$f" ] && [ -x "$f" ]; then native=$f; break; fi
  done
fi
case $guard in bash-guard | live-and-secret-guard | generated-file-guard) ;; *) native='' ;; esac
if [ -n "$native" ]; then
  # The rules that would judge: this checkout's, and those of the installed guard when that one runs.
  rules=$here
  [ "$node_bin" = "$installed" ] && rules=${installed%/*}
  said=$("$native" "$guard" "$here" "$rules")
  code=$?
  [ "$code" -eq 0 ] && [ "$said" = allow ] && exit 0
  [ "$code" -eq 2 ] && exit 2
  case $code in
    3) printf '%s' "$said" | judge ;; # a doubt: the call itself comes back
    126 | 127) judge ;; # it is not there or not for this machine, so nothing has read the call yet
    *) fail "$native exited $code" 'delete it, or set SISO_NATIVE_OFF=1 to leave it out.' ;;
  esac
else
  judge
fi
code=$?
[ "$code" -eq 0 ] && exit 0
[ "$code" -eq 2 ] && exit 2
fail "the guard exited $code (Node >= 22.18 is needed for TypeScript)" 'run the hook by hand to see the error: echo "{}" | sh .agents/hooks/guard.sh '"$guard"
