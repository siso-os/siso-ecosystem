#!/usr/bin/env bash
# What oxlint says, raced on one machine: build, cases, random edits, planted mistakes, a share for each processor. `ox.sh <empty folder> <seed> <edits>`
set -uo pipefail
work=${1:?} seed=${2:-1} edits=${3:-400} here=$(cd "$(dirname "$0")" && pwd) top=$(git rev-parse --show-toplevel) bad=0
mkdir -p "$work"
library=$(ls "$top"/node_modules/@oxlint/binding-*/*.node | head -1)
tool=$(node -p process.execPath),$top/node_modules/oxlint/bin/oxlint,$library
cargo build --release --locked --quiet --manifest-path "$here/Cargo.toml" --target-dir "$work/build" || exit 3
echo "$(uptime), $(getconf _NPROCESSORS_ONLN) processors"
four() { # <command...>: four at once, {} is the number; each line as it comes
  local p i pids=()
  for i in 0 1 2 3; do (set -o pipefail; node "$here/../ox.ts" "${@//\{\}/$i}" 2>&1 | while IFS= read -r l; do echo "$i  $l"; done) & pids+=($!); done
  for p in "${pids[@]}"; do wait "$p" || bad=1; done
}
node "$here/../ox.ts" refuses "$work/build/release/lint-race" "$tool" || bad=1
node "$here/../ox.ts" cases "$work/build/release/lint-race" "$tool" || bad=1
time four random "$work/build/release/lint-race" "$tool" "$seed{}" "$((edits / 4))"
for i in 0 1 2 3; do git worktree add -q --detach "$work/t$i" HEAD || exit 3; done
time four tree "$work/build/release/lint-race" "$tool" "$seed{}" "$((edits / 12))" "$work/t{}" packages/lint/oxlint.json packages,bin,test '**/fixtures/bad/**'
for i in 0 1 2 3; do git worktree remove "$work/t$i" || bad=1; done
time four plants "$work/plants{}" "$tool" '{}/4' 60
exit $bad
