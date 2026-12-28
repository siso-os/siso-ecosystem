import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { sha256 } from '../../contract/contract.api.ts';
import { openPacks } from './packs.ts';

const key = (n: number): string => String(n).padStart(64, '0');

test('packs: streaming checksum matches basename(dir) + body and rejects corrupt or moved packs fail-closed', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'v2-packs-unit-')), dir = join(root, 'bucket-a'), moved = join(root, 'bucket-b');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const packs = openPacks(dir);
  packs.add(new Map());
  assert.deepEqual(readdirSync(root), [], 'empty learned map writes no pack');
  packs.add(new Map([[key(1), { ok: true, arr: [1, 2] }], [key(2), { msg: 'line-two' }]]));
  const [name] = readdirSync(dir);
  if (!name || !name.endsWith('.pack.json')) assert.fail(`expected .pack.json file, got ${String(name)}`);
  const raw = readFileSync(join(dir, name), 'utf8');
  const body = `${key(1)} {"ok":true,"arr":[1,2]}\n${key(2)} {"msg":"line-two"}`;
  assert.equal(raw, `${sha256(basename(dir) + body)}\n${body}`);
  assert.deepEqual(openPacks(dir).get(key(1)), { ok: true, arr: [1, 2] });
  assert.deepEqual(openPacks(dir).get(key(2)), { msg: 'line-two' });

  // Moving to another directory name invalidates the checksum.
  renameSync(dir, moved);
  assert.equal(openPacks(moved).get(key(1)), null);
  renameSync(moved, dir);

  // Wrong newline position, truncated file, and valid-hash empty body fail closed.
  const bad = join(root, 'bad');
  mkdirSync(bad);
  writeFileSync(join(bad, 'short.pack.json'), `${sha256('bad').slice(0, 10)}\n${body}`);
  writeFileSync(join(bad, 'nonl.pack.json'), sha256(`bad${body}`));
  writeFileSync(join(bad, 'empty.pack.json'), `${sha256('bad')}\n`);
  writeFileSync(join(bad, 'tampered.pack.json'), `${sha256(`bad${body}`)}\n${body.replace('true', 'false')}`);
  const badPacks = openPacks(bad);
  assert.equal(badPacks.get(key(1)), null);
  assert.equal(badPacks.get(key(2)), null);
});

test('packs: compaction stops at room budget after asked keys and retains newest values across overwrites', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-packs-merge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (let n = 0; n < 16; n++) {
    const before = new Set(readdirSync(dir));
    openPacks(dir).add(new Map([[key(n), { n }]]));
    for (const f of readdirSync(dir)) if (!before.has(f)) utimesSync(join(dir, f), 2000 + n, 2000 + n);
  }
  const p = openPacks(dir, 72); // fits exactly one entry (length 72) from prior packs
  assert.deepEqual(p.get(key(2)), { n: 2 });
  p.add(new Map([[key(20), { n: 20 }]]));
  assert.equal(readdirSync(dir).length, 1);
  const after = openPacks(dir);
  assert.deepEqual(after.get(key(2)), { n: 2 });
  assert.deepEqual(after.get(key(20)), { n: 20 });
  assert.equal(after.get(key(15)), null);
  assert.equal(after.get(key(0)), null);
});
