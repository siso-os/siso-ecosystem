import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeTmp, put } from '../../test-support/support.ts';
import { mapProofWriters, type Feature } from './prove-anti-forge.ts';
import { deriveFeatures } from './proof-features.ts';

test('the witness registry covers standalone verifier files and preserves their command order', t => {
  const repo = makeTmp(t, 'derive-witness');
  const verifier = 'node   --test  ./test/a.test.ts test/b.test.ts';
  put(repo, {
    'feature-map.json': { version: 2, features: [{ id: 'demo.feature', paths: ['src/**', 'test/a.test.ts'], verifier, planted: ['matched', 'wrong'] }] },
    'mutants.json': { mutants: ['matched', 'wrong'].map(id => ({
      id, file: 'src/add.ts', search: 'a + b', replace: 'a - b', test: id === 'matched' ? verifier : 'node --test test/other.test.ts',
    })) },
  });
  assert.deepEqual(deriveFeatures(repo), [{
    id: 'demo.feature', paths: ['src/**', 'test/a.test.ts', 'test/b.test.ts'], verifier: ['node', '--test', './test/a.test.ts', 'test/b.test.ts'],
    planted: [{ id: 'matched', file: 'src/add.ts', from: 'a + b', to: 'a - b' }],
  }]);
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
