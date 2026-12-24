import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { makeTmp, put } from '../../test-support/support.ts';
import { check, mapProofWriters, RECEIPT_DIR, SCHEMA, testsWitness, treeOf, witnessOf, type Feature } from './prove-anti-forge.ts';
import { runsTest } from '../contract/contract.api.ts';
import { deriveFeatures } from './proof-features.ts';

test('the witness registry covers standalone verifier files and preserves their command order', t => {
  const repo = makeTmp(t, 'derive-witness');
  const verifier = 'node --test ./test/a.test.ts test/b.test.ts';
  // One of the verifier's own files is enough to catch a mistake; a file it does not run is not, nor beside one that it does.
  const tests = { matched: verifier, 'one-file': 'node --test test/b.test.ts', wrong: 'node --test test/other.test.ts',
    part: 'node --test test/b.test.ts test/other.test.ts' };
  put(repo, {
    'feature-map.json': { version: 2, features: [{ id: 'demo.feature', paths: ['src/**', 'test/a.test.ts'], verifier,
      planted: ['matched', 'one-file', 'wrong', 'part'] }] },
    'mutants.json': { mutants: Object.entries(tests).map(([id, cmd]) => ({ id, file: 'src/add.ts', search: 'a + b', replace: 'a - b', test: cmd })) },
  });
  assert.deepEqual(deriveFeatures(repo), [{
    id: 'demo.feature', paths: ['src/**', 'test/a.test.ts', 'test/b.test.ts'], verifier: ['node', '--test', './test/a.test.ts', 'test/b.test.ts'],
    planted: ['matched', 'one-file'].map((id) => ({ id, file: 'src/add.ts', from: 'a + b', to: 'a - b' })),
  }]);
  assert.equal(runsTest('node   --test  ./a.test.ts', 'node   --test  ./a.test.ts'), true, 'the same command, however it is written');
  for (const none of [undefined, 7, '', 'node --test', 'npm test']) assert.equal(runsTest(verifier, none), false, String(none));
});

test('mint and live signing isolate repository inventory checks before concurrent receipt writes', async () => {
  const feature = (): Feature => ({ id: 'math.add', paths: ['src/add.ts'], verifier: ['node', '--test', 'test/math.test.ts'], planted: [] });
  const inventory = { ...feature(), id: 'inventory', verifier: ['node', '--test', 'test/siso-kb.test.ts'] };
  const other = { ...feature(), id: 'other' };
  const jobs = [feature(), inventory, other];
  for (const batch of [jobs, jobs.map(f => ({ f }))]) {
    let inventoryComplete = false;
    const results = await mapProofWriters<Feature | { f: Feature }, string>(batch, 2, async item => {
      const f = 'f' in item ? item.f : item;
      if (f.id === 'inventory') { await Promise.resolve(); inventoryComplete = true; }
      else assert.ok(inventoryComplete, 'writing a sibling receipt would invalidate the status snapshot');
      return f.id;
    });
    assert.deepEqual(results, ['inventory', 'math.add', 'other']);
  }
});

test('SCAR-005: re-hashed receipt with stale witness is rejected offline', t => {
  const repo = makeTmp(t, 'scar-005-witness');
  const tap = [
    'TAP version 13',
    'ok 1 - adds',
    '# tests 1',
    '# suites 0',
    '# pass 1',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '',
  ].join('\n');
  const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
  const summary = { tests: 1, suites: 0, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
  const f: Feature = {
    id: 'math.add',
    paths: ['src/add.ts'],
    verifier: ['node', '--test', 'src/add.test.ts'],
    planted: [{ id: 'p1', file: 'src/add.ts', from: 'a + b', to: 'a - b' }],
  };
  put(repo, {
    'src/add.ts': 'export const add = (a: number, b: number): number => a + b;\n',
    [`${RECEIPT_DIR}/${f.id}/run-1.tap`]: tap,
    [`${RECEIPT_DIR}/${f.id}/run-2.tap`]: tap,
    [`${RECEIPT_DIR}/${f.id}/planted-p1.tap`]: tap,
  });
  const base = {
    schema: SCHEMA,
    feature: f.id,
    verifier: f.verifier,
    tree: treeOf(repo, f.paths),
    runs: [1, 2].map(() => ({ exit: 0, outputSha256: sha(tap), summary, testsSha256: testsWitness(tap) })),
    planted: [{ id: 'p1', killed: true, exit: 1, outputSha256: sha(tap) }],
    node: process.version,
  };
  const valid = { ...base, witness: witnessOf(base), sig: null, ed25519: null };
  put(repo, { [`${RECEIPT_DIR}/${f.id}.json`]: valid });
  assert.equal(check(repo, f).proven, true);

  put(repo, { 'src/add.ts': 'export const add = (a: number, b: number): number => a + b + 1;\n' });
  const forged = { ...valid, tree: treeOf(repo, f.paths) };
  put(repo, { [`${RECEIPT_DIR}/${f.id}.json`]: forged });
  const verdict = check(repo, f);
  assert.equal(verdict.proven, false);
  assert.ok(verdict.why.some((w) => w.includes('witness does not recompute')));
});
