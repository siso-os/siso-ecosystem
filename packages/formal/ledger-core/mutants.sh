#!/bin/bash
# mutants.sh <made project>: plants one mistake at a time, four at once. The prover must refuse each and name a promise that breaks; a build
# that only fails to build is no answer. The first two are the bugs that the old Quint test planted in the ledger.
cd "$1" || exit 2; rm -rf ../mut; mkdir ../mut
one() { n=$1; cp -r . "../mut/$n"; rm -rf "../mut/$n/target"
  F=$2 T=$3 node -e 'const f=process.argv[1],s=require("fs").readFileSync(f,"utf8"),{F,T}=process.env,a=F.replaceAll("\\n","\n");if(s.split(a).length!==2){console.log("NOT PLANTED "+f);process.exit(1)}require("fs").writeFileSync(f,s.replace(a,()=>T.replaceAll("\\n","\n")))' "../mut/$n/src/main.rt" || return
  (cd "../mut/$n" && timeout 240 cargo-rattle prove >log 2>&1); c=$?; g=$(grep -oE 'goal returns[a-z0-9-]*-clause-[a-z0-9_]+' "../mut/$n/log" | sed 's/.*-clause-//' | sort -u | tr '\n' ' ')
  if [ $c != 0 ] && [ -n "$g" ]; then echo "refused $n: $g"; else echo "NOT REFUSED $n (exit $c)"; fi; }
export -f one
while IFS='~' read -r n f t; do [ -n "$n" ] && printf '%s\0%s\0%s\0' "$n" "$f" "$t"; done <<'M' | xargs -0 -n 3 -P "${JOBS:-4}" bash -c 'one "$@"' _ | tee ../mut.txt
noRunningGuard~else { Said { s: s, word: 1, value: 0 } };\n    }\n    if s.n >= 2~else { Said { s: s, word: 0, value: 0 } };\n    }\n    if s.n >= 2
evictsRunning~} else if s.done1 {\n        let gone~} else if true {\n        let gone
evictsRunningSecond~} else if s.done2 {\n        let gone~} else if true {\n        let gone
evictsNewestFirst~} else if s.done1 {\n        let gone~} else if s.done1 && !s.done2 {\n        let gone
fullTooSoon~} else if s.done2 {\n        let gone~} else if false {\n        let gone
forgetsToCountEviction~let gone = if s.k1 == s.g { s.evicted + 1 } else { s.evicted };~let gone = s.evicted;
replaysWrongValue~Said { s: s, word: 3, value: s.v2 }~Said { s: s, word: 3, value: s.v1 }
replaysNothing~Said { s: s, word: 3, value: s.v1 }~Said { s: s, word: 3, value: 0 }
commitsTwice~if s.n >= 1 && s.k1 == k && !s.done1 {\n        Said { s: State { done1: true~if s.n >= 1 && s.k1 == k {\n        Said { s: State { done1: true
storesOldVersion~State { done1: true, v1: made,~State { done1: true, v1: s.version,
commitNotCounted~let count = if s.g == k { s.applied + 1 } else { s.applied };~let count = s.applied;
crashKeepsKey~State { n: s.n - 1, k1: s.k2, done1: s.done2, v1: s.v2, ..s }~s
crashDropsOther~State { n: s.n - 1, k1: s.k2, done1: s.done2, v1: s.v2, ..s }~State { n: s.n - 1, ..s }
crashOfADoneKey~if s.n >= 1 && s.k1 == k && !s.done1 {\n        Said { s: State { n: s.n - 1~if s.n >= 1 && s.k1 == k {\n        Said { s: State { n: s.n - 1
refundAboveCapacity~if back > 20 { 20 } else { back }~back
spendsWhatIsNotThere~(tokens, false)~(0, false)
deniesTooSoon~if cost <= tokens {~if cost < tokens {
noRefundForFree~if spent > 0 { spent } else { 1 }~spent
M
grep -c '^refused' ../mut.txt; ! grep -v '^refused' ../mut.txt
