#!/usr/bin/env bash
# Builds the resident type checker: ts-rust at a fixed commit, our changes to it (fork.patch) and our own crate (crate/).
# build.sh <folder to build in> <rust target> [cargo profile]      prints the path of the program
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd) work=$1 target=$2 profile=${3:-goport}
commit=d1892731fa08bec8d5d3c3dbee8dd8a047e5b5ec
if [ ! -d "$work/.git" ]; then
  mkdir -p "$work"
  git -C "$work" init -q
  git -C "$work" fetch -q --depth 1 https://github.com/pingdotgg/ts-rust "$commit"
fi
git -C "$work" checkout -q --force "$commit"
git -C "$work" apply "$here/fork.patch"
mkdir -p "$work/crates/live/src"
cp "$here/crate/Cargo.toml" "$work/crates/live/"
cp "$here"/crate/src/*.rs "$work/crates/live/src/"
cd "$work"
# Cargo builds what is newer than its last build. Everything but our crate is as old as its commit when the patch was built before.
if [ -f target/patch ] && cmp -s target/patch "$here/fork.patch"; then
  git ls-files -z | xargs -0 touch -h -t 202601010000
fi
case $target in *linux*) export RUSTFLAGS="-C target-feature=+crt-static -C relocation-model=static --remap-path-prefix=$PWD=/ts-rust" ;;
  *) export RUSTFLAGS="--remap-path-prefix=$PWD=/ts-rust" ;; esac
RUSTFLAGS="$RUSTFLAGS --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"
cargo build --locked --profile "$profile" -p live --bin live --target "$target" >&2
cp "$here/fork.patch" target/patch
echo "$PWD/target/$target/$profile/live"
