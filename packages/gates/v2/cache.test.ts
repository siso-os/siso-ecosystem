import assert from 'node:assert/strict';
import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BATTERY_BASE, variants } from '../../../test/corpus/bypass-variants.ts';
import { onePass } from '../../engine/index.ts';
import { openContents, tidy, type cachePathOf } from './cache.ts';
import { openPacks } from './packs.ts';
import { runV2 } from './engine.ts';

// Use fresh processes so a worker edit changes the loaded module, without modifying the real kit.
function isolatedKit(root: string): string {
  const kit = join(root, 'kit');
  for (const path of ['package.json', 'sgconfig.yml', 'packages/gates', 'packages/lint', 'packages/contract', 'packages/scan', 'packages/engine']) {
    cpSync(new URL('../../../' + path, import.meta.url), join(kit, path), { recursive: true });
  }
  const bin = join(kit, 'node_modules/.bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'ast-grep'), '#!/bin/sh\necho scan >> "$COUNTER"\necho "[]"\n', { mode: 0o755 });
  writeFileSync(join(bin, 'oxlint'), '#!/bin/sh\necho \'{"diagnostics":[]}\'\n', { mode: 0o755 });
  return kit;
}

const SUSPECT = 'try { go(); } catch { }\n';
/** Something the engine leaves to ast-grep, whose stand-in counts and says nothing. */
const OPEN = '/* never closed\n';
/** The engine where a program with this cache folder looks for it, so nothing is downloaded. */
async function engineIn(cache: string): Promise<void> {
  const got = await onePass(fileURLToPath(new URL('../../../', import.meta.url)), null);
  assert.ok('bin' in got, JSON.stringify(got));
  cpSync(got.bin, join(cache, 'siso-one-pass', basename(dirname(got.bin)), 'onepass'));
}

function probe(kit: string, repo: string, env: NodeJS.ProcessEnv, ...paths: string[]): string {
  return execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { runV2 } from './packages/gates/v2/engine.ts';
    const paths = process.argv.length > 2 ? new Set(process.argv.slice(2)) : undefined;
    const result = await runV2({ repo: process.argv[1], today: '2026-12-10', v1: false, paths });
    console.log(result.findings.map(f => f.rule).join(','));
  `, repo, ...paths], { cwd: kit, env, encoding: 'utf8' }).trim();
}

test('a warm cache discards findings when the loaded JS analyzer changes at fixed size and mtime', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'v2-analyzer-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const kit = isolatedKit(root), repo = makeRepo(root), worker = join(kit, 'packages/gates/v2/file-pass.ts');
  const env = { ...process.env, SISO_GATES_CACHE_DIR: join(root, 'cache'), SISO_LIVE_HOSTS: 'probe.invalid',
    SISO_GATES_NO_CACHE: '0', SISO_DOCTOR_NO_CACHE: '0', COUNTER: join(root, 'counter') };
  writeFileSync(join(repo, 'src/ok.ts'), `export const add = "probe.invalid";\n${OPEN}`);
  const run = (): string => probe(kit, repo, env);
  utimesSync(worker, 1000, 1000);
  assert.equal(run(), 'live/host-literal');
  assert.equal(run(), 'live/host-literal');
  assert.equal(readFileSync(env.COUNTER, 'utf8'), 'scan\n');
  writeFileSync(worker, readFileSync(worker, 'utf8').replace('live/host-literal', 'live/host-changed'));
  utimesSync(worker, 1000, 1000);
  assert.equal(probe(kit, repo, { ...env, SISO_GATES_NO_CACHE: '1' }), 'live/host-changed');
  assert.equal(run(), 'live/host-changed');
});

test('no engine: exit 1 and a line that says it is the machine and what mends it; with one in the cache no network is needed', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'v2-no-engine-')), away = join(root, 'away.mjs');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const kit = isolatedKit(root), repo = makeRepo(root);
  writeFileSync(away, "globalThis.fetch = () => Promise.reject(new Error('no network'));\n");
  const env = { ...process.env, XDG_CACHE_HOME: root, COUNTER: join(root, 'counter'), NODE_OPTIONS: `--import=${pathToFileURL(away).href}` };
  const cli = [join(kit, 'packages/gates/bin/siso-gates.ts'), '--repo', repo];
  const run = (): SpawnSyncReturns<string> => spawnSync(process.execPath, cli, { env, encoding: 'utf8' });
  const none = run();
  assert.equal(none.status, 1);
  assert.match(none.stderr, /^FAIL gates: this machine has no engine: its binary could not be fetched \(no network\)\. That is the machine, not your code\. /);
  assert.match(none.stderr, / Mend it: cd \S+ && node bin\/siso-one-pass\.ts fetch\n$/);
  assert.doesNotMatch(none.stdout, /PASS|every gate clean/);
  await engineIn(root);
  const some = run();
  assert.equal(some.status, 0, some.stdout + some.stderr);
});

test('scoped and full runs share entries across lanes without leaking other paths or evicting prior versions', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'v2-lanes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const kit = isolatedKit(root), repo = makeRepo(root), other = makeRepo(join(root, 'other'));
  await engineIn(root);
  const counter = join(root, 'counter'), cache = join(root, 'siso/gates');
  const env = { ...process.env, XDG_CACHE_HOME: root, SISO_GATES_CACHE_DIR: '', SISO_LIVE_HOSTS: 'probe.invalid',
    SISO_GATES_NO_CACHE: '0', SISO_DOCTOR_NO_CACHE: '0', COUNTER: counter };
  const run = (dir: string, ...paths: string[]): string => probe(kit, dir, env, ...paths);
  const scans = (): number => readFileSync(counter, 'utf8').trim().split('\n').length;
  const file = 'src/ok.ts', original = `export const add = "probe.invalid";\n${OPEN}`;
  for (const dir of [repo, other]) {
    writeFileSync(join(dir, 'src/index.ts'), `export { add } from "./ok.ts";\n${OPEN}`);
    writeFileSync(join(dir, file), original);
    utimesSync(join(dir, file), 1000, 1000);
  }
  assert.equal(run(repo, file), 'live/host-literal');
  assert.ok(existsSync(cache));
  assert.equal(run(other, file), 'live/host-literal');
  assert.equal(scans(), 1, 'scoped hit on the second lane');
  assert.equal(run(other), 'live/host-literal');
  assert.equal(run(repo, 'src/index.ts'), '');
  assert.equal(scans(), 2, 'full run populated the sibling');
  writeFileSync(join(other, file), original.replace('probe', 'other'));
  utimesSync(join(other, file), 1000, 1000);
  assert.equal(run(other, file), '');
  assert.equal(run(repo), 'live/host-literal');
  assert.equal(scans(), 3, 'same-stat edit invalidated only the changed file');
  for (const name of readdirSync(cache, { recursive: true, encoding: 'utf8' })) if (name.endsWith('.json')) writeFileSync(join(cache, name), '{}');
  assert.equal(run(repo), 'live/host-literal');
  assert.equal(scans(), 4, 'corrupt entries are misses');
});

test('cache identity follows nested rules, transitive dependencies and tool bytes independently of timestamps and paths', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'v2-key-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const kit = isolatedKit(root), bin = join(kit, 'node_modules/.bin/oxlint');
  const rule = 'packages/gates/v2/structural/nested/check.yml', binding = 'node_modules/@oxlint/binding-test/oxlint.node';
  mkdirSync(join(kit, 'node_modules/oxlint/bin'), { recursive: true });
  mkdirSync(join(kit, 'node_modules/@oxlint/binding-test'), { recursive: true });
  writeFileSync(join(kit, binding), 'binding');
  cpSync(bin, join(kit, 'node_modules/oxlint/bin/oxlint'));
  rmSync(bin);
  symlinkSync('../oxlint/bin/oxlint', bin);
  const launcher = join(kit, 'node_modules/.bin/ast-grep'), native = 'node_modules/@ast-grep/cli-test/ast-grep';
  for (const d of ['cli', 'cli-test']) mkdirSync(join(kit, 'node_modules/@ast-grep', d), { recursive: true });
  cpSync(launcher, join(kit, 'node_modules/@ast-grep/cli/ast-grep'));
  writeFileSync(join(kit, native), 'native');
  rmSync(launcher);
  symlinkSync('../@ast-grep/cli/ast-grep', launcher);
  mkdirSync(join(kit, 'packages/gates/v2/structural/nested'));
  writeFileSync(join(kit, rule), 'id: sample\n');
  const { cachePathOf: key }: { cachePathOf: typeof cachePathOf } = await import(join(kit, 'packages/gates/v2/cache.ts'));
  const env = { SISO_GATES_CACHE_DIR: join(root, 'override'), XDG_CACHE_HOME: root };
  const baseline = key(kit, env, 'config');
  assert.ok(baseline?.startsWith(env.SISO_GATES_CACHE_DIR));
  for (const rel of [rule, 'packages/scan/lex.ts', 'packages/contract/narrow.ts', 'node_modules/.bin/ast-grep', 'node_modules/.bin/oxlint', binding, native,
    'packages/gates/v2/sgconfig.yml', 'packages/lint/oxlint.json', 'packages/lint/ast-grep/rules/ban-empty-catch.yml', 'packages/engine/pin.json',
    'sgconfig.yml']) {
    const path = join(kit, rel), text = readFileSync(path, 'utf8');
    utimesSync(path, 1000, 1000);
    assert.equal(key(kit, env, 'config'), baseline);
    writeFileSync(path, '!' + text.slice(1));
    utimesSync(path, 1000, 1000);
    assert.notEqual(key(kit, env, 'config'), baseline, rel);
    writeFileSync(path, text);
    assert.equal(key(kit, env, 'config'), baseline);
  }
  const unrelatedPkg = join(kit, 'node_modules/unrelated-pkg');
  mkdirSync(unrelatedPkg, { recursive: true });
  writeFileSync(join(unrelatedPkg, 'index.js'), 'export const x = 1;\n');
  assert.equal(key(kit, env, 'config'), baseline, 'unrelated node_modules package must not affect cache key');
  writeFileSync(join(kit, 'unrelated.txt'), 'not an input\n');
  assert.equal(key(kit, env, 'config'), baseline, 'unrelated kit root file must not affect cache key');
  const was = process.env['NAPI_RS_NATIVE_LIBRARY_PATH'];
  process.env['NAPI_RS_NATIVE_LIBRARY_PATH'] = join(root, 'x.node');
  assert.equal(key(kit, env, 'config'), null, 'another native oxlint than the installed one');
  if (was === undefined) delete process.env['NAPI_RS_NATIVE_LIBRARY_PATH']; else process.env['NAPI_RS_NATIVE_LIBRARY_PATH'] = was;
  rmSync(launcher);
  assert.equal(key(kit, env, 'config'), null);
});

test('repository findings stay fresh when only an ignored lock list changes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'v2-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = makeRepo(root), opts = { repo, today: '2026-12-10', env: { SISO_GATES_CACHE_DIR: join(root, 'cache') } };
  writeFileSync(join(repo, 'gates.config.json'), '{"frozen":{"lockLists":["anchors.list"]}}\n');
  writeFileSync(join(repo, '.gitignore'), 'anchors.list\n');
  writeFileSync(join(repo, 'anchors.list'), 'api src/ok.ts:1 export const add\n');
  const missing = async (): Promise<boolean> => (await runV2(opts)).findings.some(f => f.rule === 'anchor-lock/anchor-gone');
  assert.equal(await missing(), false);
  writeFileSync(join(repo, 'anchors.list'), 'api src/ok.ts:1 export const sub\n');
  assert.equal(await missing(), true);
  assert.equal((await runV2({ ...opts, paths: new Set(['src/ok.ts']) })).findings.some(f => f.rule === 'anchor-lock/anchor-gone'), false);
});

function makeRepo(root: string): string {
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'package.json'), '{"name":"cache-probe","type":"module"}\n');
  writeFileSync(join(repo, 'gates.config.json'), '{"exemptions":{"max":2},"exclude":[]}\n');
  writeFileSync(join(repo, 'src/ok.ts'), 'export const add = (a: number, b: number): number => a + b;\n');
  writeFileSync(join(repo, 'src/index.ts'), 'export { add } from "./ok.ts";\n');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: repo });
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
  return repo;
}

test('gates-v2 incremental cache: warm matches cold, single-file edit invalidates cleanly, SISO_GATES_NO_CACHE bypasses', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'v2-cache-t-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = makeRepo(root);
  const cacheDir = join(root, 'cache');
  const env = { ...process.env, SISO_GATES_CACHE_DIR: cacheDir };
  const today = '2026-12-10';

  const cold = await runV2({ repo, today, env, includeKitAstGrep: true });
  const warm = await runV2({ repo, today, env, includeKitAstGrep: true });
  assert.deepEqual(warm.findings, cold.findings);
  assert.deepEqual(warm.kitAstGrep, cold.kitAstGrep);
  assert.ok(existsSync(cacheDir), 'cache directory written');

  // Inject a real violation into one file: incremental cache must detect it immediately.
  writeFileSync(join(repo, 'src/ok.ts'), 'export const add = (a: any, b: number): number => a + b;\n');
  const edited = await runV2({ repo, today, env, includeKitAstGrep: true });
  assert.ok(edited.findings.some((f) => f.file === 'src/ok.ts' && f.rule === 'types/explicit-any'), 'edited file re-linted');

  // Fix the file with a valid siso-exempt comment: cache schema preserves exemptions cleanly across runs.
  writeFileSync(join(repo, 'src/ok.ts'),
    '// siso-exempt(types/explicit-any): reason="testing exemption cache round-trip" expires=2027-01-10\n'
    + 'export const add = (a: any, b: number): number => a + b;\n');
  const ex1 = await runV2({ repo, today, env, includeKitAstGrep: true });
  const packs = (): string[] => readdirSync(cacheDir, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.pack.json'))
    .map((f) => `${f} ${statSync(join(cacheDir, f)).ino}`).toSorted();
  const learned = packs();
  const ex2 = await runV2({ repo, today, env, includeKitAstGrep: true });
  assert.equal(ex1.exemptions.length, 1);
  assert.deepEqual(ex2.exemptions, ex1.exemptions);
  assert.deepEqual(packs(), learned, 'an answer for this day only is found again on the same day');
  assert.deepEqual(ex2.findings, ex1.findings);

  // SISO_GATES_NO_CACHE=1 produces exact same findings as cached run.
  const noCache = await runV2({ repo, today, env: { ...env, SISO_GATES_NO_CACHE: '1' }, includeKitAstGrep: true });
  assert.deepEqual(noCache.findings, ex2.findings);
  for (const off of [{ noCache: true }, { env: { ...env, SISO_GATES_NO_CACHE: '1' } }, { env: { ...env, SISO_DOCTOR_NO_CACHE: '1' } }]) {
    rmSync(cacheDir, { recursive: true, force: true });
    await runV2({ repo, today, env, ...off });
    assert.equal(existsSync(cacheDir), false, 'a run without the cache neither reads nor fills it');
  }
  assert.equal(readFileSync(join(repo, 'src/index.ts'), 'utf8').includes('add'), true);
});

test('packs: runs beside each other lose nothing, many become one, and a changed byte is a miss', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'v2-packs-')), dir = join(root, 'key');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const key = (n: number): string => String(n).padStart(64, '0');
  const beside = [1, 2].map(() => openPacks(dir)); // both opened before either wrote
  for (const [i, e] of beside.entries()) e.add(new Map([[key(i), { n: i }]]));
  assert.deepEqual([0, 1].map((n) => openPacks(dir).get(key(n))), [{ n: 0 }, { n: 1 }]);
  const files = (): number => readdirSync(dir).length;
  for (let n = 2; n < 16; n++) openPacks(dir).add(new Map([[key(n), { n }]]));
  assert.equal(files(), 16);
  openPacks(dir).add(new Map([[key(16), { n: 16 }]]));
  assert.equal(files(), 1, 'sixteen packs and what this run learned are one');
  for (let n = 17; n < 20; n++) openPacks(dir).add(new Map([[key(n), { n }]]));
  for (let n = 0; n < 20; n++) assert.deepEqual(openPacks(dir).get(key(n)), { n });
  assert.equal(openPacks(dir).get(key(99)), null);
  for (const name of readdirSync(dir)) {
    const text = readFileSync(join(dir, name), 'utf8');
    writeFileSync(join(dir, name), text.replaceAll('"n":7', '"n":8'));
  }
  assert.equal(openPacks(dir).get(key(7)), null);
});

test('packs: when there is no room for all, what a run asked for stays and the oldest goes', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-room-')), key = (n: number): string => String(n).padStart(64, '0');
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  for (let n = 0; n < 16; n++) {
    const had = new Set(readdirSync(dir));
    openPacks(dir).add(new Map([[key(n), { n }]]));
    for (const f of readdirSync(dir)) if (!had.has(f)) utimesSync(join(dir, f), 1000 + n, 1000 + n);
  }
  symlinkSync('gone', join(dir, 'gone.pack.json')); // as one that another run took away in between
  const run = openPacks(dir, 72 + 5 * 73); // just enough for six
  assert.deepEqual(run.get(key(0)), { n: 0 });
  run.add(new Map([[key(99), { n: 99 }]]));
  const now = openPacks(dir);
  assert.equal(readdirSync(dir).length, 1);
  assert.deepEqual([0, 1, 10, 11, 12, 13, 14, 15, 99].map((n) => now.get(key(n)) !== null), [true, false, false, true, true, true, true, true, true]);
});

test('tidy: a key no run used for a week goes, and so does the seventeenth; this one and anything else stay', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'v2-tidy-')), now = Math.floor(Date.now() / 1000) * 1000;
  const name = (n: number): string => n.toString(16).padStart(64, '0');
  t.after(() => { rmSync(base, { recursive: true, force: true }); });
  const make = (n: string, daysAgo: number): void => {
    mkdirSync(join(base, n)); writeFileSync(join(base, n, 'x.pack.json'), '');
    utimesSync(join(base, n), now / 1000 - daysAgo * 86_400, now / 1000 - daysAgo * 86_400);
  };
  for (let n = 0; n < 17; n++) make(name(n), n * 5 % 17 / 10); // the names say nothing of the ages: 10 is the oldest, 16 is this one
  make(name(77), 8); make('something-else', 99);
  tidy(join(base, name(16)), now);
  assert.equal(statSync(join(base, name(16))).mtimeMs, now, 'this one is in use now');
  const left = new Set(readdirSync(base));
  assert.deepEqual([name(0), name(14), name(10), name(16), name(77), 'something-else'].map((n) => left.has(n)), [true, true, false, true, false, true]);
});

test('tidy: a key last used exactly a week ago stays', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'v2-week-')), now = 1_800_000_000_000, old = join(base, 'a'.repeat(64));
  t.after(() => { rmSync(base, { recursive: true, force: true }); });
  mkdirSync(old);
  symlinkSync('gone', join(base, 'c'.repeat(64))); // as one that another run took away in between
  for (const [seconds, stays] of [[0, true], [1, false]] as const) {
    utimesSync(old, now / 1000 - 7 * 86_400 - seconds, now / 1000 - 7 * 86_400 - seconds);
    tidy(join(base, 'b'.repeat(64)), now);
    assert.equal(existsSync(old), stays);
  }
});

test('a rule of the kit says nothing of a file that git tracks and ignores: that it is tracked is its finding', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'v2-ignored-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  const repo = makeRepo(root), files = ['src/seen.ts', 'src/built.ts'];
  for (const f of files) writeFileSync(join(repo, f), SUSPECT);
  execFileSync('git', ['add', '-A'], { cwd: repo });
  writeFileSync(join(repo, '.gitignore'), 'src/built.ts\n');
  const r = await runV2({ repo, today: '2026-12-10', noCache: true, includeKitAstGrep: true });
  assert.deepEqual(r.trackedIgnored, ['src/built.ts']);
  assert.deepEqual([...new Set(r.kitAstGrep.map((f) => f.file))], ['src/seen.ts']);
});

test('a second lane: every mistake planted after the first lane filled the cache is red, as without a cache', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'v2-second-lane-')), planted = variants();
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  const lane = (name: string, files: Readonly<Record<string, string>>): string => {
    const dir = join(root, name);
    for (const [f, text] of Object.entries({ ...BATTERY_BASE, ...files })) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), text);
    }
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['add', '-A', '-f'], { cwd: dir });
    return dir;
  };
  const bad = Object.assign({}, ...planted.map((v) => v.files)) as Record<string, string>;
  const good = Object.fromEntries(Object.keys(bad).map((f) => [f, f.endsWith('.json') ? '{}\n' : '\n']));
  const run = (repo: string, no: string) => runV2({ repo, today: '2026-12-09', includeKitAstGrep: true,
    env: { ...process.env, SISO_GATES_CACHE_DIR: join(root, 'cache'), SISO_GATES_NO_CACHE: no, SISO_DOCTOR_NO_CACHE: '0' } });
  const first = lane('first', good), second = lane('second', bad);
  await run(first, '0');
  const alone = await run(second, '1'), shared = await run(second, '0'), again = await run(second, '0');
  const rows = (r: typeof alone): string[] => [...r.findings, ...r.kitAstGrep, ...r.suppressed].map((f) => `${f.file}:${f.line} ${f.rule}`).toSorted();
  for (const r of [shared, again]) assert.deepEqual(rows(r), rows(alone));
  const missed = planted.filter((v) => !again.findings.some((f) => f.file === v.target && v.rules.test(f.rule)));
  assert.deepEqual(missed.map((v) => v.id), []);
  assert.equal(planted.length, 75);
});

test('another day: a file without a waiver keeps its answer, and a waiver that ran out is red', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'v2-days-')), cache = join(root, 'cache');
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  const repo = makeRepo(root), env = { ...process.env, SISO_GATES_CACHE_DIR: cache, SISO_GATES_NO_CACHE: '0', SISO_DOCTOR_NO_CACHE: '0' };
  writeFileSync(join(repo, 'src/ok.ts'), '// siso-exempt(types/explicit-any): reason="testing a waiver that runs out" expires=2026-12-20\n'
    + 'export const add = (a: any, b: number): number => a + b;\n');
  const on = async (today: string): Promise<string[]> => (await runV2({ repo, today, env })).findings.map((f) => f.rule);
  const kept = (): number => readdirSync(cache, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.pack.json'))
    .reduce((n, f) => n + readFileSync(join(cache, f), 'utf8').trim().split('\n').length - 1, 0);
  assert.ok(!(await on('2026-12-10')).includes('exemptions/expired'));
  const before = kept();
  assert.ok((await on('2026-12-21')).includes('exemptions/expired'));
  assert.equal(kept(), before + 1, 'only the file with the waiver was looked at again');
});

test('contents: a settled file is not read again, and an edit that keeps its size and mtime is still seen', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'v2-contents-')), dir = join(root, 'cache/key'), file = join(root, 'a.ts');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let later = 0;
  const once = (): string => { const c = openContents(dir, root, () => Date.now() + later), hash = c.of('a.ts'); c.save(); return hash; };
  writeFileSync(file, 'one'); utimesSync(file, 1000, 1000);
  const one = once();
  writeFileSync(file, 'two'); utimesSync(file, 1000, 1000);
  const two = once();
  assert.notEqual(two, one, 'a file just touched is read every time');
  later = 2100;
  assert.equal(once(), two);
  const kept = readdirSync(join(root, 'cache')).find((n) => n.startsWith('.contents-'));
  assert.ok(kept);
  writeFileSync(join(root, 'cache', kept), readFileSync(join(root, 'cache', kept), 'utf8').replace(two, 'remembered'));
  assert.equal(once(), 'remembered');
  rmSync(join(root, 'cache', kept));
  openContents(dir, root).save();
  assert.equal(existsSync(join(root, 'cache', kept)), false, 'nothing learned, nothing written');
  assert.equal(once(), two);
  writeFileSync(file, 'six'); utimesSync(file, 1000, 1000);
  assert.notEqual(once(), 'remembered');
});

test('digest: an unsettled >=1 MiB binary is neither persisted nor trusted from .bin-hashes; a settled one is', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'v2-digest-racy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const kit = isolatedKit(root), cacheDir = join(root, 'cache'), binFile = join(cacheDir, '.bin-hashes');
  const ast = join(kit, 'node_modules/.bin/ast-grep'), realAst = realpathSync(ast);
  const env = { SISO_GATES_CACHE_DIR: cacheDir, XDG_CACHE_HOME: root };
  const body = (ch: string): string => `#!/bin/sh\n#${ch.repeat(1_048_600)}\n`;
  const { cachePathOf: key }: { cachePathOf: typeof cachePathOf } = await import(join(kit, 'packages/gates/v2/cache.ts'));

  // 1. Freshly written (unsettled): must not persist to .bin-hashes.
  writeFileSync(ast, body('a'), { mode: 0o755 });
  utimesSync(ast, 1000, 1000);
  const now = Date.now();
  const unsettledA = key(kit, env, 'cfg', () => now);
  assert.ok(unsettledA);
  assert.equal(existsSync(binFile), false, 'unsettled >=1 MiB file must not write .bin-hashes');

  // 2. Seed matching nanosecond stamp in .bin-hashes: unsettled read must ignore it (and HASH_MEMO) and see same-size edits.
  const stampOf = (p: string): string => {
    const { dev, ino, size, mtimeNs, ctimeNs } = statSync(p, { bigint: true });
    return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
  };
  const stamp = stampOf(realAst);
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(binFile, JSON.stringify({ [realAst]: { stamp, hash: '0'.repeat(64) } }));
  const unsettledSeeded = key(kit, env, 'cfg', () => now);
  assert.equal(unsettledSeeded, unsettledA, 'unsettled file must not trust seeded .bin-hashes');
  assert.equal(JSON.parse(readFileSync(binFile, 'utf8'))[realAst].hash, '0'.repeat(64), 'unsettled call must not overwrite .bin-hashes');

  writeFileSync(ast, body('b'), { mode: 0o755 });
  utimesSync(ast, 1000, 1000);
  const unsettledB = key(kit, env, 'cfg', () => now);
  assert.notEqual(unsettledB, unsettledA, 'unsettled same-size/same-mtime edit must not hit HASH_MEMO');

  // 3. Settled (>2s past ctime): trusts matching .bin-hashes entry.
  const stampB = stampOf(realAst);
  writeFileSync(binFile, JSON.stringify({ [realAst]: { stamp: stampB, hash: 'f'.repeat(64) } }));
  const settledSeeded = key(kit, env, 'cfg', () => Date.now() + 2_100);
  assert.notEqual(settledSeeded, unsettledB, 'settled file must trust matching .bin-hashes entry');

  // 4. Settled miss: persists exact bigint stamp to .bin-hashes on a fresh binary.
  writeFileSync(ast, body('c'), { mode: 0o755 });
  utimesSync(ast, 1000, 1000);
  rmSync(binFile, { force: true });
  const settledClock = () => Date.now() + 2_100;
  const settledC = key(kit, env, 'cfg', settledClock);
  assert.ok(settledC);
  const saved = JSON.parse(readFileSync(binFile, 'utf8'));
  assert.equal(saved[realAst]?.stamp, stampOf(realAst));

  // 5. Exact 1 MiB (1_048_576 bytes) boundary: settled miss writes .bin-hashes and populates HASH_MEMO; cold settled hit reads .bin-hashes.
  const exactRoot = join(root, 'exact'), exactKit = isolatedKit(exactRoot), exactCache = join(exactRoot, 'cache');
  const exactBinFile = join(exactCache, '.bin-hashes'), exactAst = join(exactKit, 'node_modules/.bin/ast-grep');
  const exactReal = realpathSync(exactAst), exactEnv = { SISO_GATES_CACHE_DIR: exactCache, XDG_CACHE_HOME: exactRoot };
  const exactBody = Buffer.alloc(1_048_576, 0x61);
  exactBody.write('#!/bin/sh\n#', 0);
  assert.equal(exactBody.length, 1_048_576);
  writeFileSync(exactAst, exactBody, { mode: 0o755 });
  utimesSync(exactAst, 1000, 1000);
  const { cachePathOf: exactKey }: { cachePathOf: typeof cachePathOf } = await import(join(exactKit, 'packages/gates/v2/cache.ts'));
  const exactStamp = stampOf(exactReal);
  const exactFirst = exactKey(exactKit, exactEnv, 'cfg', settledClock);
  assert.ok(exactFirst);
  assert.equal(JSON.parse(readFileSync(exactBinFile, 'utf8'))[exactReal]?.stamp, exactStamp, 'exact 1 MiB binary must persist to .bin-hashes');
  writeFileSync(exactBinFile, JSON.stringify({ [exactReal]: { stamp: exactStamp, hash: 'e'.repeat(64) } }));
  assert.equal(exactKey(exactKit, exactEnv, 'cfg', settledClock), exactFirst, 'HASH_MEMO must serve settled digest without re-reading .bin-hashes');

  const exactRoot2 = join(root, 'exact2'), exactKit2 = isolatedKit(exactRoot2), exactCache2 = join(exactRoot2, 'cache');
  const exactBinFile2 = join(exactCache2, '.bin-hashes'), exactAst2 = join(exactKit2, 'node_modules/.bin/ast-grep');
  const exactReal2 = realpathSync(exactAst2), exactEnv2 = { SISO_GATES_CACHE_DIR: exactCache2, XDG_CACHE_HOME: exactRoot2 };
  writeFileSync(exactAst2, exactBody, { mode: 0o755 });
  utimesSync(exactAst2, 1000, 1000);
  const { cachePathOf: exactKey2 }: { cachePathOf: typeof cachePathOf } = await import(join(exactKit2, 'packages/gates/v2/cache.ts'));
  const racyExactClock = (): number => Number(statSync(exactReal2, { bigint: true }).ctimeNs / 1_000_000n) + 1_000;
  const exactUnsettled = exactKey2(exactKit2, exactEnv2, 'cfg', racyExactClock);
  mkdirSync(exactCache2, { recursive: true });
  writeFileSync(exactBinFile2, JSON.stringify({ [exactReal2]: { stamp: stampOf(exactReal2), hash: 'f'.repeat(64) } }));
  assert.notEqual(exactKey2(exactKit2, exactEnv2, 'cfg', settledClock), exactUnsettled, 'exact 1 MiB binary must trust seeded .bin-hashes');
});
