import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('SCAR-4 repository hygiene rejects an uppercase ADR amendment and accepts the corrected filename', t => {
  const root = mkdtempSync(join(tmpdir(), 'bedrock-adr-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['test', 'docs/adr', 'docs/flywheel', 'docs/receipts']) mkdirSync(join(root, dir), { recursive: true });
  for (const name of ['bin', 'packages', '.gitignore']) symlinkSync(join(process.cwd(), name), join(root, name));
  const guard = join(root, 'test/repo.test.ts');
  copyFileSync('test/repo.test.ts', guard);
  const env = { ...process.env };
  delete env['NODE_TEST_CONTEXT'];
  const check = () => spawnSync(process.execPath, ['--test', '--test-name-pattern=^generated output', guard], { encoding: 'utf8', env });
  const name = (fixture: string) => readFileSync(join(import.meta.dirname, fixture), 'utf8').trim();
  const bad = name('bad.txt');
  const file = join(root, 'docs/adr', bad);
  writeFileSync(file, '# Amendment\n');
  const red = check();
  assert.equal(red.status, 1);
  assert.ok(red.stdout.includes(bad));
  renameSync(file, join(root, 'docs/adr', name('good.txt')));
  assert.equal(check().status, 0);
});
