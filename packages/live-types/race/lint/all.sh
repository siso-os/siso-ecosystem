#!/usr/bin/env bash
# The whole race on one machine, Linux or macOS: build, cases, random edits of two worktrees, planted mistakes. `all.sh <empty folder> <seed> <edits>`
set -uo pipefail
work=${1:?} seed=${2:-1} edits=${3:-200} here=$(cd "$(dirname "$0")" && pwd) top=$(git rev-parse --show-toplevel)
mkdir -p "$work"
cargo --version || exit 3
grep=$(ls "$top"/node_modules/@ast-grep/cli-*/ast-grep | head -1); [ -x "$grep" ] || { chmod +x "$grep"; }
"$grep" --version || exit 3
cargo build --release --locked --quiet --manifest-path "$here/Cargo.toml" --target-dir "$work/build" || exit 3
live=$work/build/release/lint-race bad=0
echo "$(uptime), $(getconf _NPROCESSORS_ONLN) processors"
export GIT_AUTHOR_NAME=race GIT_AUTHOR_EMAIL=race@localhost GIT_COMMITTER_NAME=race GIT_COMMITTER_EMAIL=race@localhost
for i in 0 1 2 3 4; do git worktree add -q --detach "$work/a$i" HEAD && git worktree add -q --detach "$work/b$i" HEAD~12 || exit 3; done
race() { node "$here/../lint.ts" "$@"; }
# Seconds first, with nothing beside them. Then the rest, a share for each processor.
time race random "$live" "$grep" "$work/a4,$work/b4" "$seed" 20 || bad=1
time race cases "$live" "$grep" || bad=1
shares() { # <command...>: four at once, {} is the number; each line as it comes
  local p i pids=()
  for i in 0 1 2 3; do (set -o pipefail; "${@//\{\}/$i}" 2>&1 | while IFS= read -r l; do echo "$i  $l"; done) & pids+=($!); done
  for p in "${pids[@]}"; do wait "$p" || bad=1; done
}
time shares race plants "$work/plants{}" "$grep" '{}/4'
time shares race random "$live" "$grep" "$work/a{},$work/b{}" "$seed{}" "$((edits / 4))"
for i in 0 1 2 3 4; do git worktree remove --force "$work/a$i"; git worktree remove --force "$work/b$i"; done
exit $bad
