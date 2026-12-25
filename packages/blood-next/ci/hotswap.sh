#!/usr/bin/env bash
# hot-swap: a rule rebuilt and swapped into a running process that keeps its files and nodes.
. "$(dirname "$0")/blood.sh"
cd "$HERE/hot-swap"
blood pkg fetch

checked
blood --db "$WORK/db-test" test hotswap
built . hotswap.main hotswap --export-rt

image() { (cd "$WORK/$1" && blood --db "$WORK/db-$1" build hotswap.rule_image --emit dylib --state-type hotswap.Slab -o "$2"); }
mkdir "$WORK/live"
cp -R . "$WORK/live/"
image live "$WORK/v1.so"
# the live edit: the rule changes where it lies, and only it is built again
patch -s -d "$WORK/live" -p1 < edits/v2.patch
start=$(date +%s%N)
image live "$WORK/v2.so"
built_ms=$((($(date +%s%N) - start) / 1000000))
planted . drift
image drift "$WORK/drift.so"
cat "$WORK"/v1.so.state-abi.json "$WORK"/v2.so.state-abi.json "$WORK"/drift.so.state-abi.json
copies=()
for n in $(seq 20); do
  cp "$WORK/v2.so" "$WORK/v2-$n.so"
  cp "$WORK/v2.so.state-abi.json" "$WORK/v2-$n.so.state-abi.json"
  copies+=("$WORK/v2-$n.so")
done

# Three reads of the clock in the first shape, two in the second, and four look-alikes.
mkdir "$WORK/tree"
cat > "$WORK/tree/a.ts" <<'TS'
const a = Date.now()
const b = [1, Date . now(), `at ${Date.now()}`]
// Date.now() in a comment
const c = "Date.now()" + new Date(a).toISOString()
const d = /Date.now()/
TS
cat > "$WORK/tree/b.ts" <<'TS'
const e = new Date()
const f = () => { return new Date( ) }
const g = other.Date.nowish()
TS
hotswap swap "$WORK/tree" "$WORK/v1.so" "$WORK/v2.so" "$WORK/drift.so" "${copies[@]}" | tee "$OUT/hotswap-tree.txt"
grep -qx 'ok   v1 answers: 3 hits' "$OUT/hotswap-tree.txt" || die "v1 did not find 3"
grep -qx 'ok   v2 answers: 5 hits' "$OUT/hotswap-tree.txt" || die "v2 did not find 5"
hotswap swap "$REPO" "$WORK/v1.so" "$WORK/v2.so" "$WORK/drift.so" "${copies[@]}" | tee "$OUT/hotswap-repo.txt"

# The trapping way in dies instead of reading a layout it does not know, and works on its own.
red drifted-layout-trap hotswap trap "$WORK/tree" "$WORK/drift.so"
cat "$WORK/red-drifted-layout-trap.log"
grep -q hot_ "$WORK/red-drifted-layout-trap.log" || die "it died of something else"
hotswap trap "$WORK/tree" "$WORK/v2.so"

bbench -w 1 -r 10 --json "$OUT/hotswap-bbench.json" -n 'cold restart with v2' "hotswap once $REPO $WORK/v2.so"
cold_ms="$(jq -r '.results[0].stats.median_s * 1000 | round' "$OUT/hotswap-bbench.json")"
swap_us="$(awk '/^swaps / { print $4 }' "$OUT/hotswap-repo.txt")"
worst_us="$(awk '/^swaps / { print $6 }' "$OUT/hotswap-repo.txt")"
say "[M] hot-swap: a swap to its first verdict takes $swap_us us (worst $worst_us us), a cold restart $cold_ms ms; the edited rule rebuilds in $built_ms ms"
printf '| a new rule, live | %s ms | %s us | %sx | | slab unchanged, drifted layouts refused |\n' "$cold_ms" "$swap_us" "$((cold_ms * 1000 / swap_us))" >> "$OUT/table.md"
