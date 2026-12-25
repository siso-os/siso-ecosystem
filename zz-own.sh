# each pull request as it entered the queue, alone on the main of then: is the test red?
R=$PWD
while read -r pr at t h; do git fetch -q https://github.com/siso-os/siso-ecosystem.git refs/pull/$pr/head:refs/zz/$pr; [ $h = none ] && { echo "@@O $pr no head"; continue; }; m=$(git rev-list -1 --first-parent --before="$at" origin/main); git merge-base --is-ancestor $h $m && echo "@@O $pr HEAD IS IN MAIN"
  tree=$(git merge-tree --write-tree $m $h | head -1); k=$(git -c user.name=x -c user.email=x@x commit-tree $tree -p $m -m x); d=$RUNNER_TEMP/own$pr$RANDOM; git worktree add -q --detach $d $k && ln -s $R/node_modules $d/node_modules
  (cd $d; for n in 1 2; do node --test $t > /tmp/o 2>&1; echo "@@O $pr head ${h:0:8} on ${m:0:8} $t exit $? $(grep -E '^(not ok|    not ok)' /tmp/o | head -2 | tr '\n' ' ')"; done)
done <<'L'
269 2026-12-24T22:21:30Z packages/gates/v2/engine-judge.test.ts e472904c
L
