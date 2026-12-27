// What the test cache keeps on disk reads back the same, from a cache folder that was not there before.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { drop, lookup, store } from './cache.ts';
import { loadMemory, saveMemory } from './memory.ts';
import { openHashes, sha256 } from './state.ts';
import { listTree, treeKey, type TreeKey } from './tree-key.ts';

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

test('hashes.save skips unchanged rewrites and writes when dirty or when storeFile is missing', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hashes-dirty-')), stamps = join(root, 'cache', 'hashes.json');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fileA = join(root, 'a.ts');
  writeFileSync(fileA, 'alpha');
  const hashes = openHashes(root, stamps);
  assert.equal(hashes.file(fileA), hashes.file(fileA, statSync(fileA)));
  hashes.save();
  const past = new Date(Date.UTC(2020, 0, 1));
  utimesSync(stamps, past, past);
  hashes.save();
  assert.equal(statSync(stamps).mtimeMs, past.getTime());
  rmSync(stamps);
  assert.equal(existsSync(stamps), false);
  hashes.save();
  assert.equal(existsSync(stamps), true);
  utimesSync(stamps, past, past);
  writeFileSync(fileA, 'alpha-updated');
  hashes.file(fileA);
  hashes.save();
  assert.notEqual(statSync(stamps).mtimeMs, past.getTime());
});

test('treeKey stamp cache matches uncached hashes across same-size edits, inode swaps, and touch', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tree-key-cache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fileA = join(root, 'a.ts'), fileB = join(root, 'b.ts');
  writeFileSync(fileA, 'hello');
  writeFileSync(fileB, 'world');
  const baseTime = new Date(Date.UTC(2025, 0, 1, 0, 0, 0));
  utimesSync(fileA, baseTime, baseTime);
  utimesSync(fileB, baseTime, baseTime);
  const uncached = (): TreeKey => {
    const files = listTree(root);
    return {
      stat: sha256(files.map((f) => { const s = statSync(join(root, f)); return `${f}\0${s.size}\0${s.mtimeMs}`; }).join('\n')),
      content: sha256(files.map((f) => `${f}\0${sha256(readFileSync(join(root, f)))}`).join('\n')),
    };
  };
  const k1 = treeKey(root, null);
  assert.deepEqual(k1, uncached());
  writeFileSync(fileA, 'HELLO');
  utimesSync(fileA, baseTime, new Date(baseTime.getTime() + 10_000));
  const k2 = treeKey(root, k1);
  assert.deepEqual(k2, uncached());
  assert.notEqual(k2.stat, k1.stat);
  assert.notEqual(k2.content, k1.content);
  const swapped = join(root, 'b.ts.tmp');
  writeFileSync(swapped, 'WORLD');
  utimesSync(swapped, baseTime, baseTime);
  renameSync(swapped, fileB);
  const k3 = treeKey(root, null);
  assert.deepEqual(k3, uncached());
  assert.equal(k3.stat, k2.stat);
  assert.notEqual(k3.content, k2.content);
  utimesSync(fileA, baseTime, new Date(baseTime.getTime() + 20_000));
  const k4 = treeKey(root, k3);
  assert.deepEqual(k4, uncached());
  assert.notEqual(k4.stat, k3.stat);
  assert.equal(k4.content, k3.content);
});
