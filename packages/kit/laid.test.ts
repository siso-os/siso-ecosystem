// Files a generator laid (packages/gates/laid.ts), with a small generator that writes its list the way generators.json says.
//   TZ=UTC node --test packages/kit/laid.test.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, readFileSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { field, isRecord, parseJson, sha256 } from '../contract/contract.api.ts';
import { laidPinProblem, provenLaid, readLaid, type V2Finding } from '../gates/index.ts';
import { makeTmp, put, type Ran, runTs } from '../../test-support/support.ts';
import { doctorReport, init, sync, verify } from './kit.ts';
import { LIMITS } from './laws.ts';

const LIST = '.os-kit.json', HOST = 'live.example.com', LAID = 'src/list.ts', OWN = 'own/till/page.ts';
const KEY = ['sk', 'live', 'a1B2c3D4e5F6g7H8i9J0k1L2'].join('_');
const loose = 'export const first = (xs: string[]): string => xs[0]!;\n';
const params = { name: 'laid', role: 'client', liveHosts: [HOST], trunks: ['main'], owners: [] } as const;
const git = (dir: string, ...args: string[]): string => execFileSync('git',
  ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-C', dir, ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const MAKE = `import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
const from = new URL('../../lay/', import.meta.url), [app, ...asked] = process.argv.slice(2);
if (asked.join(' ') !== '--name Proof') throw new Error('usage: new-os.mjs <folder> --name <name>');
process.stdout.write('laying a file\\n'.repeat(500));
cpSync(from, app, { recursive: true });
const files = Object.fromEntries(readdirSync(app, { recursive: true, withFileTypes: true }).filter((f) => f.isFile())
  .map((f) => f.parentPath + '/' + f.name).map((f) => [f.slice(app.length + 1), createHash('sha256').update(readFileSync(f)).digest('hex').slice(0, 24)]));
const asGit = () => execFileSync('git', ['-C', from.pathname, 'rev-parse', '--short=16', 'HEAD:'], { encoding: 'utf8' }).trim();
writeFileSync(app + '/${LIST}', JSON.stringify({ name: 'x', kit: process.env.KIT_IS ?? asGit(), files }));
`;
const commit = (dir: string): void => { git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'next'); };
const version = (generator: string): string => git(generator, 'rev-parse', '--short=16', 'HEAD:');
/** A generator in a git checkout of its own, and the app it made with the kit put in. */
function made(t: TestContext, lay: Record<string, string> = {}): { dir: string; generator: string } {
  const generator = makeTmp(t, 'laid-gen'), dir = join(makeTmp(t, 'laid'), 'app');
  put(generator, { 'bos/bin/new-os.mjs': MAKE, [`lay/${LAID}`]: loose, 'lay/vite.config.js': 'export default {};\n', ...lay });
  git(generator, 'init', '-q');
  commit(generator);
  execFileSync(process.execPath, [join(generator, 'bos/bin/new-os.mjs'), dir, '--name', 'Proof']);
  init(dir, params);
  return { dir, generator };
}
const read = (dir: string, name: string): Record<string, unknown> => {
  const v = parseJson(readFileSync(join(dir, name), 'utf8'));
  assert.ok(isRecord(v));
  return v;
};
/** The list with one more path on it, hashed as it is on disk: what somebody does who wants a file of their own left out. */
const listed = (dir: string, path: string, more: Record<string, unknown> = {}): void => {
  const doc = read(dir, LIST), files = doc['files'];
  assert.ok(isRecord(files));
  put(dir, { [LIST]: { ...doc, ...more, files: { ...files, [path]: sha256(readFileSync(join(dir, path))).slice(0, 24) } } });
};
const at = (file: string, rule: string): V2Finding =>
  ({ gate: 'x', rule, file, line: 1, message: '', fix: '', see: '', severity: 'error', kind: 'safety' });
const kept = (dir: string, file: string, rule = 'types/non-null'): boolean => readLaid(dir).split([at(file, rule)]).own.length === 1;
const laid = (dir: string, generator: string): Ran => runTs('bin/siso-kit.ts', ['laid', dir, '--generator', generator]);
const problems = (dir: string): string[] => readLaid(dir).problems.map((f) => f.rule);

test('a fresh app with a first block of its own is green everywhere, and one line says how much was left out and whose it is', async (t) => {
  const { dir } = made(t);
  put(dir, { 'own/till/block.tsx': "import './till.css';\nexport default { id: 'till' };\n", 'own/till/till.css': '.till { padding: 0 }\n' });
  const r = await doctorReport(dir);
  assert.deepEqual(r.findings, []);
  assert.ok(r.notOurs.some((f) => f.rule === 'types/non-null' && f.file === LAID));
  assert.match(r.laid.line(r.notOurs), /^not ours: \d+ finding\(s\) left out, on what Business OS [0-9a-f]{16} laid here and nobody changed: 2 files$/);
  const v = await verify(dir, { noTypecheck: true, noTest: true });
  assert.deepEqual([v.ok, v.lint, v.findings], [true, true, []]);
  const cli = runTs('packages/gates/bin/siso-gates.ts', ['--repo', dir, '--fail-below', 'T3']);
  assert.equal(cli.status, 0, cli.stdout);
  assert.match(cli.stdout, /^not ours: \d+ finding/m);
  for (const args of [['doctor', dir], ['verify', dir, '--no-typecheck', '--no-test']]) {
    const said = runTs('bin/siso-kit.ts', args);
    assert.equal(said.status, 0, said.stdout + said.stderr);
    assert.match(said.stdout, /^not ours: \d+ finding\(s\) left out, on what Business OS /m, args[0]);
  }
  assert.match(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), /The files \.os-kit\.json lists are Business OS's\./);
});

test('a repo no known generator made has nothing left out, no line about it and no list to prove', (t) => {
  const dir = join(makeTmp(t, 'laid-none'), 'app');
  put(dir, { [LAID]: loose });
  init(dir, params);
  const none = readLaid(dir);
  assert.deepEqual([none.given(LAID), kept(dir, LAID), none.line([]), none.problems], [false, true, '', []]);
  assert.equal(provenLaid(dir, dir), 'no list of a known generator here (.os-kit.json)');
});

test('how a laid file is written is the generator\'s business, whichever check says it', (t) => {
  const { dir } = made(t);
  for (const rule of ['ast-grep/ban-empty-catch', 'async/executor-return', 'doc-links/broken', 'errors/swallowed-catch', 'imports/cycle',
    'layers/inversion', 'layout/cross-process', 'react/raw-use-effect', 'suppress/as-any', 'types/banned-type']) {
    assert.equal(kept(dir, LAID, rule), false, rule);
  }
});

test('secrets, LIVE hosts and files too large for git are red in a file as it was laid, and so is bad code of the repo itself', async (t) => {
  const { dir } = made(t, { 'lay/src/keys.ts': `export const key = '${KEY}';\n`, 'lay/src/host.ts': `export const at = 'https://${HOST}/x';\n`,
    'lay/src/shelf.txt': 'x'.repeat(LIMITS.blobBytes + 1) });
  put(dir, { [OWN]: loose });
  const { findings } = await doctorReport(dir), on = (file: string): string[] => findings.filter((f) => f.file === file).map((f) => f.rule);
  assert.ok(on('src/keys.ts').some((r) => r.startsWith('secret/')), on('src/keys.ts').join());
  assert.ok(on('src/host.ts').includes('live/host-literal'));
  assert.deepEqual(on('src/shelf.txt'), ['law/blob-size']);
  assert.ok(on(OWN).includes('types/non-null') && on(OWN).includes('layout/outside-slice'));
  assert.deepEqual(on(LAID), []);
  const v = await verify(dir, { noTypecheck: true, noTest: true });
  assert.deepEqual([v.ok, v.lint], [false, false]);
});

test('security holds for every file, whichever tool says it and under whatever name', async (t) => {
  const { dir } = made(t, { 'lay/src/run.ts': 'export const run = (s: string): unknown => new Function(s);\n' });
  for (const rule of ['security/sql-concat', 'security/any-later-one', 'ast-grep/v2-command-injection', 'ast-grep/v2-sql-concat', 'ast-grep/v2-new-function',
    'ast-grep/v3-dynamic-regex-redos', 'lint/eslint(no-eval)', 'lint/react(jsx-no-script-url)']) assert.equal(kept(dir, LAID, rule), true, rule);
  for (const rule of ['ast-grep/v2-double-cast', 'lint/typescript(no-explicit-any)', 'lint/eslint(no-empty)']) assert.equal(kept(dir, LAID, rule), false, rule);
  const r = await doctorReport(dir);
  assert.ok(r.findings.some((f) => f.rule === 'security/dynamic-code' && f.file === 'src/run.ts'), r.findings.map((f) => f.rule).join());
  assert.ok(!r.notOurs.some((f) => /security|new-function/.test(f.rule)));
});

test('a listed file reached through a link is judged like any other, wherever on its way the link is', (t) => {
  const { dir } = made(t, { 'lay/src/deep/one.ts': loose }), away = makeTmp(t, 'laid-away');
  assert.equal(kept(dir, 'src/deep/one.ts'), false);
  renameSync(join(dir, 'src/deep'), join(away, 'deep'));
  symlinkSync(join(away, 'deep'), join(dir, 'src/deep'));
  assert.deepEqual([kept(dir, 'src/deep/one.ts'), kept(dir, LAID)], [true, false], 'a folder outside the repo');
  renameSync(join(dir, 'src'), join(dir, 'real'));
  symlinkSync('real', join(dir, 'src'));
  assert.equal(kept(dir, LAID), true, 'a folder inside the repo');
  const by = join(makeTmp(t, 'laid-by'), 'link'), { dir: whole } = made(t);
  symlinkSync(whole, by);
  assert.equal(kept(by, LAID), false, 'the repo itself may be opened through a link');
});

test('a list of another version, or two lists at once, leaves nothing new out and is red or not read', (t) => {
  const { dir, generator } = made(t), whole = readFileSync(join(dir, LIST), 'utf8');
  put(generator, { 'lay/src/mine.ts': loose });
  commit(generator);
  const next = join(makeTmp(t, 'laid-next'), 'app');
  execFileSync(process.execPath, [join(generator, 'bos/bin/new-os.mjs'), next, '--name', 'Proof']);
  put(dir, { 'src/mine.ts': loose, [LIST]: readFileSync(join(next, LIST), 'utf8') });
  assert.deepEqual(problems(dir), ['laid/not-the-pinned-list'], 'the honest list of the next version, before it is proven');
  put(dir, { [LIST]: whole, [`src/${LIST}`]: readFileSync(join(next, LIST), 'utf8') });
  assert.deepEqual([problems(dir), kept(dir, 'src/mine.ts'), kept(dir, LAID)], [[], true, false], 'a second list in a folder');
  const more = JSON.stringify(field(read(next, LIST), 'files'));
  put(dir, { [LIST]: `${whole.trimEnd().slice(0, -1)},"files":${more}}` });
  assert.deepEqual(problems(dir), ['laid/not-the-pinned-list'], 'two lists in one file');
  const lock = read(dir, 'kit.lock'), was = lock['params'];
  assert.ok(isRecord(was));
  put(dir, { [LIST]: whole, 'kit.lock': { ...lock, params: { ...was, laid: [was['laid'], was['laid']] } } });
  assert.equal(kept(dir, LAID), true, 'two pins');
});

test('one changed byte puts every rule back on a file', (t) => {
  const { dir } = made(t);
  assert.equal(kept(dir, LAID), false);
  put(dir, { [LAID]: `${loose}\n` });
  assert.equal(kept(dir, LAID), true);
  assert.deepEqual(problems(dir), []);
  assert.match(readLaid(dir).line([]), /; 1 more were changed here and are checked like your own$/);
});

test('a rule nobody named, and the kit\'s own findings, are never left out', (t) => {
  const { dir } = made(t);
  for (const rule of ['brand-new/rule', 'kit/drift', 'secret/generic', 'live/host-literal', 'law/blob-size', 'tool/failed', 'typecheck/TS2322',
    'locks/test-script', 'workflow/fail-on-skip', 'migrations/gap', 'gold/license-deny']) assert.equal(kept(dir, LAID, rule), true, rule);
});

test('what the generator\'s code starts by name is not told it is in the wrong place, and is judged for all it says', (t) => {
  const { dir } = made(t);
  for (const file of ['src/main.tsx', 'own/till/block.tsx']) {
    assert.deepEqual([kept(dir, file, 'layout/outside-slice'), kept(dir, file, 'dead/unused-export'), kept(dir, file)], [false, false, true], file);
  }
  assert.equal(kept(dir, 'src/extra.ts', 'layout/outside-slice'), true);
});

test('a path put on the list by hand is red, also when the version on the list goes up with it', async (t) => {
  const { dir } = made(t);
  put(dir, { 'src/mine.ts': loose });
  listed(dir, 'src/mine.ts');
  assert.deepEqual((await doctorReport(dir)).findings.map((f) => [f.file, f.rule]), [[LIST, 'laid/not-the-pinned-list']]);
  assert.match(readLaid(dir).problems[0]?.message ?? '', / with 2 files, now [0-9a-f]{16} with 3/);
  listed(dir, 'src/mine.ts', { kit: '0123456789abcdef' });
  assert.deepEqual(problems(dir), ['laid/not-the-pinned-list']);
  assert.match(readLaid(dir).line([]), /set aside on a list nobody has proven, so this run is red$/);
  sync(dir);
  assert.deepEqual(problems(dir), ['laid/not-the-pinned-list'], 'a sync of the kit pins no list');
  put(dir, { [LIST]: '{}' });
  assert.deepEqual([problems(dir), kept(dir, LAID)], [['laid/not-the-pinned-list'], true], 'no list, nothing left out');
});

test('a list counts only while kit.lock pins it, and never for the kit\'s own files, a dot folder or a path written round about', (t) => {
  const { dir } = made(t), lock = read(dir, 'kit.lock'), was = lock['params'];
  assert.ok(isRecord(was));
  for (const path of ['package.json', 'MAP.md', '.github/workflows/verify.yml', '.agents/siso-kit.ts', 'src/../package.json']) {
    listed(dir, path);
    assert.deepEqual([problems(dir), kept(dir, path)], [[], true], path);
  }
  const { laid: pin, ...unpinned } = was;
  assert.equal(laidPinProblem(pin), null);
  assert.match(laidPinProblem({ ...(isRecord(pin) ? pin : {}), list: 'other.json' }) ?? '', /no list/);
  assert.match(laidPinProblem({ list: LIST }) ?? '', /needs list, version, files and sha256/);
  put(dir, { 'kit.lock': { ...lock, params: unpinned } });
  assert.equal(kept(dir, LAID), true);
  assert.match(readLaid(dir).line([]), /nothing left out.*laid \. --generator/);
});

test('the same list written in another order is still the pinned one', (t) => {
  const { dir } = made(t), doc = read(dir, LIST), files = doc['files'];
  assert.ok(isRecord(files));
  put(dir, { [LIST]: { ...doc, files: Object.fromEntries(Object.entries(files).toReversed()) } });
  assert.deepEqual([problems(dir), kept(dir, LAID)], [[], false]);
});

test('a refusal names five files, and counts only those it does not name', (t) => {
  const { dir, generator } = made(t);
  const refused = (n: number): string => {
    put(dir, { [`src/m${n}.ts`]: loose });
    listed(dir, `src/m${n}.ts`);
    return laid(dir, generator).stdout;
  };
  for (const n of [1, 2, 3, 4]) {
    put(dir, { [`src/m${n}.ts`]: loose });
    listed(dir, `src/m${n}.ts`);
  }
  assert.match(refused(5), /does not lay src\/m1\.ts, src\/m2\.ts, src\/m3\.ts, src\/m4\.ts, src\/m5\.ts like that/);
  assert.match(refused(6), /src\/m5\.ts and 1 more like that/);
});

test('a hash too short to name one file is refused', (t) => {
  const { dir } = made(t), files = field(read(dir, LIST), 'files');
  assert.ok(isRecord(files));
  put(dir, { [LIST]: { kit: '0123456789abcdef', files: { ...files, [LAID]: '' } } });
  assert.match(readLaid(dir).problems[0]?.message ?? '', /24 or more hex letters/);
});

test('after an update the generator is run again, and only a list it lays itself is pinned', (t) => {
  const { dir, generator } = made(t), was = version(generator);
  const pin = (): unknown => field(field(field(read(dir, 'kit.lock'), 'params'), 'laid'), 'version');
  put(generator, { 'lay/src/new.ts': loose });
  commit(generator);
  const next = version(generator);
  put(dir, { 'src/new.ts': loose, 'src/mine.ts': loose });
  listed(dir, 'src/new.ts', { kit: next });
  const honest = readFileSync(join(dir, LIST), 'utf8');
  listed(dir, 'src/mine.ts');
  const forged = laid(dir, generator);
  assert.deepEqual([forged.status, pin()], [1, was]);
  assert.match(forged.stdout, /refused: Business OS [0-9a-f]{16} does not lay src\/mine\.ts like that/);
  put(dir, { [LIST]: honest });
  assert.deepEqual(problems(dir), ['laid/not-the-pinned-list']);
  const launcher = '.agents/siso-kit.ts', edited = `${readFileSync(join(dir, launcher), 'utf8')}// ours\n`;
  put(dir, { [launcher]: edited });
  const ok = laid(dir, generator);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, new RegExp(`^laid: Business OS ${next} laid 3 files again, each as listed; kit\\.lock pins that list$`, 'm'));
  assert.equal(readFileSync(join(dir, launcher), 'utf8'), edited, 'pinning a list throws away no local edit of a kit file');
  assert.deepEqual([pin(), problems(dir), kept(dir, 'src/new.ts'), kept(dir, 'src/mine.ts')], [next, [], false, true]);
  put(dir, { [LIST]: { ...read(dir, LIST), kit: was } });
  assert.deepEqual(problems(dir), ['laid/not-the-pinned-list'], 'the version alone');
  assert.match(laid(dir, generator).stdout, new RegExp(`refused: this repo is on Business OS ${was} and .* is ${next}: get that version`));
  assert.match(laid(dir, join(generator, 'lay')).stdout, /refused: .*new-os\.mjs is not there/);
  assert.equal(runTs('bin/siso-kit.ts', ['laid', dir]).status, 2);
});

test('a generator is known by what its folder holds: handed out without git it still proves a list, and edited by hand it does not', (t) => {
  const { dir, generator } = made(t), copy = join(makeTmp(t, 'laid-copy'), 'kit');
  chmodSync(join(generator, 'bos/bin/new-os.mjs'), 0o755);
  symlinkSync('bos/bin', join(generator, 'tools'));
  commit(generator);
  const is = version(generator);
  put(dir, { [LIST]: { ...read(dir, LIST), kit: is } });
  cpSync(generator, copy, { recursive: true, verbatimSymlinks: true, filter: (from) => !from.endsWith('.git') });
  const ok = runTs('bin/siso-kit.ts', ['laid', dir, '--generator', copy], { env: { KIT_IS: is } });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  put(generator, { '.git/info/exclude': 'node_modules\n', 'node_modules/x.js': loose });
  assert.equal(laid(dir, generator).status, 0, 'what git ignores in a checkout is not part of the version');
  put(dir, { [LIST]: { ...read(dir, LIST), kit: is.slice(0, 11) } });
  const short = runTs('bin/siso-kit.ts', ['laid', dir, '--generator', generator], { env: { KIT_IS: is.slice(0, 11) } }).stdout;
  assert.match(short, /refused: this repo is on /, 'a version too short names more than one generator');
  put(dir, { [LIST]: { ...read(dir, LIST), kit: is } });
  for (const at of [generator, copy]) {
    put(at, { 'lay/src/mine.ts': loose });
    const edited = runTs('bin/siso-kit.ts', ['laid', dir, '--generator', at], { env: { KIT_IS: is } }).stdout;
    assert.match(edited, /refused: this repo is on .* and .* is [0-9a-f]{16}: get/, at);
  }
});
