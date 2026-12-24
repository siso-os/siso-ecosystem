import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KIT_ROOT, makeTmp, put, runTs } from '../../../test-support/support.ts';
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

test('siso-proof-costs writes the table from whole landings only: a landing without one feature is refused and changes nothing', (t) => {
  const d = makeTmp(t), table = join(d, PROOF_COSTS);
  const write = (...a: string[]) => runTs('packages/truth/bin/siso-proof-costs.ts', ['--repo', d, ...a]);
  const feature = (id: string) => ({ id, module: 'm', kind: 'flow', title: id, harm: 2, paths: ['a.ts'], verifier: 'node --test a.test.ts', planted: ['M'] });
  const receipt = (id: string, ms: number) => ({
    schema: 'siso.feature-receipt/2', feature: id, verifier: 'node --test a.test.ts', ms,
    inputs: { sha256: 'a'.repeat(64), files: 1 }, runs: [1, 2].map(() => ({ exit: 0, harnessOk: true, tests: 1 })), planted: { mutants: ['M'], killed: ['M'] },
  });
  put(d, { 'feature-map.json': { version: 2, features: [feature('m.b'), feature('m.a')] }, [PROOF_COSTS]: { 'm.a': 1 },
    'one/share-1/a.json': receipt('m.a', 1000), 'one/share-2/b.json': receipt('m.b', 4000), 'one/share-2/log.txt': 'no receipt',
    'two/a.json': receipt('m.a', 3000), 'two/b.json': receipt('m.b', 9000), 'short/a.json': receipt('m.a', 1), 'short/other.json': { schema: 'else' } });
  assert.equal(write().status, 2);
  const short = write(join(d, 'one'), join(d, 'short'));
  assert.deepEqual([short.status, short.stderr.trim(), readJsonFile(table)], [1, `${join(d, 'short')}: no receipt for m.b`, { 'm.a': 1 }]);
  const both = write(join(d, 'one'), join(d, 'two'));
  assert.deepEqual([both.status, both.stdout], [0, '2 features, 5 s of work, from 2 landings\n'], both.stderr);
  assert.deepEqual(readJsonFile(table), { 'm.a': 1000, 'm.b': 4000 });
});

test('every feature of the map has a cost of its own', () => {
  const map = parseFeatureMap(readJsonFile(join(KIT_ROOT, 'feature-map.json'))), costs = readJsonFile(join(KIT_ROOT, PROOF_COSTS));
  assert.ok(map.ok && isRecord(costs));
  const ids = map.value.features.map((f) => f.id), known = new Set(Object.keys(costs));
  // Three may be new since the last landing that was counted; with more the shares are cut blind.
  const without = ids.filter((id) => !known.has(id));
  assert.ok(without.length <= 3, `no cost for ${without.join(', ')}: npm run proof-costs (its file says how)`);
});
