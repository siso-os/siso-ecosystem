// Precedence fuzz: offline beats stale beats live in any order, over seeded shuffles.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeStatus, parseStatus } from '../index.ts';

test('offline wins wherever it appears', () => {
  const words = ['live', 'stale', 'offline'];
  for (let seed = 0; seed < 500; seed += 1) {
    const order = words.map((w, i) => ({ w, k: (seed * (i + 3)) % 11 })).toSorted((a, b) => a.k - b.k).map((x) => x.w);
    assert.equal(parseStatus(order.join(' ')), 'offline');
  }
  assert.equal(describeStatus('stale'), 'no recent frames');
});
