import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KIT_ROOT, makeTmp, put } from '../../../test-support/support.ts';
import { isRecord, parseFeatureMap, readJsonFile } from '../../contract/contract.api.ts';
import { join } from 'node:path';
import { costsOf, PROOF_COSTS, proveCosts } from './prove-cost.ts';

test('proveCosts: the committed cost is the weight; a bad cost or none weighs the median of the known ones', (t) => {
  const d = makeTmp(t);
  put(d, { [PROOF_COSTS]: { a: 100, b: 300, c: 9000, d: 'slow', e: -5 } });
  const cost = proveCosts(d, ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(['a', 'b', 'c', 'd', 'e', 'f'].map(cost), [100, 300, 9000, 300, 300, 300]);
  assert.equal(proveCosts(d, ['x'])('x'), 1, 'nothing known: every feature weighs the same');
  assert.equal(proveCosts(makeTmp(t), ['a'])('a'), 1, 'no table at all');
  assert.ok(proveCosts(KIT_ROOT, ['deploy.pull-deploy'])('deploy.pull-deploy') > 1000, "the kit's own table is read");
});

test('costsOf: the middle landing decides, one slow machine does not; what is gone from the map leaves, what is new keeps its weight', () => {
  const runs = [{ b: 5000, a: 1010, gone: 7 }, { b: 90_000, a: 990 }, { b: 5260, a: 1 }].map((r) => new Map(Object.entries(r)));
  const costs = costsOf(runs, ['b', 'a', 'new'], () => 740);
  assert.deepEqual(Object.entries(costs), [['a', 1000], ['b', 5300], ['new', 700]]);
  assert.deepEqual(costsOf([new Map([['a', 3]])], ['a'], () => 1), { a: 100 }, 'nothing is free');
});

test('every feature of the map has a cost of its own', () => {
  const map = parseFeatureMap(readJsonFile(join(KIT_ROOT, 'feature-map.json'))), costs = readJsonFile(join(KIT_ROOT, PROOF_COSTS));
  assert.ok(map.ok && isRecord(costs));
  const ids = map.value.features.map((f) => f.id), known = new Set(Object.keys(costs));
  // Three may be new since the last landing that was counted; with more the shares are cut blind.
  const without = ids.filter((id) => !known.has(id));
  assert.ok(without.length <= 3, `no cost for ${without.join(', ')}: npm run proof-costs (its file says how)`);
});
