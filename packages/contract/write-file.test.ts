import assert from 'node:assert/strict';
import fs, {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { writeFileWhole } from './write-file.ts';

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

test('planted: a symlink is replaced by the new file, and the file it points to is never touched', () => {
  const dir = fresh(), outside = join(fresh(), 'theirs.json'), link = join(dir, 'link.json');
  writeFileSync(outside, 'old');
  chmodSync(outside, 0o640);
  symlinkSync(outside, link);
  writeFileWhole(link, 'new');
  assert.ok(lstatSync(link).isFile(), 'the link became a plain file');
  assert.equal(readFileSync(link, 'utf8'), 'new');
  assert.equal(mode(link), 0o640, 'with the mode its reader saw');
  assert.equal(readFileSync(outside, 'utf8'), 'old');
  symlinkSync(join(dir, 'nowhere'), join(dir, 'dangling'));
  writeFileWhole(join(dir, 'dangling'), 'new');
  assert.deepEqual(readdirSync(dir).toSorted(), ['dangling', 'link.json'], 'a link to nothing creates nothing at its end');
});

test('no file is left open, whether the write works or fails', () => {
  const dir = fresh(), open = (): number => readdirSync('/dev/fd').length, before = open();
  for (let i = 0; i < 5; i++) {
    writeFileWhole(join(dir, 'f'), 'x', { fsync: true });
    assert.throws(() => writeFileWhole(join(dir, 'f'), 'y', { beforeRename: () => { throw new Error('no'); } }), /no/);
  }
  assert.equal(open(), before);
});

test("a path through a linked folder and '..' lands where the kernel puts it, temp and all", () => {
  const dir = fresh();
  mkdirSync(join(dir, 'real', 'nested'), { recursive: true });
  symlinkSync(join(dir, 'real', 'nested'), join(dir, 'linked'));
  writeFileWhole(`${dir}/linked/../f`, 'k');
  assert.equal(readFileSync(join(dir, 'real', 'f'), 'utf8'), 'k');
  assert.deepEqual(readdirSync(dir).toSorted(), ['linked', 'real']);
});

test('a secret is never readable by others while it is being written', () => {
  const dir = fresh(), file = join(dir, 'key'), seen: number[] = [], stop = new Error('looked');
  const look = (): never => { for (const f of readdirSync(dir)) seen.push(mode(join(dir, f))); throw stop; };
  assert.throws(() => writeFileWhole(file, 'k', { mode: 0o600, beforeRename: look }), stop);
  assert.deepEqual(seen, [0o600]);
});

test('planted: a failure before the rename leaves the target as it was and no temp behind', () => {
  const dir = fresh(), file = join(dir, 'keep.txt');
  writeFileSync(file, 'old');
  assert.throws(() => writeFileWhole(file, 'new', { beforeRename: () => { throw new Error('changed under us'); } }), /changed under us/);
  assert.equal(readFileSync(file, 'utf8'), 'old');
  assert.deepEqual(readdirSync(dir), ['keep.txt']);
});

test('a write that never starts reports its own error, not one from the clean-up', () => {
  const dir = fresh(), nothing: unknown = undefined;
  assert.throws(() => writeFileWhole(join(dir, 'f'), nothing as string), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.deepEqual(readdirSync(dir), []);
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

test('a missing folder is made; one that cannot be made reports that, and nothing is left', () => {
  const dir = fresh();
  writeFileWhole(join(dir, 'no', 'such', 'f'), 'x');
  assert.equal(readFileSync(join(dir, 'no', 'such', 'f'), 'utf8'), 'x');
  assert.throws(() => writeFileWhole(join(dir, 'no', 'such', 'f', 'g'), 'x'), { syscall: 'mkdir' });
  assert.deepEqual(readdirSync(join(dir, 'no', 'such')), ['f']);
});

test('fsync flushes the file before the swap and its folder after; without it nothing is flushed', (t) => {
  const dir = fresh(), file = join(dir, 'ledger.json'), flushed: string[] = [];
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    flushed.push(`${fs.fstatSync(fd).isDirectory() ? 'folder' : 'file'}, target ${existsSync(file) ? 'there' : 'not yet'}`);
  });
  syncBuiltinESMExports(); // the named imports in write-file.ts follow the mock, and follow it back below
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  writeFileWhole(join(dir, 'plain'), 'x');
  assert.deepEqual(flushed, []);
  rmSync(join(dir, 'plain'));
  writeFileWhole(file, '{"a":1}\n', { fsync: true });
  assert.deepEqual(flushed, ['file, target not yet', 'folder, target there']);
  assert.equal(readFileSync(file, 'utf8'), '{"a":1}\n');
  assert.deepEqual(readdirSync(dir), ['ledger.json']);
});
