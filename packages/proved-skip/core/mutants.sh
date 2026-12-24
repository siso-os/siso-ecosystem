#!/bin/bash
# mutants.sh <made project>: plants one bug at a time in the core; the prover must refuse every one, and take the core as it is.
# "open" says that the contract itself could not be met; a proof step that no longer fits is a weaker answer, and is named so.
cd "$1" || exit 2; rm -rf ../mut; mkdir ../mut; bad=0
one() { n=$1; cp -r . ../mut/$n; rm -rf ../mut/$n/target; F=$2 T=$3 node -e 'const f=process.argv[1],s=require("fs").readFileSync(f,"utf8"),{F,T}=process.env;if(F&&s.split(F).length!==2){console.log("NOT PLANTED "+f);process.exit(1)}require("fs").writeFileSync(f,F?s.replace(F,()=>T):s)' ../mut/$n/${4:-src/main.rt} || { bad=1; return; }
  (cd ../mut/$n && cargo-rattle prove >log 2>&1); c=$?; if [ $n = none ]; then [ $c = 0 ] || bad=1; else [ $c != 0 ] || bad=1; fi
  echo "$n | exit $c | $(grep -E '^error|Proved' ../mut/$n/log | head -2 | tr '\n' ' ' | cut -c1-200)"; }
one none '' ''
one two-records-may-differ 'if kept != now {' 'if kept.len() != now.len() {'
one lost-is-ignored ' || kept[0] != 1' ''
one unknown-state-is-fine 'if !known(' 'if false && !known('
one last-row-is-not-looked-at 'while left > 0' 'while left > 1'
one name-taken-for-state '&kept[at + 32..at + 64]' '&kept[at..at + 32]'
one half-a-row-is-fine ' || (n - 1) % 64 != 0' ''
one no-rows-is-fine 'n < 65' 'n < 1'
one a-red-run-may-be-kept 'flag (suc _) _ = 0' 'flag (suc _) _ = 1' specs/Meaning.antt
one a-lost-input-may-be-kept 'flag zero true = 0' 'flag zero true = 1' specs/Meaning.antt
one unreadable-is-written-as-read 'written false _ = zeros 32' 'written false d = d' specs/Meaning.antt
exit $bad
