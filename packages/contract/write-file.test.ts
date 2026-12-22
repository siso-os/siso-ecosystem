import assert from 'node:assert/strict';
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { linkTarget, writeFileWhole } from './write-file.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'write-file-')));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const fresh = (): string => {
  const dir = join(root, `d${String(n++)}`);
  mkdirSync(dir);
  return dir;
};
const mode = (p: string): number => statSync(p).mode & 0o7777;

test('a new file gets the bytes and the mode a plain write would give it; nothing else is left in the directory', () => {
  const dir = fresh(), file = join(dir, 'a.txt');
  writeFileWhole(file, 'one');
  writeFileSync(join(dir, 'plain.txt'), 'x');
  assert.equal(readFileSync(file, 'utf8'), 'one');
  assert.equal(mode(file), mode(join(dir, 'plain.txt')));
  assert.deepEqual(readdirSync(dir).toSorted(), ['a.txt', 'plain.txt']);
  writeFileWhole(file, new TextEncoder().encode('two'));
  assert.equal(readFileSync(file, 'utf8'), 'two', 'bytes as well as text');
});

test('a replaced file keeps its mode, executable bit included; an explicit mode wins', () => {
  const dir = fresh(), file = join(dir, 'run.sh');
  writeFileSync(file, '#!/bin/sh\n');
  chmodSync(file, 0o750);
  writeFileWhole(file, '#!/bin/sh\necho hi\n');
  assert.equal(mode(file), 0o750);
  writeFileWhole(file, 'x', { mode: 0o600 });
  assert.equal(mode(file), 0o600);
});

test('a write through a symlink replaces the file it points to and keeps the link', () => {
  const dir = fresh(), real = join(dir, 'real.json'), link = join(dir, 'link.json');
  writeFileSync(real, 'old');
  chmodSync(real, 0o640);
  symlinkSync('real.json', link);
  writeFileWhole(link, 'new');
  assert.ok(lstatSync(link).isSymbolicLink(), 'the link is still a link');
  assert.equal(readlinkSync(link), 'real.json');
  assert.equal(readFileSync(real, 'utf8'), 'new');
  assert.equal(mode(real), 0o640);
});

test('follow: false replaces the link itself with a file and leaves its old target alone', () => {
  const dir = fresh(), real = join(dir, 'real.json'), link = join(dir, 'link.json');
  writeFileSync(real, 'old');
  symlinkSync('real.json', link);
  writeFileWhole(link, 'new', { follow: false });
  assert.ok(lstatSync(link).isFile(), 'the link became a plain file');
  assert.equal(readFileSync(link, 'utf8'), 'new');
  assert.equal(readFileSync(real, 'utf8'), 'old');
});

test('a chain of links is followed to its end, and a dangling link creates the file it names', () => {
  const dir = fresh();
  symlinkSync('b', join(dir, 'a'));
  symlinkSync('c', join(dir, 'b'));
  writeFileWhole(join(dir, 'a'), 'end');
  assert.equal(readFileSync(join(dir, 'c'), 'utf8'), 'end');
  assert.ok(lstatSync(join(dir, 'b')).isSymbolicLink());
});

test("planted: link -> dirLink/../target follows dirLink before '..', as the kernel does", () => {
  const dir = fresh();
  mkdirSync(join(dir, 'real', 'nested'), { recursive: true });
  symlinkSync(join(dir, 'real', 'nested'), join(dir, 'dirLink'));
  symlinkSync('dirLink/../target', join(dir, 'linkA'));
  assert.equal(linkTarget(join(dir, 'linkA')), join(dir, 'real', 'target'), 'not <dir>/target, which trimming the text would give');
  writeFileWhole(join(dir, 'linkA'), 'k');
  assert.equal(readFileSync(join(dir, 'real', 'target'), 'utf8'), 'k');
  assert.equal(linkTarget(`${dir}/dirLink/../x`), join(dir, 'real', 'x'), 'the path itself is read the same way');
});

test('planted: a cycle of links is refused, not followed forever', () => {
  const dir = fresh();
  symlinkSync('y', join(dir, 'x'));
  symlinkSync('x', join(dir, 'y'));
  assert.throws(() => writeFileWhole(join(dir, 'x'), 'z'), { code: 'ELOOP' });
  assert.deepEqual(readdirSync(dir).toSorted(), ['x', 'y']);
});

test('planted: a failure before the rename leaves the target as it was and no temp behind', () => {
  const dir = fresh(), file = join(dir, 'keep.txt');
  writeFileSync(file, 'old');
  assert.throws(() => writeFileWhole(file, 'new', { beforeRename: () => { throw new Error('changed under us'); } }), /changed under us/);
  assert.equal(readFileSync(file, 'utf8'), 'old');
  assert.deepEqual(readdirSync(dir), ['keep.txt']);
});

test('planted: a rename that fails (the target is a directory) leaves no temp behind', () => {
  const dir = fresh();
  mkdirSync(join(dir, 'taken'));
  assert.throws(() => writeFileWhole(join(dir, 'taken'), 'x'));
  assert.deepEqual(readdirSync(dir), ['taken']);
});

test('planted: the temp name is unique beside the target, so a stray or concurrent temp is never reused or clobbered', () => {
  const dir = fresh(), file = join(dir, 'f.json');
  const strays = [`f.json.${String(process.pid)}.tmp`, 'f.json.tmp', '.f.json.tmp', 'f.json.sync-tmp'];
  for (const s of strays) writeFileSync(join(dir, s), 'someone else');
  const seen: string[] = [];
  const spy = (): void => { seen.push(...readdirSync(dir).filter((f) => !strays.includes(f) && f !== 'f.json')); };
  writeFileWhole(file, '1', { beforeRename: spy });
  writeFileWhole(file, '2', { beforeRename: spy });
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0], seen[1]);
  for (const t of seen) assert.match(t, /^\.f\.json\.[0-9a-f]{12}\.tmp$/);
  for (const s of strays) assert.equal(readFileSync(join(dir, s), 'utf8'), 'someone else');
});

test('mkdir creates the directory; without it a missing directory throws and nothing is created', () => {
  const dir = fresh();
  assert.throws(() => writeFileWhole(join(dir, 'no', 'f'), 'x'), { code: 'ENOENT' });
  assert.deepEqual(readdirSync(dir), []);
  writeFileWhole(join(dir, 'no', 'such', 'f'), 'x', { mkdir: true });
  assert.equal(readFileSync(join(dir, 'no', 'such', 'f'), 'utf8'), 'x');
});

test('fsync writes the same bytes and leaves nothing else behind', () => {
  const dir = fresh(), file = join(dir, 'ledger.json');
  writeFileWhole(file, '{"a":1}\n', { fsync: true });
  assert.equal(readFileSync(file, 'utf8'), '{"a":1}\n');
  assert.deepEqual(readdirSync(dir), ['ledger.json']);
});

test('a file that is not a link is its own target; a missing path resolves through its real directory', () => {
  const dir = fresh();
  writeFileSync(join(dir, 'plain'), '');
  assert.equal(linkTarget(join(dir, 'plain')), join(dir, 'plain'));
  assert.equal(linkTarget(join(dir, 'none')), join(dir, 'none'));
  assert.equal(linkTarget(join(dir, 'missing-dir', 'f')), join(dir, 'missing-dir', 'f'));
});
