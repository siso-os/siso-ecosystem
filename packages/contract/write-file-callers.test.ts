// The bugs the hand-written copies had, each through the caller that had it. Written red against the copies, then the
// copies were replaced by writeFileWhole.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadBaseline, saveBaseline } from '../docgc/index.ts';
import { writeAtomic } from '../fix/index.ts';
import { heal } from '../healer/index.ts';
import { writeInside } from '../kit/index.ts';
import { loadMemory, saveMemory } from '../testloop/index.ts';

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

test('planted: a link in the repo to a file outside it never lets the healer or the kit write there', () => {
  const repo = fresh(), outside = fresh(), src = 'export const mine = 1\n';
  for (const f of ['a.ts', 'b.ts', 'c.ts']) writeFileSync(join(outside, f), src);
  symlinkSync(join(outside, 'a.ts'), join(repo, 'a.ts'));
  symlinkSync(join(outside, 'b.ts'), join(repo, 'b.ts'));
  symlinkSync(outside, join(repo, 'dir'));
  heal(join(repo, 'a.ts'), { write: true, fixers: [{ id: 'append', fix: (s) => `${s}export const b = 2\n` }] });
  writeInside(repo, 'b.ts', 'new');
  assert.throws(() => writeInside(repo, 'dir/c.ts', 'new'), /outside the repo \(linked folder\)/);
  assert.throws(() => writeInside(repo, 'dir/made/up.ts', 'new'), /\(linked folder\)/);
  assert.deepEqual(readdirSync(outside).toSorted(), ['a.ts', 'b.ts', 'c.ts'], 'no folder is made there either');
  for (const f of ['a.ts', 'b.ts', 'c.ts']) assert.equal(readFileSync(join(outside, f), 'utf8'), src, f);
  assert.equal(readFileSync(join(repo, 'b.ts'), 'utf8'), 'new');
  mkdirSync(join(repo, 'inner'));
  symlinkSync('inner', join(repo, 'alias'));
  writeInside(repo, 'alias/new/d.ts', 'ok');
  assert.equal(readFileSync(join(repo, 'inner', 'new', 'd.ts'), 'utf8'), 'ok', 'a linked folder inside the repo still works');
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

test('docgc and testloop read back what they wrote, into a folder that was not there', () => {
  const dir = fresh(), baseline = join(dir, 'made', 'baseline.json'), cache = join(dir, 'cache');
  saveBaseline(baseline, []);
  assert.deepEqual(loadBaseline(baseline), []);
  assert.match(readFileSync(baseline, 'utf8'), /"entries": \[\]/);
  saveMemory(cache, { timings: new Map([['b.test.ts', 7], ['a.test.ts', 5]]), untraced: new Map() });
  assert.deepEqual([...loadMemory(cache).timings], [['a.test.ts', 5], ['b.test.ts', 7]]);
  assert.deepEqual([readdirSync(join(dir, 'made')), readdirSync(cache)], [['baseline.json'], ['memory.json']]);
});

/** The temp names a source writes (or opens) itself and then renames over a target. */
const handWritten = (source: string): string[] => [...source.matchAll(/\brenameSync\(([^,\n]+),/g)].map((m) => m[1] ?? '')
  .filter((tmp) => source.includes(`writeFileSync(${tmp},`) || source.includes(`openSync(${tmp},`));

test('Bedrock keeps one writer: no other file writes a temp and renames it over the target', () => {
  assert.deepEqual(handWritten("writeFileSync(tmp, src)\nrenameSync(tmp, file)"), ['tmp'], 'the old healer copy is caught');
  assert.deepEqual(handWritten("const fd = openSync(part, 'wx'); renameSync(part, file)"), ['part']);
  assert.deepEqual(handWritten('writeFileSync(`${to}.new`, b); renameSync(`${to}.new`, to)'), ['`${to}.new`']);
  assert.deepEqual(handWritten('writeFileSync(a, b)\nrenameSync(oldDir, newDir)'), [], 'a plain write beside a folder rename is not one');
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const files = ['bin', 'packages'].flatMap((d) => readdirSync(join(root, d), { recursive: true, encoding: 'utf8' }).map((f) => join(d, f)))
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.includes('node_modules'));
  assert.ok(files.length > 200, `read ${String(files.length)} files`);
  // strip-cache.ts loads as a data: URL and cannot import; siso-ach-mutate.ts converts once the branch that holds it has landed.
  const known = ['packages/contract/write-file.ts', 'packages/testloop/strip-cache.ts', 'packages/truth/bin/siso-ach-mutate.ts'];
  assert.deepEqual(files.filter((f) => handWritten(readFileSync(join(root, f), 'utf8')).length > 0).toSorted(), known, 'call writeFileWhole instead');
});
