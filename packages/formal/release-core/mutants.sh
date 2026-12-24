#!/bin/bash
# mutants.sh <made project>: plants one mistake at a time, four at once. The prover must refuse each and name a promise that breaks; a build
# that only fails to build is no answer. The first word of each is the fault of release-gate.ts, or of the old Quint test, that it stands for.
cd "$1" || exit 2; rm -rf ../mut; mkdir ../mut
one() { n=$1; cp -r . "../mut/$n"; rm -rf "../mut/$n/target"
  F=$2 T=$3 node -e 'const f=process.argv[1],s=require("fs").readFileSync(f,"utf8"),{F,T}=process.env,a=F.replaceAll("\\n","\n");if(s.split(a).length!==2){console.log("NOT PLANTED "+f);process.exit(1)}require("fs").writeFileSync(f,s.replace(a,()=>T.replaceAll("\\n","\n")))' "../mut/$n/src/main.rt" || return
  (cd "../mut/$n" && timeout 240 cargo-rattle prove >log 2>&1); c=$?; g=$(grep -oE 'goal returns[a-z0-9-]*-clause-[a-z0-9_]+' "../mut/$n/log" | sed 's/.*-clause-//' | sort -u | tr '\n' ' ')
  if [ $c != 0 ] && [ -n "$g" ]; then echo "refused $n: $g"; else echo "NOT REFUSED $n (exit $c)"; fi; }
export -f one
while IFS='~' read -r n f t; do [ -n "$n" ] && printf '%s\0%s\0%s\0' "$n" "$f" "$t"; done <<'M' | xargs -0 -n 3 -P "${JOBS:-4}" bash -c 'one "$@"' _ | tee ../mut.txt
allowDuringShow~!s.frozen && !s.show_on && !s.swapping;~!s.frozen && !s.swapping;
allowWhileFrozen~!s.frozen && !s.show_on && !s.swapping;~!s.show_on && !s.swapping;
promoteUnproven~&& proven && !s.dev.bad~&& !s.dev.bad
migrateWithoutBackup~!s.dev.migrated && s.dev.backed~!s.dev.migrated
swapWithoutHold~held: true,~held: false,
ignoreHeartbeatDeadline~s.watching && s.hb_age < 3~s.watching
repromoteBad~&& !s.dev.bad~
rollbackKeepsWatching~watching: false, hb_seen: false, hb_age: 0, ..s }\n    } else if kind == 17~..s }\n    } else if kind == 17
killBlocksRollback~        !s.swapping && s.live.id != s.good.id~        !killed && !s.swapping && s.live.id != s.good.id
killBlocksAbort~kind == 12 {\n        s.swapping~kind == 12 {\n        !killed && s.swapping
killAllowsMigrate~!killed && quiet && s.dev.id != s.live.id && !s.dev.migrated~quiet && s.dev.id != s.live.id && !s.dev.migrated
killAllowsBeginSwap~!killed && quiet && s.plan~quiet && s.plan
killAllowsCompleteSwap~!killed && s.swapping~s.swapping
killAllowsConfirm~!killed && s.watching && s.hb_seen~s.watching && s.hb_seen
ignoreFence~&& s.plan > s.applied~
ignoreDrift~&& s.drift <= 2 && !s.flag_drift~&& !s.flag_drift
ignoreFlagParity~&& s.drift <= 2 && !s.flag_drift~&& s.drift <= 2
showStartsMidSwap~!s.show_on && !s.swapping\n    } else if kind == 4~!s.show_on\n    } else if kind == 4
freezeMidSwap~!s.frozen && !s.swapping\n    } else if kind == 7~!s.frozen\n    } else if kind == 7
shipMidSwap~if kind == 0 {\n        !s.swapping~if kind == 0 {\n        true
swapWhileWatching~&& !s.watching && s.dev.id~&& s.dev.id
rollbackMidShow~(!s.show_on || (s.watching && s.hb_age >= 3))~true
confirmWithoutHeartbeat~&& s.hb_seen && !s.swapping~&& !s.swapping
rollbackMidSwap~        !s.swapping && s.live.id != s.good.id~        s.live.id != s.good.id
liveNotMoved~live: s.dev,\n            good: s.live~live: s.live,\n            good: s.live
goodForgotten~live: s.dev,\n            good: s.live~live: s.dev,\n            good: s.good
rolledBackNotBad~bad: s.dev.bad || s.dev.id == s.live.id, ~
refuseNothing~if !allows(kind, s) {~if false {
ignoreGlobalLevel~let killed = s.kill_global || s.kill_backend || s.kill_brand;~let killed = s.kill_backend || s.kill_brand;
ignoreBackendLevel~let killed = s.kill_global || s.kill_backend || s.kill_brand;~let killed = s.kill_global || s.kill_brand;
ignoreBrandLevel~let killed = s.kill_global || s.kill_backend || s.kill_brand;~let killed = s.kill_global || s.kill_backend;
killAnyRelease~let killed = s.kill_global || s.kill_backend || s.kill_brand;~let killed = true;
abortReadsGlobal~kind == 12 {\n        s.swapping~kind == 12 {\n        !s.kill_global && s.swapping
migrateIgnoresBrand~!killed && quiet && s.dev.id != s.live.id && !s.dev.migrated~!(s.kill_global || s.kill_backend) && quiet && s.dev.id != s.live.id && !s.dev.migrated
noWayBackFromAWatch~(!s.show_on || (s.watching && s.hb_age >= 3))~!s.show_on
M
grep -c '^refused' ../mut.txt; ! grep -v '^refused' ../mut.txt
