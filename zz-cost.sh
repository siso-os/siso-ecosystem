# the clock of what 12 landings would have run, on today's tree; and the test that plants, on Linux
node --test packages/testloop/tree-tests.test.ts 2>&1 | grep -E '^(not )?ok|error:'
cat > /tmp/p.mjs <<'J'
import { readFileSync } from 'node:fs'; const { reachedBy } = await import(process.cwd() + '/packages/testloop/tree-tests.ts');
console.log(reachedBy(JSON.parse(readFileSync('packages/testloop/tree-tests.json', 'utf8')), readFileSync(0, 'utf8').trim().split('\n')).join('\n'));
J
for c in $(git rev-list --first-parent -n 60 origin/main | awk 'NR%5==1'); do
  L=$(git diff --no-renames --name-only $c^ $c | node /tmp/p.mjs); s=$(date +%s%3N); TIMEFORMAT='%U %S'; t=$( { time node bin/siso-test.ts --mode=cold --trace=off $L > /tmp/o 2>&1; } 2>&1 ); echo "@@C $(git log -1 --format=%h $c) tests $(echo "$L" | wc -l) clock $(( $(date +%s%3N) - s )) cpu $t red $(grep -c '^FAIL' /tmp/o)"; grep '^FAIL' -A2 /tmp/o | cut -c1-300 | head -6
done; grep -A12 'slowest' /tmp/o
