# each pull request as it entered the queue, alone on the main of then: is the test red?
R=$PWD
while read -r pr at t; do git fetch -q https://github.com/siso-os/siso-ecosystem.git refs/pull/$pr/head:refs/zz/$pr; h=$(git rev-list -1 --before="$at" refs/zz/$pr); m=$(git rev-list -1 --first-parent --before="$at" origin/main)
  tree=$(git merge-tree --write-tree $m $h | head -1); k=$(git -c user.name=x -c user.email=x@x commit-tree $tree -p $m -m x); d=$RUNNER_TEMP/own$pr$RANDOM; git worktree add -q --detach $d $k && ln -s $R/node_modules $d/node_modules
  (cd $d; for n in 1 2; do node --test $t > /tmp/o 2>&1; echo "@@O $pr head ${h:0:8} on ${m:0:8} $t exit $? $(grep -E '^(not ok|    not ok)' /tmp/o | head -2 | tr '\n' ' ')"; done)
done <<'L'
269 2026-12-24T22:21:30Z packages/gates/v2/engine-judge.test.ts
278 2026-12-24T22:28:30Z packages/gates/v2/engine-judge.test.ts
279 2026-12-24T22:29:30Z packages/gates/v2/engine-judge.test.ts
347 2026-12-25T01:12:30Z packages/gates/v2/engine-judge.test.ts
344 2026-12-25T01:15:30Z packages/gates/v2/engine-judge.test.ts
148 2026-12-23T05:07:30Z packages/kb/map.test.ts
150 2026-12-23T05:08:30Z packages/kb/map.test.ts
354 2026-12-25T01:54:30Z packages/race/race-runs.test.ts
254 2026-12-24T20:47:30Z packages/kit/fail-open.test.ts
167 2026-12-24T10:07:30Z packages/testloop/prove-fix.test.ts
L
