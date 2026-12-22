import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KIT_ROOT, makeTmp, put } from '../../../test-support/support.ts';
import { PROOF_COSTS, proofShards, proveCosts } from './prove-cost.ts';

test('proveCosts: the committed cost is the weight; a bad cost or none weighs the median of the known ones', (t) => {
  const d = makeTmp(t);
  put(d, { [PROOF_COSTS]: { a: 100, b: 300, c: 9000, d: 'slow', e: -5 } });
  const cost = proveCosts(d, ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(['a', 'b', 'c', 'd', 'e', 'f'].map(cost), [100, 300, 9000, 300, 300, 300]);
  assert.equal(proveCosts(d, ['x'])('x'), 1, 'nothing known: every feature weighs the same');
  assert.equal(proveCosts(makeTmp(t), ['a'])('a'), 1, 'no table at all');
  assert.ok(proveCosts(KIT_ROOT, ['deploy.pull-deploy'])('deploy.pull-deploy') > 1000, "the kit's own table is read");
});

test('proofShards: no runner for nothing, one per 200 s of proofs, never more than the features or 8', () => {
  assert.deepEqual(proofShards([]), []);
  assert.deepEqual(proofShards([0]), ['1/1']);
  assert.deepEqual(proofShards([100_000, 100_000]), ['1/1'], 'exactly one share');
  assert.deepEqual(proofShards([100_000, 100_001]), ['1/2', '2/2'], 'just over it');
  assert.deepEqual(proofShards([900_000]), ['1/1'], 'one feature cannot be split');
  assert.equal(proofShards(Array.from({ length: 80 }, () => 60_000)).length, 8);
});
