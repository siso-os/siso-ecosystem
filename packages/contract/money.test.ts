import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_CENTS, must, parseCents } from './parse.ts';
import { addCents, splitCents, subCents, sumCents } from './money.ts';
import { forAll, gen } from '../dst/property.ts';
import type { Cents } from './brand.ts';
import type { SeededRng } from '../dst/rng.ts';

const cents = (value: number): Cents => must(parseCents(value));
const anyCents = (lo: number, hi: number) => (rng: SeededRng) => cents(rng.int(lo, hi));

const pair = (rng: SeededRng) => [anyCents(-1e9, 1e9)(rng), anyCents(-1e9, 1e9)(rng)] as const;
const input = (rng: SeededRng) => ({
  total: anyCents(0, 1e9)(rng),
  weights: Array.from({ length: rng.int(1, 6) }, () => rng.int(0, 10_000)).map((w, i) => (i === 0 ? w + 1 : w)),
});

describe('money laws (property-based, seeded)', () => {
  it('parseCents accepts every safe integer in range and rejects every non-integer', () => {
    forAll(gen.int(-MAX_CENTS, MAX_CENTS), (n) => parseCents(n).ok, { runs: 2000, seed: 1 });
    forAll(gen.float(1e6), (x) => Number.isInteger(x) || !parseCents(x).ok, { runs: 2000, seed: 2 });
  });

  it('add and sub are inverse and add commutes', () => {
    forAll(pair, ([a, b]) => subCents(addCents(a, b), b) === a && addCents(a, b) === addCents(b, a), { runs: 2000, seed: 3 });
  });

  it('splitCents always sums back to the total and never goes negative for positive totals', () => {
    forAll(input, ({ total, weights }) => {
      const parts = splitCents(total, weights);
      return parts.length === weights.length && sumCents(parts) === total && parts.every((p) => p >= 0 && Number.isInteger(p));
    }, { runs: 3000, seed: 4 });
  });

  it('splitCents handles a negative total (refund) symmetrically', () => {
    assert.deepEqual(splitCents(cents(-100), [1, 1, 1]), [-34, -33, -33]);
    assert.deepEqual(splitCents(cents(100), [1, 1, 1]), [34, 33, 33]);
  });

  it('keeps the residual cent with the largest weight even when the product loses precision as a number', () => {
    const total = MAX_CENTS - 3;
    const weights = [3334, 6666];
    assert.deepEqual(splitCents(cents(total), weights), [33_339_999_999_998, 66_659_999_999_999]);
    assert.deepEqual(splitCents(cents(-total), weights), [-33_339_999_999_998, -66_659_999_999_999]);
  });

  it('uses the exact sum of individually valid weights', () => {
    const high = Number.MAX_SAFE_INTEGER;
    assert.deepEqual(splitCents(cents(2), [high - 1, high]), [0, 2]);
  });

  it('rejects an all-zero split before dividing and allows individual zero weights', () => {
    assert.throws(() => splitCents(cents(1), [0, 0]), /weights sum to more than zero/);
    assert.deepEqual(splitCents(cents(1), [0, 1]), [0, 1]);
  });

  it('arithmetic past MAX_CENTS is an invariant failure, not a float', () => {
    assert.throws(() => addCents(cents(MAX_CENTS), cents(1)), /exceeds/);
  });
});
