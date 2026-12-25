// A test that reads a folder is run by a change in that folder, and one that nobody said this of is named by the check that runs it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, makeTmp, put, ROOT, runTs, type Ran } from '../../test-support/harness.ts';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { foldersOf, foldersRead, reachedBy, reaches, unsaid } from './tree-tests.ts';

const FILES = ['top.md', 'a/1.ts', 'a/b/2.ts', 'a/b/c/3.ts', 'ab/4.ts', ...[1, 2, 3, 4, 5].map((n) => `many/f${String(n)}.ts`)];
const listed = (...paths: string[]): { path: string; kind: string }[] => paths.map((path) => ({ path, kind: 'D' }));

test('folders read: as few patterns as say it, none for what is imported, untracked or only looked at', () => {
  assert.deepEqual(foldersOf(FILES), ['.', 'a', 'a/b', 'a/b/c', 'ab', 'many']);
  const read = (seen: { path: string; kind: string }[], own: string[] = []): string[] => foldersRead(seen, new Set(own), FILES);
  assert.deepEqual(read(listed('a', 'a/b', 'a/b/c')), ['a/**']);
  assert.deepEqual(read(listed('a', 'a/b/c')), ['a/*', 'a/b/c/**']);
  assert.deepEqual(read(listed('.')), ['./*']);
  assert.deepEqual(read(listed(...foldersOf(FILES))), ['**']);
  assert.deepEqual(read(listed('.out', 'a/new')), []);
  const opens = [1, 2, 3, 4, 5].map((n) => ({ path: `many/f${String(n)}.ts`, kind: 'O' }));
  assert.deepEqual([read(opens), read(opens.slice(1)), read(opens, ['many/f1.ts'])], [['many/**'], [], []], 'five files of a folder came from a list');
  assert.deepEqual(read(opens.map((o) => ({ ...o, kind: 'S' }))), []);
});

test('a change reaches the tests that read its folder, and no neighbour', () => {
  const yes = [['**', 'top.md'], ['**', 'a/b/2.ts'], ['a/**', 'a/1.ts'], ['a/**', 'a/b/c/new.ts'], ['a/*', 'a/new.ts'], ['./*', 'top.md']] as const;
  const no = [['a/**', 'ab/4.ts'], ['a/*', 'a/b/2.ts'], ['./*', 'a/1.ts'], ['a/b/**', 'a/1.ts']] as const;
  assert.deepEqual([yes.filter(([p, f]) => !reaches(p, f)), no.filter(([p, f]) => reaches(p, f))], [[], []]);
  const map = { 'x.test.ts': ['a/*', 'many/**'], 'y.test.ts': ['ab/**'], 'z.test.ts': ['**'] };
  assert.deepEqual(reachedBy(map, ['many/new.ts', 'top.md']), ['x.test.ts', 'z.test.ts']);
});

test('unsaid: what the trace shows and the map does not cover, whichever way each is folded', () => {
  const map = { 't.test.ts': ['a/**', 'many/*'], 'all.test.ts': ['**'] };
  assert.deepEqual(unsaid(map, 't.test.ts', ['a/*', 'a/b/**', 'many/**'], FILES), []);
  assert.deepEqual(unsaid(map, 't.test.ts', ['./*', 'ab/**', 'a/**'], FILES), ['./*', 'ab/**']);
  assert.deepEqual([unsaid(map, 'all.test.ts', ['**'], FILES), unsaid(map, 'new.test.ts', ['a/*'], FILES)], [[], ['a/*']]);
});

const WALKS = `import assert from 'node:assert/strict'; import { readdirSync } from 'node:fs'; import { test } from 'node:test';
test('no file is called bad', () => { assert.ok(!readdirSync('packages/lib', { recursive: true }).includes('bad.ts')); });\n`;

test('planted: a new test that walks a folder is named until the map has it; then a change there runs it, and one elsewhere does not', (t) => {
  const repo = makeTmp(t, 'tree-tests');
  const check = (...more: string[]): Ran => runTs('packages/testloop/bin/siso-tree-tests.ts', ['--base', 'HEAD', ...more], { cwd: repo });
  const commit = (): void => { git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'x'); };
  put(repo, { '.gitignore': '.out\n', 'package.json': { name: 'fx', type: 'module' },
    'packages/lib/a.ts': 'export const a = 1;\n', 'packages/other/b.ts': 'export const b = 1;\n' });
  git(repo, 'init', '-q');
  commit();
  put(repo, { 'packages/walk/w.test.ts': WALKS });
  const first = check();
  assert.equal(first.status, 1, first.stdout + first.stderr);
  const line = /^"packages\/walk\/w\.test\.ts": \["packages\/lib\/\*\*"\]$/m.exec(first.stdout)?.[0];
  assert.ok(line, first.stdout);
  put(repo, { 'packages/testloop/tree-tests.json': `{\n${line}\n}\n` });
  const said = check();
  assert.equal(said.status, 0, said.stdout + said.stderr);
  commit();
  put(repo, { 'packages/other/b.ts': 'export const b = 2;\n' });
  assert.doesNotMatch(check('--list').stdout, /w\.test\.ts/);
  put(repo, { 'packages/lib/bad.ts': 'export const c = 1;\n' });
  const red = check();
  assert.deepEqual([red.status, /FAIL packages\/walk\/w\.test\.ts/.test(red.stdout)], [1, true], red.stdout + red.stderr);
  assert.equal(runTs('packages/testloop/bin/siso-tree-tests.ts', [], { cwd: repo }).status, 2);
});

test('planted: a helper starts to read a folder and no test changes: the check of a change says nothing, the weekly one names the test', (t) => {
  const repo = makeTmp(t, 'tree-tests-all'), help = 'packages/walk/help.ts';
  const check = (...a: string[]): Ran => runTs('packages/testloop/bin/siso-tree-tests.ts', a, { cwd: repo });
  put(repo, { '.gitignore': '.out\n', 'package.json': { name: 'fx', type: 'module' }, 'packages/lib/a.ts': 'export const a = 1;\n',
    [help]: 'export const names = (): string[] => [];\n', 'packages/testloop/tree-tests.json': '{}\n',
    'packages/walk/w.test.ts': `import { test } from 'node:test'; import { names } from './help.ts';\ntest('names', () => { names(); });\n` });
  git(repo, 'init', '-q');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'x');
  const before = check('--all');
  assert.equal(before.status, 0, before.stdout + before.stderr);
  put(repo, { [help]: `import { readdirSync } from 'node:fs';\nexport const names = (): string[] => readdirSync('packages/lib');\n` });
  assert.equal(check('--base', 'HEAD').status, 0);
  const red = check('--all');
  assert.deepEqual([red.status, /^"packages\/walk\/w\.test\.ts": \["packages\/lib\/\*\*"\]$/m.test(red.stdout)], [1, true], red.stdout + red.stderr);
});

test('the map of this repo has the test that reads every source', () => {
  const map = parseJson(readFileSync(join(ROOT, 'packages/testloop/tree-tests.json'), 'utf8'));
  assert.ok(isRecord(map));
  assert.deepEqual(map['packages/contract/write-file-callers.test.ts'], ['bin/**', 'packages/**']);
});
