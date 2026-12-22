import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_GLOBS, discover } from './glob.ts';
import { shardFiles, TEST_COSTS } from './shard.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'siso-shard-'));
after(() => { rmSync(dir, { recursive: true, force: true }); });

function share(root: string, files: readonly string[], shard: string): string[] {
  const r = shardFiles(root, files, shard);
  assert.ok(r.ok, r.ok ? '' : r.error);
  return r.value;
}

test('the shares of this repo hold every test file exactly once, for any number of runners', () => {
  const files = discover(ROOT, DEFAULT_GLOBS);
  for (const n of [1, 2, 3, 5]) {
    const all = Array.from({ length: n }, (_, i) => share(ROOT, files, `${i + 1}/${n}`));
    assert.deepEqual(all.flat().toSorted(), files.toSorted(), `${n} runners`);
  }
});

test('the split does not depend on list order, and a costly file gets a runner to itself', () => {
  mkdirSync(dirname(join(dir, TEST_COSTS)), { recursive: true });
  writeFileSync(join(dir, TEST_COSTS), JSON.stringify({ 'a.test.ts': 90_000, 'b.test.ts': 'not a number' }));
  const files = ['c.test.ts', 'a.test.ts', 'b.test.ts', 'd.test.ts'];
  assert.deepEqual(share(dir, files, '1/2'), ['a.test.ts']);
  assert.deepEqual(share(dir, files.toReversed(), '2/2'), ['b.test.ts', 'c.test.ts', 'd.test.ts']);
});

test('a share that is malformed, out of range or empty is refused, never run as nothing', () => {
  for (const bad of ['', '0/3', '4/3', '1', '1/3 ', '1/65']) assert.equal(shardFiles(ROOT, ['a.test.ts'], bad).ok, false, bad);
  assert.equal(shardFiles(dir, ['a.test.ts'], '2/2').ok, false, 'one file on two runners leaves the second with nothing');
});
