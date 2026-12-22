// writeInside promises to write inside the repo only: `..`, a linked file and a linked folder each try to leave it.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { writeInside } from './ratchet-codemod.ts';

function folders(t: TestContext): { repo: string; outside: string } {
  const dir = mkdtempSync(join(tmpdir(), 'write-inside-')), repo = join(dir, 'repo'), outside = join(dir, 'outside');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(repo);
  mkdirSync(outside);
  return { repo, outside };
}

test('a rewritten file keeps its mode, and a temp of the old fixed name is left to its owner', (t) => {
  const { repo } = folders(t);
  writeFileSync(join(repo, 'run.sh'), 'old');
  chmodSync(join(repo, 'run.sh'), 0o750);
  writeFileSync(join(repo, 'run.sh.sync-tmp'), 'another sync in flight');
  writeInside(repo, 'run.sh', 'new');
  assert.equal(readFileSync(join(repo, 'run.sh'), 'utf8'), 'new');
  assert.equal(statSync(join(repo, 'run.sh')).mode & 0o777, 0o750);
  assert.equal(readFileSync(join(repo, 'run.sh.sync-tmp'), 'utf8'), 'another sync in flight');
});

test('planted: no path leads out of the repo', (t) => {
  const { repo, outside } = folders(t);
  for (const f of ['a.ts', 'b.ts']) writeFileSync(join(outside, f), 'theirs');
  symlinkSync(join(outside, 'a.ts'), join(repo, 'a.ts'));
  symlinkSync(outside, join(repo, 'dir'));
  assert.throws(() => writeInside(repo, '../outside/b.ts', 'new'), /outside the repo/);
  assert.throws(() => writeInside(repo, 'dir/b.ts', 'new'), /outside the repo \(linked folder\)/);
  assert.throws(() => writeInside(repo, 'dir/made/up.ts', 'new'), /\(linked folder\)/);
  writeInside(repo, 'a.ts', 'new');
  assert.equal(readFileSync(join(repo, 'a.ts'), 'utf8'), 'new', 'the link became a file of the repo');
  assert.deepEqual(readdirSync(outside).toSorted(), ['a.ts', 'b.ts'], 'no folder was made there');
  for (const f of ['a.ts', 'b.ts']) assert.equal(readFileSync(join(outside, f), 'utf8'), 'theirs', f);
});

test('a linked folder that stays in the repo still works, new folders included', (t) => {
  const { repo } = folders(t);
  mkdirSync(join(repo, 'inner'));
  symlinkSync('inner', join(repo, 'alias'));
  writeInside(repo, 'alias/new/d.ts', 'ok');
  assert.equal(readFileSync(join(repo, 'inner', 'new', 'd.ts'), 'utf8'), 'ok');
});
