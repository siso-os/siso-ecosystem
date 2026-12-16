// Fuzz: random junk around the status words never changes the result.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseStatus } from '../index.ts';

test('junk tokens are ignored for every seed', () => {
  for (let seed = 0; seed < 300; seed += 1) {
    const junk = `x${seed} y${seed % 17}`;
    assert.equal(parseStatus(`${junk} stale ${junk}`), 'stale');
    assert.equal(parseStatus(junk), 'live');
  }
});
