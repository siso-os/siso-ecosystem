import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KIT_ROOT, makeTmp, put, runTs } from '../../../test-support/support.ts';
import { isRecord, parseFeatureMap, readJsonFile } from '../../contract/contract.api.ts';
import { join } from 'node:path';
import { childMs, costsOf, PROOF_COSTS, proveCosts } from './prove-cost.ts';

test('proveCosts: the committed cost is the weight; a bad cost or none weighs the median of the known ones', (t) => {
  const d = makeTmp(t);
  put(d, { [PROOF_COSTS]: { a: 100, b: 300, c: 9000, d: 'slow', e: -5 } });
  const cost = proveCosts(d, ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(['a', 'b', 'c', 'd', 'e', 'f'].map(cost), [100, 300, 9000, 300, 300, 300]);
  assert.equal(proveCosts(d, ['x'])('x'), 1, 'nothing known: every feature weighs the same');
  assert.equal(proveCosts(makeTmp(t), ['a'])('a'), 1, 'no table at all');
  assert.ok(proveCosts(KIT_ROOT, ['deploy.pull-deploy'])('deploy.pull-deploy') > 1000, "the kit's own table is read");
});

test('costsOf: what was measured now counts, the rest keeps its weight; what is gone from the map leaves, and nothing is free', () => {
  const costs = costsOf(new Map([['b', 5260], ['a', 1010], ['gone', 7], ['tiny', 3]]), ['b', 'tiny', 'a', 'old'], () => 740);
  assert.deepEqual(Object.entries(costs), [['a', 1000], ['b', 5300], ['old', 700], ['tiny', 100]]);
});

test('childMs reads what the children used, whatever the program is called', () => {
  const line = (name: string): string => `77 (${name}) S 1 77 77 0 -1 4194304 10 20 0 0 1111 2222 340 56 20 0 11 0 1 2 3`;
  assert.deepEqual(['node', 'a (b) c) d'].map((name) => childMs(line(name))), [3960, 3960]);
});

test('siso-proof-costs proves the features it is asked for and writes what each used; one it cannot prove leaves the table alone', (t) => {
  const d = makeTmp(t), table = join(d, PROOF_COSTS);
  const write = (...a: string[]) => runTs('packages/truth/bin/siso-proof-costs.ts', ['--repo', d, ...a]);
  const feature = (id: string, planted: string) => (
    { id, module: 'm', kind: 'flow', title: id, harm: 2, paths: ['a.ts'], verifier: 'node --test a.test.ts', planted: [planted] });
  const mistake = (id: string, replace: string) => (
    { id, invariant: 'm.i', file: 'a.ts', search: 'a = 1', replace, test: 'node --test a.test.ts', tier: 'unit' }
  );
  put(d, { 'feature-map.json': { version: 2, features: [feature('m.good', 'M1'), feature('m.lives', 'M2')] }, [PROOF_COSTS]: { 'm.lives': 700 },
    'INVARIANTS.json': { invariants: [{ id: 'm.i', module: 'm', statement: 'a is 1', harm: 2, door: { kind: 'contract', ref: 'x' } }] },
    'mutants.json': { mutants: [mistake('M1', 'a = 2'), mistake('M2', 'a = 1.0')] }, 'a.ts': 'export const a = 1;\n',
    'a.test.ts': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { a } from './a.ts';\n"
      + "test('a', () => { assert.equal(a, 1); });\n" });
  const none = write('m.nope');
  assert.deepEqual([none.status, none.stderr], [2, 'siso-proof-costs: no such feature: m.nope\n']);
  const good = write('m.good');
  if (process.platform !== 'linux') { assert.match(good.stderr, /needs Linux/); assert.equal(good.status, 2); return; }
  assert.equal(good.status, 0, good.stderr);
  const now = readJsonFile(table);
  assert.ok(isRecord(now) && Number(now['m.good']) >= 200 && Number(now['m.good']) < 60_000 && now['m.lives'] === 700, JSON.stringify(now));
  const lives = write();
  assert.equal(lives.status, 1);
  assert.match(lives.stderr, /siso-proof-costs: m\.lives was not proven\n$/);
  assert.deepEqual(readJsonFile(table), now);
});

test('every feature of the map has a cost of its own', () => {
  const map = parseFeatureMap(readJsonFile(join(KIT_ROOT, 'feature-map.json'))), costs = readJsonFile(join(KIT_ROOT, PROOF_COSTS));
  assert.ok(map.ok && isRecord(costs));
  const ids = map.value.features.map((f) => f.id), known = new Set(Object.keys(costs));
  // Three may be new since the table was measured; with more the shares are cut blind.
  const without = ids.filter((id) => !known.has(id));
  assert.ok(without.length <= 3, `no cost for ${without.join(', ')}: npm run proof-costs (its file says how)`);
});
