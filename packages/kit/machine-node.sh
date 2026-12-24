#!/bin/sh
# machine-node.sh: stands in for `node` in a checkout's .agents/hooks/guard.sh, so one installed guard serves every checkout on this
# machine, old branches too. `siso deliver --machine` installs it as ~/.local/share/siso-bedrock/guard/node beside a released guard.
# guard.sh finds it there; one from before 3.20 runs it when $SISO_NODE names it. A tool guard of the project the session runs in
# gets the installed copy, unless the checkout's own is from a newer release. Anything else (stop-verify, which runs the
# checkout's own scripts, or a test's copy) runs as asked. No node, or a crash, exits with neither 0 nor 2, and guard.sh blocks.
here=${0%/*}
unset SISO_NODE
node_bin=$(command -v node 2>/dev/null) || exit 127
file='' guard=''
for a; do file=$guard; guard=$a; done
own=${CLAUDE_PROJECT_DIR:-}
[ -n "$own" ] && [ "$file" = "$own/.agents/hooks/command-guard.ts" ] && [ "$guard" != stop-verify ] \
  && [ -f "$here/command-guard.ts" ] && [ -f "$here/shell-normalize.ts" ] && [ -f "$here/VERSION" ] || exec "$node_bin" "$@"

# newer A B: whether release A is later than release B. A version this cannot read is not newer.
newer() {
  IFS=.
  set -f
  # shellcheck disable=SC2086
  set -- $1 $2
  unset IFS
  [ $# -eq 6 ] || return 1
  for n; do case $n in '' | *[!0-9]*) return 1 ;; esac; done
  [ "$1" -eq "$4" ] || { [ "$1" -gt "$4" ]; return; }
  [ "$2" -eq "$5" ] || { [ "$2" -gt "$5" ]; return; }
  [ "$3" -gt "$6" ]
}
lock=$own/kit.lock key=kitVersion
[ -f "$lock" ] || { lock=$own/package.json key=version; }
theirs=''
if [ -f "$lock" ]; then
  while IFS='"' read -r _ k _ v _; do [ "$k" = "$key" ] && { theirs=$v; break; }; done <"$lock"
fi
IFS= read -r ours <"$here/VERSION"
newer "$theirs" "$ours" && exec "$node_bin" "$@"

# Branches from before 2.21.0 still wire a guard against long waits. That rule is gone.
[ "$guard" = block-sleep ] && exit 0
for a; do
  shift
  [ "$a" = "$file" ] && a=$here/command-guard.ts
  set -- "$@" "$a"
done
exec "$node_bin" "$@"
