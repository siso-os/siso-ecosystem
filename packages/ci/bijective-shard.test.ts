import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createBijectiveShardPlan,
  deriveCoprimeMultiplier,
  gcd,
  iterateShardIndices,
  modInverse,
  rankOf,
  selectShardItems,
  shardItemAt,
  shardOf,
  shardSize,
  unrankOf,
} from './bijective-shard.ts';

test('exact inverse and bijection across prime, power-of-two, and composite N', () => {
  const sizes = [1, 2, 3, 4, 7, 8, 12, 16, 17, 30, 60, 64, 97, 100, 128, 210, 509, 1024];
  for (const n of sizes) {
    for (const seed of [0, 1, 42, 'ci-run-2026']) {
      const plan = createBijectiveShardPlan(n, 7, { seed });
      assert.equal(gcd(plan.multiplier, n), 1, `multiplier must be coprime to ${String(n)}`);
      const seen = new Set<number>();
      for (let i = 0; i < n; i += 1) {
        const r = rankOf(plan, i);
        assert.ok(r >= 0 && r < n, `rank ${String(r)} in [0, ${String(n)})`);
        assert.equal(unrankOf(plan, r), i, `left inverse failed at N=${String(n)}, i=${String(i)}`);
        assert.equal(rankOf(plan, unrankOf(plan, i)), i, `right inverse failed at N=${String(n)}, j=${String(i)}`);
        assert.equal(seen.has(r), false, `collision at N=${String(n)}, rank=${String(r)}`);
        seen.add(r);
      }
      assert.equal(seen.size, n, `dropped index at N=${String(n)}`);
    }
  }
});

test('shard partitioning has zero collisions, zero drops, and balanced shard sizes', () => {
  const cases: readonly (readonly [number, number])[] = [
    [1, 1],
    [1, 4],
    [5, 8],
    [12, 3],
    [17, 5],
    [100, 7],
    [256, 16],
    [1000, 13],
  ];
  for (const [n, s] of cases) {
    const plan = createBijectiveShardPlan(n, s, { seed: `case-${String(n)}-${String(s)}` });
    const seen = new Set<number>();
    let minSize = Number.POSITIVE_INFINITY;
    let maxSize = 0;

    for (let shard = 0; shard < s; shard += 1) {
      const expectedSize = shardSize(plan, shard);
      minSize = Math.min(minSize, expectedSize);
      maxSize = Math.max(maxSize, expectedSize);
      let countInShard = 0;
      for (const idx of iterateShardIndices(plan, shard)) {
        assert.equal(shardOf(plan, idx), shard, `item ${String(idx)} disagrees with shardOf`);
        assert.equal(seen.has(idx), false, `duplicate item ${String(idx)} across shards`);
        assert.equal(shardItemAt(plan, shard, countInShard), idx);
        seen.add(idx);
        countInShard += 1;
      }
      assert.equal(countInShard, expectedSize);
    }

    assert.equal(seen.size, n, `union of shards must cover all ${String(n)} items`);
    assert.ok(maxSize - minSize <= 1, `shard sizes unbalanced: min=${String(minSize)}, max=${String(maxSize)}`);
  }
});

test('O(1) rank/unrank and single-shard sampling scale to huge N without allocating N elements', () => {
  // N = 10^12 would require terabytes if materialized as a shuffle array; O(1) math executes in microseconds.
  const hugeN = 1_000_000_000_000;
  const shards = 10_000_000;
  const plan = createBijectiveShardPlan(hugeN, shards, { seed: 'huge-scale' });
  assert.equal(gcd(plan.multiplier, hugeN), 1);
  const probes = [0, 1, 7, 123_456_789, 500_000_000_000, hugeN - 1];
  for (const idx of probes) {
    const r = rankOf(plan, idx);
    assert.equal(unrankOf(plan, r), idx);
    const shard = shardOf(plan, idx);
    const pos = Math.floor(r / shards);
    assert.equal(shardItemAt(plan, shard, pos), idx);
  }
});

test('planted-bug: non-coprime multiplier is rejected fail-closed and mathematically proven to collide', () => {
  // Composite N = 12 with non-coprime multipliers a ∈ {2, 3, 4, 6, 8, 9, 10}
  for (const badA of [0, 2, 3, 4, 6, 8, 9, 10]) {
    assert.throws(
      () => createBijectiveShardPlan(12, 4, { multiplier: badA, offset: 5 }),
      /non-coprime multiplier rejected/,
      `multiplier ${String(badA)} mod 12 must fail closed`,
    );
    assert.throws(
      () => modInverse(badA, 12),
      /not coprime/,
      `modInverse(${String(badA)}, 12) must fail closed`,
    );
    if (badA > 0) {
      // Witness the exact Lean theorem `non_coprime_collides`: 0 and N / gcd(a, N) collide!
      const d = gcd(badA, 12);
      assert.ok(d > 1);
      const witness = 12 / d;
      assert.notEqual(witness, 0);
      assert.equal(5 % 12, (badA * witness + 5) % 12);
    }
  }
});

test('selectShardItems partitions arbitrary arrays deterministically and handles empty arrays', () => {
  assert.deepEqual(selectShardItems([], 0, 4), []);
  const tests = Array.from({ length: 53 }, (_, i) => `test-${String(i).padStart(2, '0')}.test.ts`);
  const reconstructed: string[] = [];
  for (let s = 0; s < 6; s += 1) {
    const partA = selectShardItems(tests, s, 6, { seed: 'pr-123' });
    const partB = selectShardItems(tests, s, 6, { seed: 'pr-123' });
    assert.deepEqual(partA, partB, 'sharding must be deterministic for the same seed');
    reconstructed.push(...partA);
  }
  assert.equal(reconstructed.length, tests.length);
  assert.deepEqual(reconstructed.toSorted(), tests.toSorted());
});

test('deriveCoprimeMultiplier and bounds checks reject invalid inputs', () => {
  for (const n of [1, 2, 6, 15, 30, 210, 2310]) {
    const a = deriveCoprimeMultiplier(n, 'check');
    assert.equal(gcd(a, n), 1);
  }
  assert.throws(() => createBijectiveShardPlan(0, 2), RangeError);
  assert.throws(() => createBijectiveShardPlan(10, 0), RangeError);
  const plan = createBijectiveShardPlan(10, 3);
  assert.throws(() => rankOf(plan, 10), RangeError);
  assert.throws(() => rankOf(plan, -1), RangeError);
  assert.throws(() => unrankOf(plan, 10), RangeError);
  assert.throws(() => shardSize(plan, 3), RangeError);
  assert.throws(() => shardItemAt(plan, 0, 4), RangeError);
});
