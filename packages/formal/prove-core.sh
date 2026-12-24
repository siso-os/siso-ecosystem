#!/bin/bash
# prove-core.sh <core> <crate>: proves packages/formal/<core>-core (Linux x64; it fetches the pinned Rattle when there is none on the PATH),
# compares the program that Bedrock keeps with the one this source gives, has the TypeScript answer as it does (<core>-proof.test.ts), and
# plants every mistake of the core's mistakes.txt, one at a time: the prover must refuse each.
# A promise that nobody would miss says nothing. So a mistake must break each by name, or else the proof must fail once that promise is
# weakened to "always true".
# To add a core: its folder, its test, and one row in .github/workflows/proved-cores.yml.
# Another repository runs this same script on its own core: CORES is the folder that holds <core>-core, TEST the command that must be green
# with the program that PROGRAM names, and red when that program answers wrong.
#   mistakes.txt   one a line: name~text that is in src/main.rt once~what it becomes (\n is a new line)
# A proof that no longer fits is no mistake found. So when the prover names no broken promise, the program is built unproved, and the test,
# given that program as PROGRAM, must be red.
set -uo pipefail
# It takes a few GB in TMPDIR while it runs, and leaves nothing there.
home=$(cd "${CORES:-$(dirname "$0")}" && pwd); core="$home/$1-core" crate=$2; export TEST=${TEST:-node --test $home/$1-proof.test.ts}; at=$(mktemp -d); trap 'rm -rf "$at"' EXIT; cd "$at" || exit 2
if ! command -v cargo-rattle >/dev/null; then
  curl --retry 4 --retry-all-errors -fsSLo r.tar.xz https://github.com/rattle-foundation/rattle/releases/download/v0.1.0-preview.2/rattle-x86_64-linux.tar.xz
  echo "66f6d9ab1eab50afab4fb327db193996cc01487e0e582042742ddf9201189d79  r.tar.xz" | sha256sum -c - && tar -xf r.tar.xz && rm r.tar.xz || exit 2
  export PATH="$at/rattle-x86_64-linux:$PATH"
fi
cargo-rattle new "$crate" && cp -r "$core"/{src,specs,proofs} "$crate/" && cd "$crate" && cargo-rattle prove || exit 1
if [ -n "${KEEP:-}" ]; then install -m 755 "target/prove/bin/$crate" "$core/$1-linux-x64"; fi
cmp "target/prove/bin/$crate" "$core/$1-linux-x64" || { echo "the kept program is not this source's: KEEP=1 $0 $1 $crate"; exit 1; }
PROGRAM="$core/$1-linux-x64" $TEST || exit 1
program() { find "$1/target" -type f -perm -u+x -name "$crate" ! -path "$1/target/prove/*" | head -1; }   # the one built without a proof
green() { PROGRAM=$1 timeout 60 $TEST > /dev/null 2>&1; }
cargo-rattle build > "$at/log" 2>&1 && green "$(program .)" || { echo "built without its proof, the program does not pass the test"; exit 1; }
one() {
  local m="$at/mistake-$1" g q; mkdir "$m"; tar -cf - --exclude=./target . | tar -xf - -C "$m"; trap 'rm -rf "$m"' RETURN
  F=$2 T=$3 node -e 'const f=process.argv[1],s=require("fs").readFileSync(f,"utf8"),{F,T}=process.env,a=F.replaceAll("\\n","\n");if(s.split(a).length!==2)process.exit(1);require("fs").writeFileSync(f,s.replace(a,()=>T.replaceAll("\\n","\n")))' "$m/src/main.rt" || { echo "NOT PLANTED $1"; return; }
  (cd "$m" && timeout 240 cargo-rattle prove > log 2>&1); case $? in 0|124) echo "NOT REFUSED $1: proved, or no answer in 240 s"; return ;; esac
  g=$(grep -oE 'goal returns[a-z0-9-]*-clause-[a-z0-9_]+' "$m/log" | sed 's/.*-clause-//' | sort -u | tr '\n' ' ')
  if [ -n "$g" ]; then echo "refused $1: $g"; return; fi
  (cd "$m" && cargo-rattle build > log 2>&1); q=$(program "$m")
  if [ -z "$q" ]; then echo "NOT REFUSED $1: no promise named, and it does not build"
  elif ! green "$q"; then echo "refused $1: no promise by name, but it answers wrong"
  else echo "NOT REFUSED $1: no promise named, no answer wrong"; fi
}
# The promise on line $1 of src/main.rt, weakened: does the proof still hold?
weak() {
  local m="$at/weak-$1"; mkdir "$m"; tar -cf - --exclude=./target . | tar -xf - -C "$m"; trap 'rm -rf "$m"' RETURN
  sed -i "$1s/{.*}/{ ⊤ }/" "$m/src/main.rt"; (cd "$m" && timeout 240 cargo-rattle prove > log 2>&1)
  case $? in 0|124) echo "SAYS NOTHING:$(sed -n "$1p" src/main.rt | cut -c1-120)" ;; esac
}
export at core crate; export -f one weak program green
while IFS='~' read -r n f t; do [ -n "$n" ] && printf '%s\0%s\0%s\0' "$n" "$f" "$t"; done < "$core/mistakes.txt" \
  | xargs -0 -n 3 -P "${JOBS:-4}" bash -c 'one "$@"' _ | tee "$at/said"
all=$(grep -c '~' "$core/mistakes.txt"); refused=$(grep -c '^refused' "$at/said"); wrong=$(grep -c 'answers wrong$' "$at/said")
echo "$all mistakes planted: $((refused - wrong)) break a promise by name, $wrong break the proof and answer wrong, $((all - refused)) not refused"
# Every promise that no mistake broke by name.
grep '^refused' "$at/said" | grep -v 'answers wrong$' | sed 's/.*: //' | tr ' ' '\n' | sort -u > "$at/broken"
awk 'FILENAME == ARGV[1] { hit[$1]; next } /^ *ensures/ { n = $2 == "exact" ? $3 : $2; if (!(n in hit)) print FNR }' "$at/broken" src/main.rt \
  | xargs -r -n 1 -P "${JOBS:-4}" bash -c 'weak "$1"' _ | tee "$at/empty"
[ "$refused" = "$all" ] && [ ! -s "$at/empty" ]
