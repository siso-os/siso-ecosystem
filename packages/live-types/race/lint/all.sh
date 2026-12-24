#!/usr/bin/env bash
# The whole race on one Linux machine: build, cases, random edits of two worktrees, planted mistakes. `all.sh <empty folder> <seed> <edits>`
set -uo pipefail
work=${1:?} seed=${2:-1} edits=${3:-200} here=$(cd "$(dirname "$0")" && pwd) top=$(git rev-parse --show-toplevel)
mkdir -p "$work"
cargo --version || exit 3
grep=$(ls "$top"/node_modules/@ast-grep/cli-linux-*-gnu/ast-grep | head -1); [ -x "$grep" ] || { chmod +x "$grep"; }
"$grep" --version || exit 3
cargo build --release --locked --quiet --manifest-path "$here/Cargo.toml" --target-dir "$work/build" || exit 3
live=$work/build/release/lint-race bad=0
echo "load $(cut -d' ' -f1-3 /proc/loadavg), $(nproc) processors"
time node "$here/../lint.ts" cases "$live" "$grep" || bad=1
git worktree add -q --detach "$work/a" HEAD && git worktree add -q --detach "$work/b" HEAD~12 || exit 3
git config user.name >/dev/null || { export GIT_AUTHOR_NAME=race GIT_AUTHOR_EMAIL=race@localhost GIT_COMMITTER_NAME=race GIT_COMMITTER_EMAIL=race@localhost; }
time node "$here/../lint.ts" random "$live" "$grep" "$work/a,$work/b" "$seed" "$edits" || bad=1
git worktree remove --force "$work/a"; git worktree remove --force "$work/b"
time node "$here/../lint.ts" plants "$work/plants" "$grep" || bad=1
exit $bad
