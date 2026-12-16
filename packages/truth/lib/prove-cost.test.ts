import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTmp, put } from '../../../test-support/support.ts';
import { proveCosts } from './prove-cost.ts';

const receipt = (feature: string, ms?: number) => ({
  schema: 'siso.feature-receipt/2', feature, verifier: 'node --test x.test.ts', runs: [], inputs: { files: 1, sha256: 'a'.repeat(64) },
  planted: { mutants: [], killed: [] }, ...(ms === undefined ? {} : { ms }),
});

test('proveCosts: a receipt\'s ms is its weight; no ms, a bad receipt or none weighs the median of the known ones', (t) => {
  const d = makeTmp(t);
  put(d, {
    'docs/receipts/a.json': receipt('a', 100), 'docs/receipts/b.json': receipt('b', 300), 'docs/receipts/c.json': receipt('c', 9000),
    'docs/receipts/d.json': receipt('d'), 'docs/receipts/e.json': { ...receipt('e'), ms: -5 },
  });
  const cost = proveCosts(d, ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(['a', 'b', 'c', 'd', 'e', 'f'].map(cost), [100, 300, 9000, 300, 300, 300]);
  assert.equal(proveCosts(d, ['x'])('x'), 1, 'nothing known: every feature weighs the same');
});
