// Tidying up a throwaway copy may not cost a run its verdicts: one test left a folder nobody may read, and 250 checks were lost (SCAR-037).
import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { makeTmp, put } from '../../../test-support/harness.ts';
import { removeCopy } from '../lib/fast-clone.ts';

test('a copy a test locked is still removed, and nothing a link points at is touched', (t) => {
  const outside = makeTmp(t, 'take-out-outside'), dir = makeTmp(t, 'take-out-copy');
  put(outside, { 'kept.txt': 'kept' }); put(dir, { 'locked/deep/a.txt': 'a' });
  symlinkSync(outside, join(dir, 'link'), 'dir');
  chmodSync(outside, 0o755); chmodSync(join(dir, 'locked', 'deep'), 0); chmodSync(join(dir, 'locked'), 0);
  removeCopy(dir);
  assert.equal(existsSync(dir), false);
  assert.equal(readFileSync(join(outside, 'kept.txt'), 'utf8'), 'kept'); assert.equal(statSync(outside).mode & 0o777, 0o755);
});

test('one that will not go is named and left, and nothing is thrown', (t) => {
  const dir = makeTmp(t, 'remove-copy'), said: string[] = [];
  const write = t.mock.method(process.stderr, 'write', (text: string) => { said.push(text); return true; });
  const rm = t.mock.method(fs, 'rmSync', () => { throw new Error('busy'); });
  syncBuiltinESMExports();
  try { removeCopy(dir); } finally { rm.mock.restore(); write.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(said, [`left behind: ${dir} (Error: busy)\n`]);
  assert.equal(existsSync(dir), true);
});
