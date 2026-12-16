// Every simulated seed holds all five invariants.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SEEDS, runSeeds } from '../index.ts';

test('all seeds pass', () => {
  for (let seed = 0; seed < SEEDS; seed += 250) assert.equal(runSeeds(seed).failed, 0);
  assert.deepEqual(runSeeds(SEEDS), { passed: SEEDS, failed: 0 });
});
