// A test that reads a folder is run by a change in that folder, and one that nobody said this of is named by the check that runs it.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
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
  assert.match(first.stdout, /^siso-tree-tests: 1 files changed since HEAD: 1 changed tests, 0 reached through a folder$/m);
  assert.match(first.stdout, /^RED packages\/walk\/w\.test\.ts reads packages\/lib\/\*\*\n[^]*\nsiso-tree-tests: FAIL\n$/m);
  put(repo, { 'packages/testloop/tree-tests.json': `{\n${line}\n}\n` });
  const said = check();
  assert.equal(said.status, 0, said.stdout + said.stderr);
  put(repo, { 'packages/lib/a.ts': 'export const a = 2;\n' });
  assert.equal(check('--list').stdout.split('w.test.ts').length, 2, 'changed and reached: named once');
  commit();
  put(repo, { 'packages/lib/a.ts': 'export const a = 3;\n' });
  const reached = check();
  assert.deepEqual([reached.status, /: 0 changed tests, 1 reached [^]*\nsiso-tree-tests: PASS\n$/.test(reached.stdout)], [0, true],
    reached.stdout + reached.stderr);
  assert.match(reached.stdout, /mode=cold/);
  commit();
  put(repo, { 'packages/other/b.ts': 'export const b = 2;\n' });
  assert.doesNotMatch(check('--list').stdout, /w\.test\.ts/);
  put(repo, { 'packages/lib/bad.ts': 'export const c = 1;\n' });
  const red = check();
  assert.deepEqual([red.status, /FAIL packages\/walk\/w\.test\.ts/.test(red.stdout)], [1, true], red.stdout + red.stderr);
  const bare = runTs('packages/testloop/bin/siso-tree-tests.ts', [], { cwd: repo });
  assert.deepEqual([bare.status, bare.stderr.startsWith('siso-tree-tests: usage: ')], [2, true]);
});

test('--write: the map from a run, also what a program read that the test started; of some tests only, the other lines stay', (t) => {
  const repo = makeTmp(t, 'tree-tests-write'), MAP = 'packages/testloop/tree-tests.json';
  const write = (...only: string[]): Ran => runTs('packages/testloop/bin/siso-tree-tests.ts', ['--write', ...only], { cwd: repo });
  const starts = (dir: string): string => `import { execFileSync } from 'node:child_process';
import { utimesSync } from 'node:fs'; import { test } from 'node:test';
test('lists, and touches what it read', () => { execFileSync('cat', ['packages/other/b.ts']); execFileSync('ls', ['${dir}']);
  utimesSync('packages/other/b.ts', 1, 1); });\n`;
  put(repo, { '.gitignore': '.out\n', 'package.json': { name: 'fx', type: 'module' }, 'packages/lib/a.ts': 'export const a = 1;\n',
    'packages/other/b.ts': 'export const b = 1;\n', 'packages/walk/w.test.ts': WALKS, 'packages/walk/x.test.ts': starts('packages/other'),
    'packages/walk/none.test.ts': "import { test } from 'node:test'; test('reads nothing', () => {});\n",
    'packages/walk/own.test.ts': `import { execFileSync } from 'node:child_process'; import { copyFileSync } from 'node:fs'; import { test } from 'node:test';
test('starts a tracer', () => { copyFileSync('/bin/true', '.out/ftrace'); execFileSync('.out/ftrace'); });\n` });
  git(repo, 'init', '-q');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'x');
  const all = write();
  if (process.platform !== 'linux') {
    assert.deepEqual([all.status, all.stderr.startsWith('siso-tree-tests: --write needs Linux')], [2, true]);
    return;
  }
  const text = (): string => readFileSync(join(repo, MAP), 'utf8');
  const w = '"packages/walk/w.test.ts": ["packages/lib/**"]';
  assert.deepEqual([all.status, text()], [0, `{\n${w},\n"packages/walk/x.test.ts": ["packages/other/**"]\n}\n`], all.stdout + all.stderr);
  assert.match(all.stdout, /^siso-tree-tests: 2 of 4 tests read a folder: /m);
  assert.match(all.stdout, /^siso-tree-tests: not seen, for .* cannot be traced: packages\/walk\/own\.test\.ts$/m);
  put(repo, { 'packages/walk/x.test.ts': starts('packages/lib'), 'packages/lib/bad.ts': 'export {};\n' });
  const one = write('packages/walk/x.test.ts');
  assert.deepEqual([one.status, text()], [0, `{\n${w},\n"packages/walk/x.test.ts": ["packages/lib/**"]\n}\n`], one.stdout + one.stderr);
  const red = write();
  assert.deepEqual([red.status, text().includes(w)], [1, true], 'a red test keeps the line it had');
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

test('a signed folder read replays only on the same base and complete inputs, even with a warm local checkout', t => {
  const cwd = makeTmp(t, 'verified-tree'), dir = makeTmp(t, 'tree-proof'), file = 'packages/walk/w.test.ts';
  const script = 'packages/testloop/bin/siso-tree-tests.ts', table = 'packages/testloop/tree-tests.json';
  const walks = WALKS.replace(", { recursive: true }", "")
    .replace("test('no", "import {good} from './barrel.ts'; test('no").replace('assert.ok(!', 'assert.ok(good && !');
  const barrel = 'packages/walk/barrel.ts', leaf = 'packages/walk/leaf.ts', data = 'packages/lib/a.ts';
  put(cwd, { '.gitignore': '.out\n', 'package.json': { type: 'module' }, [file]: walks, [barrel]: "export {good} from './leaf.ts';",
    [leaf]: 'export const good = true;', [table]: { [file]: ['packages/lib/**'] }, [data]: 'base' });
  git(cwd, 'init', '-q'); git(cwd, 'add', '.'); git(cwd, 'commit', '-qm', 'base');
  const env = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: git(cwd, 'rev-parse', 'HEAD').trim(),
    SISO_CI_TRUNK_CAS_DIR: dir, SISO_CI_SIGNER_PUB_FILE: join(dir, 'signer.json') };
  const cli = (...args: string[]) => runTs(script, args, { cwd, env });
  const check = (exit: number, hits: number, reason?: string) => {
    const r = cli('--base', 'HEAD');
    assert.equal(r.status, exit, r.stdout + r.stderr);
    const misses = { closure: 0, trace: 0, volatility: 0, 'whole-tree': 0, 'missing-manifest': 0, ...(reason ? { [reason]: 1 } : {}) };
    assert.ok(r.stdout.includes(JSON.stringify({ reached: 1, hits, misses })), r.stdout);
    assert.equal(r.stdout.includes('1 ran'), hits === 0);
    return r;
  };
  assert.equal(cli('--publish-base', dir).status, 2);
  put(cwd, { [data]: 'body edit' });
  check(0, 0, 'missing-manifest');
  assert.equal(runTs(script, ['--publish-base', dir], { cwd, env: { ...env, GITHUB_EVENT_NAME: 'push' } }).status, 2);
  put(cwd, { [data]: 'base' });
  const mint = runTs(script, ['--publish-base', dir], { cwd, env: { ...env, GITHUB_EVENT_NAME: 'push' } });
  if (process.platform !== 'linux') { assert.equal(mint.status, 2); return; }
  assert.equal(mint.status, 0, mint.stdout + mint.stderr);
  assert.match(mint.stdout, /signed 1 of 1/);
  assert.match(mint.stdout, /mode=cold trace=ftrace isolation=process/);
  assert.doesNotMatch(cli('--base', 'HEAD').stdout, /"reached":/);
  put(cwd, { [data]: 'body edit' });
  check(0, 1);
  const batch = join(dir, 'manifest-trunk'), raw = readFileSync(batch);
  writeFileSync(batch, raw.subarray(0, -1));
  check(0, 0, 'missing-manifest');
  writeFileSync(batch, raw);
  put(cwd, { [leaf]: 'export const good = false;' });
  check(1, 0, 'closure');
  put(cwd, { [leaf]: 'export const good = true;', 'packages/lib/bad.ts': 'new' });
  check(1, 0, 'trace');
  put(cwd, { [file]: walks + '// own change' });
  const own = cli('--base', 'HEAD');
  assert.equal(own.status, 1, own.stdout);
  assert.match(own.stdout, /1 changed tests, 0 reached/);
  assert.equal(cli('--all').status, 1);
  t.diagnostic('reached 1, cold 0 hits / 1 run, verified warm 1 hit / 0 runs');
});

test('whole-tree and volatile readers without receipts have separate cold counts', t => {
  const cwd = makeTmp(t, 'unverified-tree'), all = 'packages/walk/all.test.ts', clock = 'packages/walk/time.test.ts';
  put(cwd, { '.gitignore': '.out\n', 'package.json': { type: 'module' }, [all]: WALKS, [clock]: WALKS + 'Date.now();\n',
    'packages/lib/a.ts': 'base', 'packages/testloop/tree-tests.json': { [all]: ['**'], [clock]: ['packages/lib/**'] } });
  git(cwd, 'init', '-q'); git(cwd, 'add', '.'); git(cwd, 'commit', '-qm', 'base');
  put(cwd, { 'packages/lib/a.ts': 'changed' });
  const r = runTs('packages/testloop/bin/siso-tree-tests.ts', ['--base', 'HEAD'], { cwd });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /"reached":2,"hits":0,"misses":\{"closure":0,"trace":0,"volatility":1,"whole-tree":1,"missing-manifest":0\}/);
  assert.match(r.stdout, /0 cached, 2 ran/);
});
