// The bugs the hand-written copies had, each through the caller that had it. Written red against the copies, then the
// copies were replaced by writeFileWhole.
import assert from 'node:assert/strict';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { saveBaseline } from '../docgc/index.ts';
import { writeAtomic } from '../fix/index.ts';
import { heal } from '../healer/index.ts';
import { writeInside } from '../kit/index.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'write-callers-')));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const fresh = (): string => {
  const dir = join(root, `d${String(n++)}`);
  mkdirSync(dir);
  return dir;
};
const mode = (p: string): number => statSync(p).mode & 0o7777;

test('healer: a healed script keeps its executable bit, and no temp is left beside it', () => {
  const dir = fresh(), file = join(dir, 'tool.ts');
  writeFileSync(file, 'export const a = 1\n');
  chmodSync(file, 0o755);
  const r = heal(file, { write: true, fixers: [{ id: 'append', fix: (s) => `${s}export const b = 2\n` }] });
  assert.equal(r.status, 'fixed');
  assert.match(readFileSync(file, 'utf8'), /b = 2/);
  assert.equal(mode(file), 0o755);
  assert.deepEqual(readdirSync(dir), ['tool.ts']);
});

test('kit writeInside: keeps the mode, and never takes over a temp of the old fixed name', () => {
  const dir = fresh();
  writeFileSync(join(dir, 'run.sh'), 'old');
  chmodSync(join(dir, 'run.sh'), 0o750);
  writeFileSync(join(dir, 'run.sh.sync-tmp'), 'another sync in flight');
  writeInside(dir, 'run.sh', 'new');
  assert.equal(readFileSync(join(dir, 'run.sh'), 'utf8'), 'new');
  assert.equal(mode(join(dir, 'run.sh')), 0o750);
  assert.equal(readFileSync(join(dir, 'run.sh.sync-tmp'), 'utf8'), 'another sync in flight');
  assert.throws(() => writeInside(dir, '../escape', 'x'), /outside the repo/);
});

test('docgc saveBaseline: a baseline that is a symlink stays a link, and the file it points to is rewritten', () => {
  const dir = fresh();
  writeFileSync(join(dir, 'shared-baseline.json'), '{}');
  symlinkSync('shared-baseline.json', join(dir, 'baseline.json'));
  saveBaseline(join(dir, 'baseline.json'), []);
  assert.ok(lstatSync(join(dir, 'baseline.json')).isSymbolicLink());
  assert.match(readFileSync(join(dir, 'shared-baseline.json'), 'utf8'), /"entries": \[\]/);
});

test('fix writeAtomic: keeps its own rules (a changed source or a symlink is refused) and leaves no temp', () => {
  const dir = fresh(), file = join(dir, 'a.ts');
  writeFileSync(file, 'one');
  chmodSync(file, 0o700);
  writeAtomic(file, 'one', 'two');
  assert.equal(readFileSync(file, 'utf8'), 'two');
  assert.equal(mode(file), 0o700);
  assert.throws(() => writeAtomic(file, 'one', 'three'), /source changed since it was planned/);
  symlinkSync('a.ts', join(dir, 'link.ts'));
  assert.throws(() => writeAtomic(join(dir, 'link.ts'), 'two', 'four'), /source changed since it was planned/);
  assert.equal(readFileSync(file, 'utf8'), 'two');
  assert.deepEqual(readdirSync(dir).toSorted(), ['a.ts', 'link.ts']);
});
