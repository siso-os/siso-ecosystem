#!/bin/bash
# wasm-core.sh <core>: the same main.rt, without its promises, as one file that Node runs on every machine (the proved program is Linux x64 only).
# So the rule stands in one place, and nobody writes it again in TypeScript. KEEP=1 keeps the file; without it, the kept one must be this source's.
# The proof is not about this file: <core>-proof.test.ts holds its answers to the proved program's.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); core="$here/$1-core"; rust=1.92.0; at=$(mktemp -d); trap 'rm -rf "$at"' EXIT
command -v rustup > /dev/null || { curl --retry 4 -fsSL https://sh.rustup.rs | CARGO_HOME="$at/cargo" RUSTUP_HOME="$at/rustup" sh -s -- -y --profile minimal --default-toolchain none --no-modify-path > /dev/null 2>&1
  export CARGO_HOME="$at/cargo" RUSTUP_HOME="$at/rustup" PATH="$at/cargo/bin:$PATH"; }
rustup toolchain install "$rust" --profile minimal --target wasm32-unknown-unknown > /dev/null 2>&1
# A core without `answer` has its questions in `main` alone. The same lines then take them from the caller, not from stdin, and give the answers back.
node -e 'const fs = require("fs"), [from, to] = process.argv.slice(1); let s = fs.readFileSync(from, "utf8");
const once = (a, b) => { if (s.split(a).length !== 2) throw new Error(`main.rt does not have this once:\n${a}`); s = s.replace(a, () => b); };
const orExit = (io) => `    if std::io::${io}.is_err() {\n        std::process::exit(2);\n    }\n`;
if (!s.includes("\npub fn answer(")) {
  once(`\nfn main() {\n    let mut bytes = Vec::new();\n${orExit("stdin().read_to_end(&mut bytes)")}`, "\npub fn answer(bytes: &[u8]) -> Vec<u8> {\n");
  once(`    use std::io::Write;\n${orExit("stdout().write_all(&out)")}}\n`, "    out\n}\n");
}
fs.writeFileSync(to, s);' "$core/src/main.rt" "$at/main.rt"
sed -E '/^ *(requires|ensures)( |$)/d; /^ *#!?\[(total|unconfined|targets.*|derive\(Drop\))\]$/d; /^use std::io::Read;$/d; /^fn main\(\)/,/^}/d' "$at/main.rt" > "$at/core.rs"
cat >> "$at/core.rs" <<'R'
#[no_mangle]
pub extern "C" fn room(n: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; n].into_boxed_slice()) as *mut u8
}
/// # Safety
/// `at` is what `room(n)` gave, once.
#[no_mangle]
pub unsafe extern "C" fn ask(at: *mut u8, n: usize) -> u64 {
    let said = answer(&Box::from_raw(core::ptr::slice_from_raw_parts_mut(at, n))).into_boxed_slice();
    let long = said.len() as u64;
    ((Box::into_raw(said) as *mut u8 as u64) << 32) | long
}
R
rustc "+$rust" --edition 2021 --crate-type cdylib --crate-name core_rule --target wasm32-unknown-unknown -C opt-level=s -C lto=fat -C panic=abort -C strip=symbols \
  --remap-path-prefix "$at=." -o "$at/out.wasm" "$at/core.rs"
if [ -n "${KEEP:-}" ]; then cp "$at/out.wasm" "$core/$1.wasm"; fi
cmp "$at/out.wasm" "$core/$1.wasm" || { echo "the kept file is not this source's: KEEP=1 $0 $1"; exit 1; }
echo "$1.wasm is this source's: $(wc -c < "$core/$1.wasm") bytes"
