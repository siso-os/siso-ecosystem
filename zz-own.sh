# each pull request as it entered the queue, alone on the main of then: is the test red?
R=$PWD
while read -r pr at t h; do git fetch -q https://github.com/siso-os/siso-ecosystem.git refs/pull/$pr/head:refs/zz/$pr; [ $h = none ] && { echo "@@O $pr no head"; continue; }; m=$(git rev-list -1 --first-parent --before="$at" origin/main); git merge-base --is-ancestor $h $m && echo "@@O $pr HEAD IS IN MAIN"
  tree=$(git merge-tree --write-tree $m $h | head -1); k=$(git -c user.name=x -c user.email=x@x commit-tree $tree -p $m -m x); d=$RUNNER_TEMP/own$pr$RANDOM; git worktree add -q --detach $d $k && ln -s $R/node_modules $d/node_modules
  (cd $d; for n in 1 2; do node --test $t > /tmp/o 2>&1; echo "@@O $pr head ${h:0:8} on ${m:0:8} $t exit $? $(grep -E '^(not ok|    not ok)' /tmp/o | head -2 | tr '\n' ' ')"; done)
done <<'L'
269 2026-12-24T22:21:30Z packages/gates/v2/engine-judge.test.ts 6bdb021bbd637133fc4088041e34b91b68a67d1f
278 2026-12-24T22:28:30Z packages/gates/v2/engine-judge.test.ts bedd0e3fb8cb85a694198c07d365764c4477f2d5
279 2026-12-24T22:29:30Z packages/gates/v2/engine-judge.test.ts e074f4dc84a114e830a153c4169982fb049b9da0
347 2026-12-25T01:12:30Z packages/gates/v2/engine-judge.test.ts 142b9fd49d4d59892d19fb704ee9ae143e81b5a4
344 2026-12-25T01:15:30Z packages/gates/v2/engine-judge.test.ts 204f43f45f13dce3744af9c22cf75e16af2b3a96
148 2026-12-23T05:07:30Z packages/kb/map.test.ts d4ebdef08a77d91922a34f250b0ee5839d91c626
150 2026-12-23T05:08:30Z packages/kb/map.test.ts b15bb91d114a5f7d199223a22344ffa432559124
354 2026-12-25T01:54:30Z packages/race/race-runs.test.ts 1c774ea2e898c45ab2fd1ab226f9108025e7721e
254 2026-12-24T20:47:30Z packages/kit/fail-open.test.ts db6990082413349e490cc179209688bd5c9e97c7
167 2026-12-24T10:07:30Z packages/testloop/prove-fix.test.ts c7fdfaa9271378136ec081a45d3ebbc745756e24
L
