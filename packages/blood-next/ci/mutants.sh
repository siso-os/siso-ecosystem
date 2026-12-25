#!/usr/bin/env bash
# simd-mutants: 64 mutants in 64 lanes, against the same 64 run one by one.
. "$(dirname "$0")/blood.sh"
cd "$HERE/simd-mutants"

checked
blood --db "$WORK/db-test" test mutants
built . mutants.main mutants
mutants diff 4096 | tee "$OUT/mutants-diff.txt"
[ "$(grep -c 'mask diffs 0/64, matrix diffs 0/' "$OUT/mutants-diff.txt")" = 8 ] || die "not every suite agreed"
grep -qx 'parity: 0/64 mutants differ' "$OUT/mutants-diff.txt" || die "no parity"

for bug in drop-gate lost-lane; do
  planted . "$bug"
  built "$WORK/$bug" mutants.main "mutants-$bug"
  red "$bug" "$WORK/bin/mutants-$bug" diff 4096
done

mutants time 16384 5 | tee "$OUT/mutants-time.txt"
bbench -w 1 -r 12 --json "$OUT/mutants-bbench.json" --markdown "$OUT/mutants-bbench.md" \
  -n 'one by one' "mutants scalar tidy 16384 4" -n '64 at once' "mutants simd tidy 16384 4"
measured '64 mutants on 16,384 tests' "$OUT/mutants-bbench.json" "0/64 kill-mask diffs"
bbench --hw -w 1 -r 12 --json "$OUT/mutants-hw.json" -n 'one by one' "mutants scalar tidy 16384 4" -n '64 at once' "mutants simd tidy 16384 4" ||
  say "mutants: this machine has no hardware counters, so the numbers are wall and CPU time"
