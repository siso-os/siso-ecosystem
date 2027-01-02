#!/usr/bin/env bash
# What oxlint says, raced on one machine: build, cases, random edits, planted mistakes, a share for each processor.
# `ox.sh <empty folder> <seed> <edits> [all|0/4|1/4|2/4|3/4]`: a quarter is one of the four workers of each race, with its own seed and all of the
# processors, and four of sixteen shares of the plants. The four quarters together make the same edits and plant the same mistakes as `all`.
set -uo pipefail
work=${1:?} seed=${2:-1} edits=${3:-400} part=${4:-all} here=$(cd "$(dirname "$0")" && pwd) top=$(git rev-parse --show-toplevel) bad=0
mkdir -p "$work"
library=$(ls "$top"/node_modules/@oxlint/binding-*/*.node | head -1)
tool=$(node -p process.execPath),$top/node_modules/oxlint/bin/oxlint,$library
case "$part" in
  all) workers=(0 1 2 3) first=0 of=4 ;;
  [0-3]/4) workers=("${part%/4}") first=$((${part%/4} * 4)) of=16 ;;
  *) echo "ox.sh: unknown part '$part' (expected all, 0/4, 1/4, 2/4 or 3/4)" >&2; exit 64 ;;
esac
echo "$(uptime), $(getconf _NPROCESSORS_ONLN) processors (part=$part)"
each() { # <numbers> -- <command...>: one process for each number, all at once, {} is the number; each line as it comes
  local p i pids=() numbers=()
  while [ "$1" != -- ]; do numbers+=("$1"); shift; done; shift
  for i in "${numbers[@]}"; do (set -o pipefail; node "$here/../ox.ts" "${@//\{\}/$i}" 2>&1 | while IFS= read -r l; do echo "$i  $l"; done) & pids+=($!); done
  for p in "${pids[@]}"; do wait "$p" || bad=1; done
}
cargo build --release --locked --quiet --manifest-path "$here/Cargo.toml" --target-dir "$work/build" || exit 3
live=$work/build/release/lint-race
if [ "$first" = 0 ]; then
  node "$here/../ox.ts" refuses "$live" "$tool" || bad=1
  node "$here/../ox.ts" cases "$live" "$tool" || bad=1
fi
time each "${workers[@]}" -- random "$live" "$tool" "$seed{}" "$((edits / 4))"
for i in "${workers[@]}"; do git worktree add -q --detach "$work/t$i" HEAD || exit 3; done
time each "${workers[@]}" -- tree "$live" "$tool" "$seed{}" "$((edits / 12))" "$work/t{}" packages/lint/oxlint.json packages,bin,test '**/fixtures/bad/**'
for i in "${workers[@]}"; do git worktree remove "$work/t$i" || bad=1; done
time each "$first" "$((first + 1))" "$((first + 2))" "$((first + 3))" -- plants "$work/plants{}" "$tool" "{}/$of" 60
exit $bad
