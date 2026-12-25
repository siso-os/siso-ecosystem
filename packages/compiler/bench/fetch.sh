#!/usr/bin/env bash
# Fetches what the bench needs and nothing else, each at an exact commit or hash: brc and its compiler Blood, and the code the compilers are tried on.
#   packages/compiler/bench/fetch.sh <empty dir> <linux-x86_64|macos-arm64>     brc, built from its source, and React code
#   packages/compiler/bench/fetch.sh <empty dir> linux-x86_64 patched           the same, and brc built again with brc.patch on it
#   packages/compiler/bench/fetch.sh <empty dir> types                          TypeScript's own test cases, and bloody-tsc for Linux
set -euo pipefail
dir="$1" platform="$2" ours="$PWD/packages/compiler"
mkdir -p "$dir" && cd "$dir"

at() { # at <folder> <repo> <commit> [path ...]
  git init -q "$1"
  git -C "$1" remote add origin "https://github.com/$2"
  if [ $# -gt 3 ]; then git -C "$1" sparse-checkout set --no-cone "${@:4}"; fi
  git -C "$1" fetch -q --depth 1 --filter=blob:none origin "$3"
  git -C "$1" checkout -q FETCH_HEAD
}
check() { echo "$1  $2" | shasum -a 256 -c -; }

if [ "$platform" = types ]; then
  curl -fsSL --retry 3 -o bloody-tsc.tar.gz https://github.com/smolcars/bloody-tsc/releases/download/v0.2.2/bloody-tsc-v0.2.2-linux-x64.tar.gz
  check 1378c1a5fc1af9d3005ab85fa81153254fe1016952246b066400d90dcd2b8722 bloody-tsc.tar.gz
  tar xzf bloody-tsc.tar.gz --strip-components 1 bloody-tsc-v0.2.2-linux-x64/bloody-tsc
  # 6.0.3, the last release whose repo holds the cases: TypeScript 7 keeps only what they should answer.
  at typescript microsoft/TypeScript 050880ce59e30b356b686bd3144efe24f875ebc8 '/tests/cases/compiler/' '/tests/cases/conformance/'
  exit 0
fi
case "$platform" in
  linux-x86_64) blood=22bc7b4896607dfc0d69dab91db54416b94367b81646e77d12054f682866ec9a ;;
  macos-arm64) blood=f211878a859e2c230a952092a10b07979783afc18d68ab321f4ea927c3e34355 ;;
  *) echo "no Blood for $platform" >&2 && exit 2 ;;
esac
curl -fsSL --retry 3 -o blood.tar.gz "https://github.com/anomalyco/blood/releases/download/v0.0.23/blood-0.0.23-$platform.tar.gz"
check "$blood" blood.tar.gz
mkdir blood && tar xzf blood.tar.gz -C blood

at brc saadel/blood-react-compiler 5f036969e005f247dda06a4f3f0b55d2837b0a77
curl -fsSL --retry 3 -o brc.wasm "$(node -p "JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8')).brc.url" "$ours/pin.json")"
(cd brc && ../blood/blood build brc.main -o ../brc-native --release && ../blood/blood test)

# The same source with brc.patch on it. Its wasm needs LLVM's linker, which the Linux runners have.
if [ "${3:-}" = patched ]; then
  cp -R brc brc-patched && git -C brc-patched apply "$ours/brc.patch"
  linker=$(command -v wasm-ld wasm-ld-18 wasm-ld-17 wasm-ld-16 | head -1)
  (cd brc-patched && ../blood/blood build brc.main -o ../brc-native-patched --release && ../blood/blood test &&
    BLOOD_WASM_LD="$linker" ../blood/blood build brc_wasm --target wasm32-unknown-unknown --emit cdylib --opt z -o ../brc-patched.wasm)
fi
python3 brc/bench/gen_corpus.py

at react facebook/react 599f5cd016e136d27f191af4312be13d20284397 \
  '/compiler/packages/babel-plugin-react-compiler/src/__tests__/fixtures/compiler/' '/compiler/packages/snap/src/sprout/shared-runtime.ts'
at shadcn shadcn-ui/ui 7d685c2bd1f478c9227ccf762c5724d98d15bbcd '/apps/v4/registry/'
at excalidraw excalidraw/excalidraw c2afe49b0c37eef1983e65fc6a4a15d873a1fd0c '/packages/' '/excalidraw-app/'
