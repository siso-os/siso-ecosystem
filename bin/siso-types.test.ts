// The command on a copy of its own files, with a program of a few lines of shell in place of the checker, and Microsoft's compiler as it is.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTmp, put } from '../test-support/harness.ts';
import { resolveLintTargets } from './siso-types.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url)), MACHINE = `${process.platform}-${process.arch}`;
const PROGRAM = `#!/bin/sh
ok="3 files, state 0123456789abcdef0123456789abcdef"
case "$*" in "lint "*|"oxlint "*) ;; *) echo "asked: $*";; esac
case "$*" in
  "lint --program "*" --config clean.yml --ignore fixtures src") echo "3 files, state 0123456789abcdef0123456789abcdef"; exit 0;;
  "lint --program "*" --config wrong.yml --ignore fixtures src") echo src/b.ts; exit 2;;
  "lint --program "*" --config late.yml --ignore fixtures src") echo src/a.ts; exit 2;;
  "lint --program "*" --config zero.yml --ignore fixtures src") echo "0 files, state 0123456789abcdef0123456789abcdef"; exit 0;;
  "oxlint --node "*" --script "*"/oxlint/bin/oxlint --library "*.node" --config ox-clean.json src") echo "$ok"; exit 0;;
  "oxlint --node "*" --config ox-told.json --ignore-pattern **/left/** src lib") echo "$ok"
    for f in src/b.ts src/ignored.ts; do
      echo '{"message": "m","severity": "error","filename": "'$f'","labels": [{"span": {"line": 1,"column": 2}}]}'; done; exit 0;;
  "oxlint --node "*" --config ox-warned.json src") echo "$ok"
    echo '{"message": "m","code": "eslint(x)","severity": "warning","filename": "src/b.ts","labels":' \\
      '[{"span": {"line": 1,"column": 2}}]}'; exit 0;;
  *busy*|stop) echo "live-types: in use for another project" >&2; exit 75;;
  *broken*) exit 2;;
esac
`;
interface Said { readonly status: number | null; readonly out: string; readonly err: string }
interface World {
  readonly root: string; readonly builds: string
  readonly ask: (...args: string[]) => Said; readonly askWith: (env: NodeJS.ProcessEnv, ...args: string[]) => Said
}

function world(t: TestContext): World {
  const box = makeTmp(t, 'siso-types'), root = join(box, 'kit'), builds = join(box, 'builds'), project = join(box, 'project'), cache = join(box, 'cache');
  for (const f of ['bin/siso-types.ts', 'bin/siso.ts', 'package.json', 'packages/contract', 'packages/lint/live-types']) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    cpSync(join(ROOT, f), join(root, f), { recursive: true });
  }
  symlinkSync(join(ROOT, 'node_modules'), join(root, 'node_modules'));
  const config = { compilerOptions: { types: [], strict: true, outDir: 'out' }, files: ['a.ts'] };
  put(project, { 'a.ts': "export const a: number = 'x';\n", 'tsconfig.json': config, 'busy.json': config });
  mkdirSync(builds);
  writeFileSync(join(builds, `live-types-${MACHINE}`), PROGRAM);
  const askWith = (extra: NodeJS.ProcessEnv, ...args: string[]): Said => {
    const env = { ...process.env, XDG_CACHE_HOME: cache, SISO_LIVE: '1', ...extra };
    const r = spawnSync(process.execPath, [join(root, 'bin/siso.ts'), 'types', ...args], { cwd: project, encoding: 'utf8', env });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };
  const ask = (...args: string[]): Said => askWith({}, ...args);
  assert.deepEqual(ask('pin', 'live-types-test', builds), { status: 0, out: '', err: '' });
  const pin = readFileSync(join(root, 'packages/lint/live-types/pin.json'), 'utf8'), sum = /"([0-9a-f]{64})"\n {2}\}/.exec(pin)?.[1] ?? '';
  const home = join(cache, 'live-types', sum);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'live-types'), PROGRAM);
  chmodSync(join(home, 'live-types'), 0o755);
  return { root, builds, ask, askWith };
}
const WRONG = "a.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.\n";

test('types: the program answers, and its own words are passed on', (t) => {
  const { ask } = world(t), used = ask('why');
  assert.equal(used.status, 0);
  assert.match(used.out, /^used: .*\/live-types\/[0-9a-f]{64}\/live-types\n$/);
  assert.deepEqual(ask('-p', 'tsconfig.json'), { status: 0, out: 'asked: check -p tsconfig.json\n', err: '' });
  assert.deepEqual(ask('-p', 'broken.json'), { status: 2, out: 'asked: check -p broken.json\n', err: '' });
  assert.deepEqual(ask('status'), { status: 0, out: 'asked: status\n', err: '' });
});

test('types: when it cannot say, one line says why and the compiler of Microsoft answers', (t) => {
  const { root, ask } = world(t), why = 'live-types is not used: in use for another project\n';
  assert.deepEqual(ask('-p', 'busy.json'), { status: 2, out: `asked: check -p busy.json\n${WRONG}`, err: why });
  assert.deepEqual(ask('stop'), { status: 1, out: 'asked: stop\n', err: why });
  assert.deepEqual(ask('--proof', '-p', 'tsconfig.json'), { status: 2, out: WRONG, err: '' });
  assert.deepEqual(readdirSync(join(root, '../project')).toSorted(), ['a.ts', 'busy.json', 'tsconfig.json'], 'it writes nothing');
  put(root, { 'packages/lint/live-types/build.sh': 'changed\n' });
  assert.deepEqual(ask('why'), { status: 1, out: 'not used: its source changed since its last release\n', err: '' });
});

test('types same: a build is the pinned one or it is not', (t) => {
  const { builds, ask } = world(t), other = join(builds, 'other');
  writeFileSync(other, 'other');
  const yes = ask('same', join(builds, `live-types-${MACHINE}`), MACHINE), no = ask('same', other, MACHINE);
  assert.equal(yes.status, 0);
  assert.match(yes.out, /program is a build of this source/);
  assert.equal(no.status, 1);
  assert.match(no.out, /program is NOT a build of this source/);
});

test('types lint: green comes from memory, and for anything else ast-grep says it itself', (t) => {
  const { root, ask } = world(t);
  const rule = "id: no-empty-catch\nlanguage: typescript\nseverity: error\nmessage: empty\nrule:\n  pattern: 'try { $$$A } catch {}'\n";
  const config = 'ruleDirs:\n  - rules\n', wrong = 'try { f(); } catch {}\n';
  put(join(root, '../project'), { 'rules/r.yml': rule, 'clean.yml': config, 'wrong.yml': config, 'late.yml': config, 'busy.yml': config,
    'src/a.ts': 'export {};\n', 'src/b.ts': wrong, 'src/c.ts': wrong, 'src/fixtures/d.ts': wrong });
  const lint = (name: string): Said => ask('lint', '--config', name, '--ignore', 'fixtures', 'src');
  assert.deepEqual(lint('clean.yml'), { status: 0, out: 'ast-grep: nothing in 3 files, state 0123456789abcdef0123456789abcdef\n', err: '' });
  const files = (s: Said): string[] => [...new Set(s.out.match(/src\/[\w/]+\.ts/g))].toSorted();
  const named = lint('wrong.yml'), late = lint('late.yml'), busy = lint('busy.yml');
  assert.deepEqual([named.status, files(named)], [1, ['src/b.ts']], 'the file that it names');
  assert.deepEqual([late.status, files(late)], [1, ['src/b.ts', 'src/c.ts']], 'the one it named is mended: all folders');
  assert.deepEqual([busy.status, files(busy)], [1, ['src/b.ts', 'src/c.ts']]);
  assert.match(busy.err, /^live-types is not used: in use for another project\n/);
});

test('types oxlint: the whole answer comes from memory, as oxlint prints it, and for anything else oxlint runs with the same words', (t) => {
  const { root, ask, askWith } = world(t), project = join(root, '../project');
  const config = { rules: { 'no-debugger': 'error' } }, names = ['ox-clean.json', 'ox-told.json', 'ox-warned.json', 'ox-busy.json'];
  put(project, { ...Object.fromEntries(names.map((n) => [n, config])), 'src/b.ts': 'debugger;\n', 'src/ignored.ts': 'debugger;\n',
    '.gitignore': 'ignored.ts\n' });
  spawnSync('git', ['init', '-q', '--template='], { cwd: project });
  const globalIgnore = join(root, '../global-ignore');
  writeFileSync(globalIgnore, 'b.ts\n');
  spawnSync('git', ['config', 'core.excludesFile', globalIgnore], { cwd: project });
  const lint = (name: string, ...more: string[]): Said => ask('oxlint', '-c', name, '--format', 'unix', ...more);
  const fakeBin = join(root, '../fake-bin'), gitRan = join(root, '../git-ran');
  mkdirSync(fakeBin);
  writeFileSync(join(fakeBin, 'git'), `#!/bin/sh\ntouch '${gitRan}'\n`, { mode: 0o755 });
  const clean = askWith({ PATH: `${fakeBin}${delimiter}${process.env['PATH'] ?? ''}` }, 'oxlint', '-c', 'ox-clean.json', '--format', 'unix', 'src');
  assert.deepEqual(clean, { status: 0, out: '', err: '' });
  assert.equal(existsSync(gitRan), false, 'clean answer from memory never asks git');
  assert.deepEqual(lint('ox-told.json', '--ignore-pattern', '**/left/**', 'src', 'lib'), { status: 1, out: 'src/b.ts:1:2: m [Error]\n\n1 problem\n', err: '' });
  assert.deepEqual(lint('ox-warned.json', 'src'), { status: 0, out: 'src/b.ts:1:2: m [Warning/eslint(x)]\n\n1 problem\n', err: '' });
  const cold = { status: 1, out: 'src/b.ts:1:1: `debugger` statement is not allowed [Error/eslint(no-debugger)]\n\n1 problem\n' };
  assert.deepEqual(lint('ox-busy.json', 'src'), { ...cold, err: 'live-types is not used: in use for another project\n' });
  const only = 'live-types is not used: only `-c <file> --format unix` is answered from memory\n';
  assert.deepEqual(lint('ox-clean.json', '--quiet', 'src'), { ...cold, err: only });
  const json = ask('oxlint', '-c', 'ox-clean.json', '--format', 'json', 'src');
  assert.deepEqual([json.status, json.err, json.out.includes('"number_of_files": 1')], [1, only, true]);
});

test('types lint: file-level targets collapse to plain folders, catch planted errors with --error, and fail closed on 0-file or root files', (t) => {
  const { root, ask } = world(t), project = join(root, '../project');
  const rule = "id: no-empty-catch\nlanguage: typescript\nseverity: error\nmessage: empty\nrule:\n  pattern: 'try { $$$A } catch {}'\n";
  const config = 'ruleDirs:\n  - rules\n', wrong = 'try { f(); } catch {}\n';
  put(project, {
    'rules/r.yml': rule, 'clean.yml': config, 'wrong.yml': config, 'zero.yml': config,
    'src/a.ts': 'export {};\n', 'src/b.ts': wrong, 'src/sub/c.ts': 'export {};\n',
    'src/data.json': '{}\n', 'src/fixtures/d.ts': wrong, 'root-bad.ts': wrong,
  });
  assert.deepEqual(resolveLintTargets(['src/a.ts', 'src/sub/c.ts'], ['fixtures'], project), {
    roots: ['src'], requested: ['src/a.ts', 'src/sub/c.ts'], hasFiles: true,
  });
  assert.ok('why' in resolveLintTargets(['src/data.json'], ['fixtures'], project));
  assert.ok('why' in resolveLintTargets(['root-bad.ts'], ['fixtures'], project));
  assert.ok('why' in resolveLintTargets(['src/fixtures/d.ts'], ['fixtures'], project));

  const cleanFile = ask('lint', '--config', 'clean.yml', '--error', '--ignore', 'fixtures', 'src/a.ts');
  assert.equal(cleanFile.status, 0);
  assert.match(cleanFile.out, /^ast-grep: nothing in 3 files, state /);

  const badFile = ask('lint', '--config', 'wrong.yml', '--error', '--ignore', 'fixtures', 'src/b.ts');
  assert.equal(badFile.status, 1, 'planted error in named file must fail loudly');
  assert.match(badFile.out, /src\/b\.ts/);

  const unrelatedClean = ask('lint', '--config', 'wrong.yml', '--error', '--ignore', 'fixtures', 'src/a.ts');
  assert.equal(unrelatedClean.status, 0, 'unrelated error in sibling file does not fail clean named file');
  assert.equal(unrelatedClean.out, 'ast-grep: nothing in requested files\n');

  const zeroFailClosed = ask('lint', '--config', 'zero.yml', '--error', '--ignore', 'fixtures', 'src/b.ts');
  assert.equal(zeroFailClosed.status, 1, '0-file clean answer for named file must fall back and catch planted error');
  assert.match(zeroFailClosed.err, /live-types is not used: it read 0 files for named targets/);
  assert.match(zeroFailClosed.out, /src\/b\.ts/);

  const rootFallback = ask('lint', '--config', 'clean.yml', '--error', '--ignore', 'fixtures', 'root-bad.ts');
  assert.equal(rootFallback.status, 1, 'root-level file must fall back to cold ast-grep and catch planted error');
  assert.match(rootFallback.err, /live-types is not used: root-level file root-bad\.ts/);
  assert.match(rootFallback.out, /root-bad\.ts/);
});
