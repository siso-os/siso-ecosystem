#!/bin/bash
# prove-core.sh <core> <crate>: proves packages/formal/<core>-core (Linux x64; it fetches the pinned Rattle when there is none on the PATH),
# compares the program that Bedrock keeps with the one this source gives, has the TypeScript answer as it does (<core>-proof.test.ts), and
# plants every mistake of the core's mistakes.txt, one at a time: the prover must refuse each.
# A promise that no mistake breaks may say nothing at all, also when another proof leans on it. So each `ensures` of each function must be
# broken by name by at least one mistake.
# To add a core: its folder, its test, and one row in .github/workflows/proved-cores.yml.
# Another repository runs this same script on its own core: CORES is the folder that holds <core>-core, TEST the command that must be green
# with the program that PROGRAM names, and red when that program answers wrong.
#   mistakes.txt   one a line: name~text that is in src/main.rt once~what it becomes (\n is a new line)
# A proof that no longer fits is no mistake found. So when the prover names no broken promise, the program is built unproved, and the test,
# given that program as PROGRAM, must be red.
# How long it takes:
#   PLANT=0    the proof, the kept program and the test, without the mistakes: seconds, for each change. It says so, for it proves less.
#   JOBS       how many mistakes at a time; one a processor.
#   KEPT       a folder that outlives this run. Rattle stays there, and so does the answer to a mistake for which the prover named a promise:
#              only the source, the prover and this script make that answer, and all three are in its name. Any other mistake is planted again.
set -uo pipefail
# It takes a few GB in TMPDIR while it runs, and leaves nothing there.
here=$(cd "$(dirname "$0")" && pwd)
home=$(cd "${CORES:-$(dirname "$0")}" && pwd); core="$home/$1-core" crate=$2; [ -d "$core" ] || core="$home/core"; export TEST=${TEST:-node --test $home/$1-proof.test.ts}; at=$(mktemp -d); trap 'rm -rf "$at"' EXIT; cd "$at" || exit 2
check_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum -c -
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 -c -
  else echo "neither sha256sum nor shasum found" >&2; return 2; fi
}
# https://github.com/Krshs90/rattle-guard reads the contracts for ways to promise less than it seems, before any proof starts. Its no counts,
# also when it could not run. The one on the PATH is asked; where there is none, the pinned one is fetched, and no proof goes on without it.
if ! command -v rattle-guard >/dev/null; then
  case "$(uname -sm)" in
    'Linux x86_64') on=x86_64-unknown-linux-gnu guard=b95418650858e2910697eb58511e67021625400e411c3874b69bce572092299d ;;
    'Darwin arm64') on=aarch64-apple-darwin guard=1dcf57202c7157492227085e5539be92e085b5f3910c7ab64603b1fc099456f1 ;;
    'Darwin x86_64') on=x86_64-apple-darwin guard=c112a6db8bc68eafe6821def8059b1c1f779a74584931c4e0df46cde9850679e ;;
    *) echo "there is no pinned rattle-guard for $(uname -sm)"; exit 2 ;;
  esac
  tools="${KEPT:-$at}/rattle-guard-$guard"
  if [ ! -x "$tools/rattle-guard" ]; then
    curl --retry 4 --retry-all-errors -fsSLo g.tar.gz "https://github.com/Krshs90/rattle-guard/releases/download/v0.13.0/rattle-guard-v0.13.0-$on.tar.gz" || exit 2
    # It is there whole or not at all, also when two runs begin together.
    echo "$guard  g.tar.gz" | check_sha256 && mkdir -p "$tools" && tar -xzOf g.tar.gz ./rattle-guard > "$tools/$$" &&
      chmod 755 "$tools/$$" && mv -f "$tools/$$" "$tools/rattle-guard" || exit 2
  fi
  export PATH="$tools:$PATH"
fi
rattle-guard scan "$core" --fail-on high || { echo "rattle-guard refuses the contracts of $1"; exit 1; }
# Guard tries wrong implementations against sampled inputs. These existing, deliberately partial
# contracts admit alternatives. Keep the exact reports visible and reject every new or changed one.
rattle-guard cheat "$core" --strict --format json > "$at/cheats"; status=$?
if [ "$status" != 0 ]; then
  cat "$at/cheats"
  [ "$status" = 1 ] || exit 1
  case "$core" in
    "$here/backoff-core") known=8a80266307e88cbeee86795f6b5659a8a1e6aec7891077bcdd5f933e8d56012e ;;
    "$here/external-write-core") known=c6379d02cf09c0deb7ae2ceab8eb5b9ea4640be0d89ffa75efe2ef4b169f59bd ;;
    "$here/scar-ratchet-core") known=fca204ead682f3953536f12e53e0d2b2dafafd79e2d6ccd050ebdf23037090de ;;
    "$here/shard-core") known=9e11bad59bd0e0a313e1fc6a4b74fc969cea6468ca2c1a55f1942fcc027e4e18 ;;
    # Two promises that rest on each other alone, on purpose: the check further on must refuse them by name.
    "$here/fixtures/pair-core") known=8c74149223a58d24187714d4c72981c02a3db4e39b25606d9d0b2daa6467296a ;;
    *) exit 1 ;;
  esac
  echo "$known  $at/cheats" | check_sha256 || exit 1
fi
version=v0.1.0-preview.3 rattle=4da9a5f0d677e3e6c56fc35fc55dec74e419c25be3ac5f7b04e38fb0ba0eff5c tools="$at/rattle-x86_64-linux"
if ! command -v cargo-rattle >/dev/null; then
  # Preview.3 emits different machine code. Reproduce only these existing preview.2 artifacts
  # with their original compiler. KEEP=1 migrates a core and its table manifest together.
  if [ -z "${KEEP:-}" ] && [ -f "$core/$1-linux-x64" ]; then
    digest=$(sha256sum < "$core/$1-linux-x64" | cut -c1-64) || exit 2
    if grep -qxF "$digest" <<'PREVIEW2'
36f2814c09fdb1a8c92fc58d792b06a7aa584a2dba4c6d3fd4c889596f63ee86
dd2381875a0b58c8a24b0630cde82c4b4a7b3ec42c0a00bca007660b90c76613
59a3e10c1549bf1ef1c5167875049809b2e0816066955b2c99412e20fcb2f7c6
52728b8b97602ca056300067e6fddafdcf9b150250af4f58a7cc827526d2e151
f2be7e7f1aac59921d6149d98aa35297ca8ecc79ee0bf593ce07939e17f97cb0
da32cefe5dabe1c0d8e9b1075a59d925a38c990954c240ca744d847f9c425628
2b06a0b1f76370a4923a1fb5af2de5225fe9f3c505aef712c7233f9b009e3a98
b887ee2c956487ccadaebc816d748a0baed1722c75c3e669109e296fade9c626
f0ffd4b3cc96d33a68b780e185168e8f7a622bad3b02936338581153cf3294d2
fa5e39650789033f7349bc2a5f861c7fcbc06fa527a657959cfa2c697f52d441
e47e52423cd7184cacf2bf2377808c57b16a7c4c8da60c2c0018c12115a505dd
2473ec3c20b232a74337d465719447512d9ff541b134aed5bd42671d321b8f17
723a0a61e7b69c14ee39624f6309f526919eb5a6d445be00b9b9e2f889ccd54a
5cfb5c3a3bda9252845ac45ac26a8e3eeb074de607034230888aa91d5ee80b23
44083d7f493b7288317594165a5d735b907844001c5e075f53f42ffd7cb07415
PREVIEW2
    then
      version=v0.1.0-preview.2 rattle=66f6d9ab1eab50afab4fb327db193996cc01487e0e582042742ddf9201189d79
      echo "Reproducing $1 with $version until KEEP=1 rebuilds it"
    fi
  fi
  if [ -n "${KEPT:-}" ]; then tools="$KEPT/rattle-$rattle"; fi
  if [ ! -x "$tools/cargo-rattle" ]; then
    curl --retry 4 --retry-all-errors -fsSLo r.tar.xz "https://github.com/rattle-foundation/rattle/releases/download/$version/rattle-x86_64-linux.tar.xz" || exit 2
    echo "$rattle  r.tar.xz" | check_sha256 && tar -xf r.tar.xz && rm r.tar.xz || exit 2
    # It is there whole or not at all, also when two runs begin together.
    if [ -n "${KEPT:-}" ]; then mkdir -p "$KEPT"; mv -T rattle-x86_64-linux "$tools" 2> /dev/null || [ -x "$tools/cargo-rattle" ] || exit 2; fi
  fi
  export PATH="$tools:$PATH"
fi
cargo-rattle new "$crate" && cp -r "$core"/{src,specs,proofs} "$crate/" && cd "$crate" || exit 1
cargo-rattle prove -v > "$at/steps" 2>&1; proved=$?; grep -v '^ *Running `' "$at/steps"; [ "$proved" = 0 ] || exit 1
# Rattle proves a promise that is true of anything. Its linter names that, and a `requires` of plain numbers that is false (`1 ≡ 2`), so it must
# say that there is none; and it must name the one planted here, in the copy that it reads. No such step in what `prove` ran is red too.
# It is silent on a `requires` such as `n < 0` that no number meets: no mistake breaks a promise behind that, so the last check here is red.
lint() {
  eval "$(sed -nE "s#^ *Running \`(.*/rattle theorem --crate-name $crate --output )[^ ]+( .*)\`\$#\\1$at/lint.theorem --lint-contracts\\2#p" "$at/steps" | grep -v -- ' --tests' | tail -1)" > "$at/lint" 2>&1
  grep -qx "$1" "$at/lint"
}
lint 'note: --lint-contracts found nothing to warn of' || { cat "$at/lint"; echo "the contract linter does not say that every clause says something"; exit 1; }
printf '\npub fn planted(n: u64) -> u64\n    ensures nothing { result ≡ result }\n{\n    n\n}\n' >> "target/prove/in/$crate/src/main.rt"
lint 'warning\[always_true\]: this `ensures` clause of `planted`.*' || { cat "$at/lint"; echo "the contract linter lets a promise that says nothing through"; exit 1; }
cp src/main.rt "target/prove/in/$crate/src/main.rt"; echo "every clause says something: rattle theorem --lint-contracts"
if [ -n "${KEEP:-}" ]; then install -m 755 "target/prove/bin/$crate" "$core/$1-linux-x64"; fi
cmp "target/prove/bin/$crate" "$core/$1-linux-x64" || { echo "the kept program is not this source's: KEEP=1 $0 $1 $crate"; exit 1; }
if [ -e "$core/$1.wasm" ]; then bash "$home/wasm-core.sh" "$1" || exit 1; fi   # the same source for every machine
if [ -d "$core/rust" ]; then CORES="$home" bash "$here/rust-core.sh" "$1" || exit 1; fi   # and as a library for a Rust program
if [ -e "$core/tables.txt" ]; then CORES="$home" bash "$here/lut-core.sh" "$1" || exit 1; fi   # every answer, as tables
PROGRAM="$core/$1-linux-x64" $TEST || exit 1
if [ "${PLANT:-1}" = 0 ]; then echo "NO MISTAKE WAS PLANTED: this run says that the promises hold, and not that each says something"; exit 0; fi
program() { find "$1/target" -type f -perm -u+x -name "$crate" ! -path "$1/target/prove/*" | head -1; }   # the one built without a proof
green() { PROGRAM=$1 timeout 60 $TEST > /dev/null 2>&1; }
cargo-rattle build > "$at/log" 2>&1 && green "$(program .)" || { echo "built without its proof, the program does not pass the test"; exit 1; }
owner() { head -n "$1" "$2/src/main.rt" | sed -nE 's/^ *(pub )?fn ([a-z0-9_]+).*/\2/p' | tail -1; }   # the function that line $1 is in
# The promises that the prover names as open, each with its line. The condition of the path stands before it, by its names in the source.
named() { sed -nE 's/.*goal returns[a-z0-9_-]*-clause-([a-z0-9_]+), line ([0-9]+).*/\1 \2/p'; }
one() {
  local m="$at/mistake-$1" g q; mkdir "$m"; tar -cf - --exclude=./target . | tar -xf - -C "$m"; trap 'rm -rf "$m"' RETURN
  F=$2 T=$3 node -e 'const f=process.argv[1],s=require("fs").readFileSync(f,"utf8"),F=process.env.F,T=process.env.T,a=F.replaceAll("\\n","\n");if(s.split(a).length!==2)process.exit(1);require("fs").writeFileSync(f,s.replace(a,()=>T.replaceAll("\\n","\n")))' "$m/src/main.rt" || { echo "NOT PLANTED $1"; return; }
  local kept="" from=$SECONDS
  if [ -n "$verdicts" ]; then
    kept="$verdicts/$( (cd "$m" && find . -type f ! -path './target/*' | LC_ALL=C sort | xargs sha256sum; echo "$prover") | sha256sum | cut -c1-64)"
    if [ -s "$kept" ]; then echo "refused $1: $(cat "$kept")"; echo "$1" >> "$at/remembered"; return; fi
  fi
  (cd "$m" && timeout "$LIMIT" cargo-rattle prove > log 2>&1); case $? in 0|124) echo "NOT REFUSED $1: proved, or no answer in $LIMIT s"; return ;; esac
  echo "$((SECONDS - from)) $1" >> "$at/took"
  g=$(named < "$m/log" | while read -r p l; do echo "$(owner "$l" "$m").$p"; done | sort -u | tr '\n' ' ')
  if [ -n "$g" ]; then
    if [ -n "$kept" ]; then echo "$g" > "$kept.$$" && mv "$kept.$$" "$kept"; fi
    echo "refused $1: $g"; return
  fi
  (cd "$m" && cargo-rattle build > log 2>&1); q=$(program "$m")
  if [ -z "$q" ]; then echo "NOT REFUSED $1: no promise named, and it does not build"
  elif ! green "$q"; then echo "refused $1: no promise by name, but it answers wrong"
  else echo "NOT REFUSED $1: no promise named, no answer wrong"; fi
}
export LIMIT=${LIMIT:-240} verdicts="" prover=""
rattle_bin="$(command -v cargo-rattle || true)"
rattle_bin_sha=""
if [ -n "$rattle_bin" ] && [ -r "$rattle_bin" ]; then
  rattle_bin_sha="$(sha256sum < "$rattle_bin" | cut -c1-64)"
fi
if [ -n "${KEPT:-}" ] && [ -n "$rattle_bin_sha" ]; then
  verdicts="$KEPT/verdicts"; mkdir -p "$verdicts"; prover="$rattle_bin_sha $rattle $crate $(sha256sum < "$here/prove-core.sh")"
fi
: > "$at/took"; : > "$at/remembered"
export at core crate; export -f one named owner program green
while IFS='~' read -r n f t; do [ -n "$n" ] && printf '%s\0%s\0%s\0' "$n" "$f" "$t"; done < "$core/mistakes.txt" \
  | xargs -0 -n 3 -P "${JOBS:-$(nproc)}" bash -c 'one "$@"' _ | tee "$at/said"
all=$(grep -c '~' "$core/mistakes.txt"); refused=$(grep -c '^refused' "$at/said"); wrong=$(grep -c 'answers wrong$' "$at/said")
echo "$all mistakes planted: $((refused - wrong)) break a promise by name, $wrong break the proof and answer wrong, $((all - refused)) not refused"
echo "$(wc -l < "$at/remembered") of them are remembered from a run on this same source; the slowest to prove: $(sort -rn "$at/took" | head -3 | sed 's/ / s /' | paste -sd, -)"
# Every promise of the source, as function.name, without those that a mistake broke.
awk '/^ *(pub )?fn / { f = $0; sub(/.*fn /, "", f); sub(/[^a-z0-9_].*/, "", f) } /^ *ensures/ { print f "." $2 }' src/main.rt | sort -u > "$at/promised"
grep '^refused' "$at/said" | sed 's/.*: //' | tr ' ' '\n' | sort -u | comm -23 "$at/promised" - | sed 's/^/NO MISTAKE BREAKS /' | tee "$at/empty"
[ "$refused" = "$all" ] && [ -s "$at/promised" ] && [ ! -s "$at/empty" ]
