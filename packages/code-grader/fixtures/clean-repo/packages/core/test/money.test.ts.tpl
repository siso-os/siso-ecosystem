// Money properties over 1000 seeds, plus the boundaries: past 2^53 and negative minor amounts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addMinor, splitMinor, sumMinor } from '../index.ts';

test('splitting conserves the amount for every seed', () => {
  for (let seed = 0; seed < 1000; seed += 1) {
    const whole = BigInt((seed * 7919) % 100_000);
    const parts = 1 + (seed % 9);
    assert.equal(splitMinor(whole, parts).reduce(addMinor, 0n), whole);
  }
});

test('BigInt amounts past 2 ** 53 stay exact', () => {
  const big = BigInt(Number.MAX_SAFE_INTEGER) + 2n;
  assert.equal(addMinor(big, 1n) - big, 1n);
});

test('negative minor amounts add like any other', () => {
  assert.equal(addMinor(-150n, 100n), -50n);
  assert.equal(sumMinor([]), 0n);
});
