// Conservation: the sum of the split parts is the whole, in minor units, for awkward divisors.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addMinor, splitMinor } from '../index.ts';

test('the parts of an amount always sum back to it', () => {
  for (const [whole, parts] of [[100n, 3], [1n, 7], [999_999n, 13]] as const) {
    const xs = splitMinor(whole, parts);
    assert.equal(xs.reduce(addMinor, 0n), whole);
    assert.equal(xs.length, parts);
  }
});
