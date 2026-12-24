import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openContents, type cachePathOf } from './cache.ts';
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
  const kit = isolatedKit(root), repo = makeRepo(root), worker = join(kit, 'packages/gates/v2/js-worker.ts');
  const env = { ...process.env, SISO_GATES_CACHE_DIR: join(root, 'cache'), SISO_LIVE_HOSTS: 'probe.invalid',
    SISO_GATES_NO_CACHE: '0', SISO_DOCTOR_NO_CACHE: '0', COUNTER: join(root, 'counter') };
  writeFileSync(join(repo, 'src/ok.ts'), 'export const add = "probe.invalid";\n');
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

test('scoped and full runs share entries across lanes without leaking other paths or evicting prior versions', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'v2-lanes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const kit = isolatedKit(root), repo = makeRepo(root), other = makeRepo(join(root, 'other'));
  const counter = join(root, 'counter'), cache = join(root, 'siso/gates');
  const env = { ...process.env, XDG_CACHE_HOME: root, SISO_GATES_CACHE_DIR: '', SISO_LIVE_HOSTS: 'probe.invalid',
    SISO_GATES_NO_CACHE: '0', SISO_DOCTOR_NO_CACHE: '0', COUNTER: counter };
  const run = (dir: string, ...paths: string[]): string => probe(kit, dir, env, ...paths);
  const scans = (): number => readFileSync(counter, 'utf8').trim().split('\n').length;
  const file = 'src/ok.ts', original = 'export const add = "probe.invalid";\n';
  for (const dir of [repo, other]) { writeFileSync(join(dir, file), original); utimesSync(join(dir, file), 1000, 1000); }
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
  mkdirSync(join(kit, 'packages/gates/v2/structural/nested'));
  writeFileSync(join(kit, rule), 'id: sample\n');
  const { cachePathOf: key }: { cachePathOf: typeof cachePathOf } = await import(join(kit, 'packages/gates/v2/cache.ts'));
  const env = { SISO_GATES_CACHE_DIR: join(root, 'override'), XDG_CACHE_HOME: root };
  const baseline = key(kit, env, 'config');
  assert.ok(baseline?.startsWith(env.SISO_GATES_CACHE_DIR));
  for (const rel of [rule, 'packages/scan/lex.ts', 'packages/contract/narrow.ts', 'node_modules/.bin/ast-grep', 'node_modules/.bin/oxlint', binding,
    'packages/engine/pin.json', 'packages/lint/oxlint.json', 'packages/lint/ast-grep/rules/ban-empty-catch.yml',
    'packages/gates/v2/sgconfig.yml', 'sgconfig.yml']) {
    const path = join(kit, rel), text = readFileSync(path, 'utf8');
    utimesSync(path, 1000, 1000);
    assert.equal(key(kit, env, 'config'), baseline);
    writeFileSync(path, '!' + text.slice(1));
    utimesSync(path, 1000, 1000);
    assert.notEqual(key(kit, env, 'config'), baseline, rel);
    writeFileSync(path, text);
    assert.equal(key(kit, env, 'config'), baseline);
  }
  rmSync(join(kit, 'node_modules/.bin/ast-grep'));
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
  const ex2 = await runV2({ repo, today, env, includeKitAstGrep: true });
  assert.equal(ex1.exemptions.length, 1);
  assert.deepEqual(ex2.exemptions, ex1.exemptions);
  assert.deepEqual(ex2.findings, ex1.findings);

  // SISO_GATES_NO_CACHE=1 produces exact same findings as cached run.
  const noCache = await runV2({ repo, today, env: { ...env, SISO_GATES_NO_CACHE: '1' }, includeKitAstGrep: true });
  assert.deepEqual(noCache.findings, ex2.findings);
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
