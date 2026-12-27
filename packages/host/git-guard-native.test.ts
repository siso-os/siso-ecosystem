import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { cloneFixture, gitGuard, hashInputs } from './git-guard-native.ts';

const temp = mkdtempSync(join(tmpdir(), 'siso-guard-'));
const target = process.env['CARGO_TARGET_DIR'] ?? join(temp, 'build');
const bin = process.env['SISO_GIT_GUARD_BIN'] ?? join(target, 'release/siso-git-guard');
const manifest = resolve(import.meta.dirname, '../../crates/siso-git-guard/Cargo.toml');
before(() => {
  if (process.env['SISO_GIT_GUARD_BIN'] === undefined) {
    execFileSync('cargo', ['build', '--locked', '--offline', '--release', '--manifest-path', manifest],
      { env: { ...process.env, CARGO_TARGET_DIR: target, TZ: 'UTC' } });
  }
});
after(() => rmSync(temp, { recursive: true, force: true }));

const fixture = (): string => mkdtempSync(join(temp, 'repo-'));
const sha = (body: Buffer | string): string => createHash('sha256').update(body).digest('hex');
function nodeTree(file: string): string {
  if (statSync(file).isFile()) return sha(readFileSync(file));
  return sha(JSON.stringify(readdirSync(file).toSorted().map((name) => [name, nodeTree(join(file, name))])));
}

test('recursive Node SHA-256 parity includes padding boundaries, UTF-16 order and JSON escapes', () => {
  const root = fixture(), dir = join(root, 'files');
  mkdirSync(dir);
  mkdirSync(join(dir, 'empty'));
  const lengths = [0, 1, 55, 56, 63, 64, 65, 127, 128, 16383, 16384, 16385, 1000000];
  for (const n of lengths) writeFileSync(join(dir, String(n)), Buffer.alloc(n, n % 256));
  for (const name of ['a"b', 'a,b', '\u{10000}', '\ue000', 'tab\tline\n\b\f\r\u0001']) writeFileSync(join(dir, name), name);
  const expected = nodeTree(root);
  for (const gitFast of [false, true]) {
    const result = hashInputs(root, { bin, paths: ['files/a,b', 'files', 'files/1'], gitFast });
    assert.equal(result.digest, expected);
    assert.equal(result.file_count, lengths.length + 5);
    assert.equal(result.cache_misses, result.file_count);
  }
  const csv = execFileSync(bin, ['hash-inputs', '--root', root, '--paths', 'files/1,files,files/0'], { encoding: 'utf8' });
  assert.ok(csv.includes(expected));
});

test('same-second, same-size edit with restored mtime is read again', () => {
  const root = fixture(), path = join(root, 'item'), cache = join(temp, 'stat-cache');
  const options = { bin, paths: ['item'], cache };
  const second = Math.floor(Date.now() / 1000);
  writeFileSync(path, 'old');
  utimesSync(path, second, second);
  const before = hashInputs(root, options);
  writeFileSync(path, 'new');
  utimesSync(path, second, second);
  const after = hashInputs(root, options);
  assert.notEqual(after.digest, before.digest);
  assert.equal(after.digest, nodeTree(root));
  assert.equal(after.total_bytes, 3);
  assert.equal(after.racy_rehashes, 1);
  assert.equal(after.cache_hits, 0);
});

test('unsafe names and outward symlinks fail closed before output, including a NUL on stdin', () => {
  const root = fixture();
  writeFileSync(join(temp, 'escape'), 'outside');
  symlinkSync('../escape', join(root, 'link'));
  symlinkSync('..', join(root, 'dir'));
  for (const name of ['../escape', '.git/config', 'a/.GIT/x', '/etc', 'a//b', 'a\\b', 'link', 'dir/escape', 'a\0b']) {
    const result = spawnSync(bin, ['hash-inputs', '--root', root, '--paths-stdin', '--git-fast'], { input: name });
    assert.equal(result.status, 2, name);
    assert.equal(result.stdout.length, 0);
    assert.throws(() => hashInputs(root, { bin, paths: [name] }));
  }
});

test('clone preserves modes, dotfiles and relative links with independent writable contents', () => {
  const src = fixture(), dst = join(temp, 'copy');
  mkdirSync(join(src, '.git'));
  writeFileSync(join(src, '.git/HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(src, 'run'), 'original');
  chmodSync(join(src, 'run'), 0o751);
  chmodSync(join(src, '.git'), 0o750);
  symlinkSync('run', join(src, 'link'));
  cloneFixture(src, dst, bin);
  assert.equal(nodeTree(dst), nodeTree(src));
  assert.equal(statSync(join(dst, 'run')).mode & 0o777, 0o751);
  assert.equal(statSync(join(dst, '.git')).mode & 0o777, 0o750);
  assert.equal(readlinkSync(join(dst, 'link')), 'run');
  writeFileSync(join(dst, 'link'), 'changed');
  assert.equal(readFileSync(join(src, 'run'), 'utf8'), 'original');
  assert.throws(() => cloneFixture(src, dst, bin), /exit 2/u);
});

test('Git discovery, lock-free tree/diff and multi-blob binary frames match Git', () => {
  const root = fixture();
  const git = (args: string[], input = ''): Buffer => execFileSync('git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-C', root, ...args],
    { input, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  git(['init', '-q']);
  writeFileSync(join(root, 'file'), Buffer.from([0, 10, 255]));
  writeFileSync(join(root, 'space name'), Buffer.alloc(131072, 42));
  writeFileSync(join(root, '.gitignore'), 'ignored\n');
  git(['add', '.']);
  git(['-c', 'user.name=siso-ecosystem', '-c', 'user.email=ecosystem@localhost.invalid', 'commit', '-qm', 'fixture']);
  const index = readFileSync(join(root, '.git/index'));
  writeFileSync(join(root, 'file'), 'changed');
  writeFileSync(join(root, 'ignored'), 'ignored');
  writeFileSync(join(root, 'extra'), 'untracked');
  const cache = join(root, 'cache');
  const hash = hashInputs(root, { bin, cache, gitFast: true });
  assert.equal(hash.file_count, 4);
  assert.equal(hashInputs(root, { bin, cache }).digest, hash.digest);
  assert.equal(hash.digest, hashInputs(root, { bin, paths: ['extra', 'file', '.gitignore', 'space name'] }).digest);
  assert.deepEqual(gitGuard(root, { op: 'ls-tree' }, bin), git(['ls-tree', '-rzl', '--full-tree', 'HEAD']));
  assert.deepEqual(gitGuard(root, { op: 'diff-names' }, bin), Buffer.from('file\0'));
  const objects = ['HEAD:space name', git(['rev-parse', 'HEAD:file']).toString().trim(), 'HEAD:file'];
  assert.deepEqual(gitGuard(root, { op: 'cat-batch', objects }, bin), git(['cat-file', '--batch'], objects.join('\n') + '\n'));
  assert.deepEqual(readFileSync(join(root, '.git/index')), index);
  assert.throws(() => gitGuard(root, { op: 'ls-tree', rev: '--help' }, bin), /exit 2/u);
  for (const key of ['HEAD:.git/config', 'HEAD:../file', 'HEAD:missing', '0'.repeat(40)]) {
    assert.throws(() => gitGuard(root, { op: 'cat-batch', objects: [key] }, bin), /exit 2/u);
  }
  symlinkSync('..', join(root, 'escape'));
  assert.throws(() => hashInputs(root, { bin, gitFast: true }), /exit 2/u);
});
