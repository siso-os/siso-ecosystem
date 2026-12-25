#!/bin/bash
# mutants.sh <made project>: plants one bug at a time in what the words of the theorem mean (specs/Meaning.antt); the prover must refuse every
# one, and take the core as it is. No program shows such a bug. Those in main.rt are in mistakes.txt: packages/formal/prove-core.sh plants them.
cd "$1" || exit 2; rm -rf ../mut; mkdir ../mut; bad=0
one() { n=$1; cp -r . ../mut/$n; rm -rf ../mut/$n/target; F=$2 T=$3 node -e 'const f=process.argv[1],s=require("fs").readFileSync(f,"utf8"),{F,T}=process.env;if(F&&s.split(F).length!==2){console.log("NOT PLANTED "+f);process.exit(1)}require("fs").writeFileSync(f,F?s.replace(F,()=>T):s)' ../mut/$n/${4:-src/main.rt} || { bad=1; return; }
  (cd ../mut/$n && cargo-rattle prove >log 2>&1); c=$?; if [ $n = none ]; then [ $c = 0 ] || bad=1; else [ $c != 0 ] || bad=1; fi
  echo "$n | exit $c | $(grep -E '^error|Proved' ../mut/$n/log | head -2 | tr '\n' ' ' | cut -c1-200)"; }
one none '' ''
one a-red-run-may-be-kept 'flag (suc _) _ = 0' 'flag (suc _) _ = 1' specs/Meaning.antt
one a-lost-input-may-be-kept 'flag zero true = 0' 'flag zero true = 1' specs/Meaning.antt
one unreadable-is-written-as-read 'written false _ = zeros 32' 'written false d = d' specs/Meaning.antt
exit $bad
