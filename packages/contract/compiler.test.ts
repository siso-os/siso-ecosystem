import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { NATIVE_TSC, nativeTsc } from './contract.api.ts';

const PREVIEW = 'node_modules/.bin/tsgo';
function repo(t: TestContext, ...files: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'siso-compiler-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), '');
  }
  return dir;
}

test('a moved repo gives TypeScript 7 at its own path, and one that has not moved still gives its tsgo', (t) => {
  const moved = repo(t, NATIVE_TSC, 'node_modules/.bin/tsc'), unmoved = repo(t, PREVIEW, 'node_modules/.bin/tsc');
  assert.equal(nativeTsc(moved), join(moved, NATIVE_TSC));
  assert.equal(nativeTsc(unmoved), join(unmoved, PREVIEW));
});

test('a repo\'s own compiler wins over a later root\'s, and a repo with neither gives the later one', (t) => {
  const kit = repo(t, NATIVE_TSC), unmoved = repo(t, PREVIEW), bare = repo(t, 'node_modules/.bin/tsc');
  assert.equal(nativeTsc(unmoved, kit), join(unmoved, PREVIEW));
  assert.equal(nativeTsc(bare, kit), join(kit, NATIVE_TSC));
  assert.equal(nativeTsc(bare), null);
  assert.equal(nativeTsc(), null);
});
