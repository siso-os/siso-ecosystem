// Verifies bin/siso-new.ts and bin/siso.ts handle both a full checkout and a runtime checkout without packs/.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const ROOT = join(import.meta.dirname, '..');
const MISSING_NEW =
  'siso-new: packs/business-starter is not present in this checkout'
  + ' (the kit runtime tarball excludes packs/; run from a full siso-ecosystem checkout)\n';
const MISSING_STORE =
  'siso store: packs/business-starter is not present in this checkout'
  + ' (the kit runtime tarball excludes packs/; run from a full siso-ecosystem checkout)\n';

function run(script: string, args: readonly string[]) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, TZ: 'UTC' },
  });
}

test('siso-new and siso store refuse plainly when packs/business-starter is absent', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-no-pack-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'bin'), { recursive: true });
  copyFileSync(join(ROOT, 'bin/siso-new.ts'), join(dir, 'bin/siso-new.ts'));
  copyFileSync(join(ROOT, 'bin/siso.ts'), join(dir, 'bin/siso.ts'));

  const newRes = run(join(dir, 'bin/siso-new.ts'), ['cafe-demo', '--pack', 'cafe-ops', '--out-dir', join(dir, 'out')]);
  assert.equal(newRes.status, 2);
  assert.equal(newRes.stderr, MISSING_NEW);

  const storeRes = run(join(dir, 'bin/siso.ts'), ['store', 'verify']);
  assert.equal(storeRes.status, 2);
  assert.equal(storeRes.stderr, MISSING_STORE);
});

test('siso-new refuses a missing --packs-dir and siso store verify passes from a full checkout', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-pack-dir-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missingDir = join(dir, 'no-such-packs');

  const newRes = run(join(ROOT, 'bin/siso-new.ts'), [
    'cafe-demo', '--pack', 'cafe-ops', '--packs-dir', missingDir, '--out-dir', join(dir, 'out'),
  ]);
  assert.equal(newRes.status, 2);
  assert.equal(newRes.stderr, `siso-new: packs directory not found: ${missingDir}\n`);

  const storeRes = run(join(ROOT, 'bin/siso.ts'), ['store', 'verify']);
  assert.equal(storeRes.status, 0);
  assert.match(storeRes.stdout, /^PASS siso store verify: \d+ block\(s\), 0 finding\(s\)\n$/);
});
