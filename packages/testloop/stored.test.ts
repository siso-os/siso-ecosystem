// What the test cache keeps on disk reads back the same, from a cache folder that was not there before.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { drop, lookup, store } from './cache.ts';
import { loadMemory, saveMemory } from './memory.ts';
import { openHashes } from './state.ts';

test('a stored pass is a hit until its input changes, and its timing and file hashes read back', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stored-')), cache = join(root, 'cache'), stamps = join(cache, 'hashes.json');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'a.ts'), 'one');
  const hashes = openHashes(root, stamps);
  assert.deepEqual(lookup(cache, root, 'a.test.ts', 's', hashes), { hit: false, reason: 'never passed with this cache', entry: null });
  store(cache, root, { file: 'a.test.ts', salt: 's', mode: 'graph', inputs: [{ path: 'a.ts', kind: 'O' }], ms: 5, tests: 2 }, hashes);
  const found = lookup(cache, root, 'a.test.ts', 's', hashes);
  assert.deepEqual([found.hit, found.entry?.ms, found.entry?.tests], [true, 5, 2]);
  hashes.save();
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(stamps, 'utf8')).files), [join(root, 'a.ts')]);
  writeFileSync(join(root, 'a.ts'), 'two!');
  const stale = lookup(cache, root, 'a.test.ts', 's', openHashes(root, stamps));
  assert.deepEqual([stale.hit, stale.hit ? '' : stale.reason], [false, 'a.ts changed']);
  drop(cache, 'a.test.ts');
  assert.deepEqual(readdirSync(join(cache, 'entries')), []);
  saveMemory(cache, { timings: new Map([['b.test.ts', 7], ['a.test.ts', 5]]), untraced: new Map([['c.test.ts', 'why']]) });
  const memory = loadMemory(cache);
  assert.deepEqual([[...memory.timings], [...memory.untraced]], [[['a.test.ts', 5], ['b.test.ts', 7]], [['c.test.ts', 'why']]]);
});
