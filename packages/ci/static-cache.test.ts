// Tests for S2-02 observed-input & audited-reader cross-PR static-check cache.
// Includes planted-bug tests proving unrelated edits hit cross-PR (0 re-runs), while any
// modified/new/deleted observed file, unknown/changed reader fingerprint, or failed check fails closed.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseJson } from '../contract/contract.api.ts';
import { nativeTools } from '../host/native-bin.api.ts';
import { ciMain } from './cli.ts';
import {
  auditedKitHeads, computeReaderDigest, globMatch, sameArgs, treeIndex,
  type ObservedSpec, type ScanSpec,
} from './static-cache-observed.ts';
import {
  cacheKey, DEFAULT_PATH_TOOLS, DEFAULT_TREE_ONLY_CHECKS, defaultStaticCheckId, inputState, isTreeOnlyCheck, localStaticKey,
  pruneReceipts, readReceipt, realStaticProbe, STATIC_CACHE_SCHEMA, staticCacheExec, writeReceipt,
  type StaticCacheContext, type StaticCacheStats, type StaticCheckPolicy, type StaticExecFn, type StaticProbe,
} from './static-cache.ts';

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'siso-test',
  GIT_AUTHOR_EMAIL: 'ci@example.invalid',
  GIT_COMMITTER_NAME: 'siso-test',
  GIT_COMMITTER_EMAIL: 'ci@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  TZ: 'UTC',
};

function git(dir: string, ...args: string[]): string {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: GIT_ENV, timeout: 15_000 });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function commitAll(dir: string, msg: string): void {
  git(dir, 'add', '--all', '--', '.');
  git(dir, 'commit', '-q', '--allow-empty', '-m', msg);
}

function putFiles(root: string, files: Readonly<Record<string, string | null>>): void {
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(root, rel);
    if (text === null) {
      rmSync(abs, { recursive: true, force: true });
    } else {
      mkdirSync(join(abs, '..'), { recursive: true });
      writeFileSync(abs, text);
    }
  }
}

interface Fixture {
  readonly top: string;
  readonly ctx: StaticCacheContext;
  readonly probe: StaticProbe;
  readonly recommit: (msg: string) => StaticCacheContext;
}

function makeFixture(t: TestContext): Fixture {
  const top = mkdtempSync(join(tmpdir(), 'siso-static-cache-'));
  t.after(() => { rmSync(top, { recursive: true, force: true }); });
  const kit = join(top, 'kit');
  const work = join(top, 'pr', 'a'.repeat(8), 'work');
  const root = join(work, 'tree');
  git(top, 'init', '-q', kit);
  putFiles(kit, {
    '.gitignore': 'node_modules/\n',
    'sgconfig.yml': 'ruleDirs: []\n',
    'node_modules/.package-lock.json': '{"lockfileVersion":3}\n',
  });
  commitAll(kit, 'kit-init');
  const kitHead = git(kit, 'rev-parse', 'HEAD');

  git(top, 'init', '-q', root);
  putFiles(root, {
    '.gitignore': '.out/\ncoverage/\n',
    'kit.lock': JSON.stringify({ bedrockRef: kitHead }),
    'gates.local.json': '{"slices":[]}\n',
    'docs/README.md': '# repo\n',
    'src/app.ts': 'export const value = 1;\n',
  });
  commitAll(root, 'base');
  const base = git(root, 'rev-parse', 'HEAD');
  const env: Readonly<Record<string, string>> = {
    PATH: '/usr/bin:/bin',
    TZ: 'UTC',
    HOME: work,
    SISO_KIT_ROOT: kit,
  };
  const probe: StaticProbe = { ...realStaticProbe, env: () => env };
  const snapshot = (): StaticCacheContext => ({
    dir: join(top, 'receipts'),
    root,
    work,
    kit,
    tree: git(root, 'rev-parse', 'HEAD^{tree}'),
    base,
    head: git(root, 'rev-parse', 'HEAD'),
    today: '2026-12-27',
  });
  return {
    top,
    ctx: snapshot(),
    probe,
    recommit: (msg) => { commitAll(root, msg); return snapshot(); },
  };
}

const PASS = { code: 0, tail: '', ms: 5, timedOut: false } as const;
const newStats = (): StaticCacheStats => ({ hits: [], stored: [], misses: [] });

function defectGate(root: string): { readonly exec: StaticExecFn; readonly runs: () => number } {
  let runs = 0;
  const hasDefect = (dir: string): boolean => readdirSync(dir, { withFileTypes: true }).some(
    (e) => e.name !== '.git' && (e.isDirectory() ? hasDefect(join(dir, e.name)) : readFileSync(join(dir, e.name), 'utf8').includes('DEFECT')),
  );
  const exec: StaticExecFn = async () => {
    runs++;
    const bad = hasDefect(root);
    return { ...PASS, code: bad ? 1 : 0, tail: bad ? 'planted DEFECT found' : '' };
  };
  return { exec, runs: () => runs };
}

test('globMatch handles exact paths, wildcards, double-star, and brace alternatives cleanly', () => {
  assert.equal(globMatch('src/**/*.ts', 'src/app.ts'), true);
  assert.equal(globMatch('src/**/*.ts', 'src/a/b/c.ts'), true);
  assert.equal(globMatch('src/**/*.ts', 'docs/README.md'), false);
  assert.equal(globMatch('src/*.ts', 'src/a/b.ts'), false);
  assert.equal(globMatch('src/**/*.{ts,tsx}', 'src/ui/view.tsx'), true);
  assert.equal(globMatch('tools/scan?.ts', 'tools/scan1.ts'), true);
  assert.equal(globMatch('tools/scan?.ts', 'tools/scan12.ts'), false);
  assert.equal(globMatch('DOC-GC-POLICY.json', 'DOC-GC-POLICY.json'), true);
});

test('defaultStaticCheckId classifies read-only static checks and rejects mutating or dynamic runs', () => {
  assert.equal(defaultStaticCheckId('/kit/node_modules/.bin/tsgo', ['-p', 'tsconfig.json']), 'typecheck');
  assert.equal(defaultStaticCheckId('/kit/node_modules/.bin/oxlint', ['-c', 'oxlint.json', '.']), 'oxlint');
  assert.equal(defaultStaticCheckId('/kit/node_modules/.bin/oxlint', ['--type-aware', '.']), 'oxlint-typeaware');
  assert.equal(defaultStaticCheckId('/kit/node_modules/.bin/ast-grep', ['scan', '.']), 'ast-grep');
  assert.equal(defaultStaticCheckId('/kit/node_modules/.bin/knip', ['--no-progress']), 'knip');
  assert.equal(defaultStaticCheckId(process.execPath, ['bin/siso-doc-gc.ts']), 'doc-gc');
  assert.equal(defaultStaticCheckId(process.execPath, ['packages/gates/bin/siso-gates.ts', '--repo', '.']), 'siso-gates');
  assert.equal(defaultStaticCheckId(process.execPath, ['packages/ci/wildcard-barrel.ts']), 'wildcard-barrels');
  assert.equal(defaultStaticCheckId(process.execPath, ['.agents/siso-kit.ts', 'doctor', '.']), 'kit-doctor');

  // Mutating flags, PR-scoped --changed, test runners, and shells are never cached.
  assert.equal(defaultStaticCheckId('/kit/node_modules/.bin/ast-grep', ['run', '--rewrite']), null);
  assert.equal(defaultStaticCheckId(process.execPath, ['packages/ci/wildcard-barrel.ts', '--changed', 'main']), null);
  assert.equal(defaultStaticCheckId(process.execPath, ['bin/siso-doc-gc.ts', '--write-baseline', 'b.json']), null);
  assert.equal(defaultStaticCheckId(process.execPath, ['.agents/siso-kit.ts', 'sync', '.']), null);
  assert.equal(defaultStaticCheckId(process.execPath, ['--test', 'packages/ci/ci.test.ts']), null);
  assert.equal(defaultStaticCheckId('/bin/sh', ['-c', 'true']), null);
});

test('planted fix in a native binary: the same tree gets a new key, wherever the binary is, and an absent one is no error', (t) => {
  const top = mkdtempSync(join(tmpdir(), 'siso-native-key-')), bins = join(top, 'bins'), path = join(top, 'path'), own = join(top, 'own');
  t.after(() => { rmSync(top, { recursive: true, force: true }); });
  for (const dir of [bins, path, own]) mkdirSync(dir);
  const env = { PATH: path, SISO_NATIVE_BIN_DIR: bins };
  const key = (more = {}): string => localStaticKey(top, 'tree', { ...env, ...more }, 'runner')('structural-gates', ['node', 'check.ts']);
  const date = new Date('2026-01-01T00:00:00Z');
  // The two versions have one size and one date, so only the bytes tell them apart.
  const install = (file: string, version: 'a' | 'b'): void => { writeFileSync(file, version, { mode: 0o755 }); utimesSync(file, date, date); };
  const none = key(), seen = new Set([none]);
  assert.equal(key(), none);
  const tools = DEFAULT_PATH_TOOLS.filter((name) => name.startsWith('siso-'));
  assert.deepEqual(tools, [...nativeTools, 'siso-oss-check-native'], 'every crate is in the key');
  for (const tool of tools) {
    if (tool !== 'siso-oss-check-native') {
      const shared = join(bins, `${tool}-${process.platform}-${process.arch}`), set = { SISO_FAST_GATES_BIN: join(own, tool) };
      for (const version of ['a', 'b'] as const) { install(shared, version); seen.add(key()); }
      if (tool === 'siso-fast-gates') for (const version of ['a', 'b'] as const) { install(join(own, tool), version); seen.add(key(set)); }
      rmSync(shared);
    }
    writeFileSync(join(path, tool), 'on PATH', { mode: 0o755 });
    seen.add(key());
    rmSync(join(path, tool));
    assert.equal(key(), none, `${tool} is gone again`);
  }
  assert.equal(seen.size, 1 + nativeTools.length * 2 + 2 + tools.length, 'every binary and every version has a key of its own');
  install(join(bins, `siso-sqlcheck-${process.platform}-${process.arch}`), 'a');
  writeFileSync(join(bins, 'checksums.sha256'), `${'1'.repeat(64)}  siso-sqlcheck-${process.platform}-${process.arch}\n`);
  assert.ok(!seen.has(key()), 'one that is refused is not one that is absent');
});

test('whole-tree cache replays identical clean trees, folds paths, and fails closed on dirty/corrupt/failed runs', async (t) => {
  const f = makeFixture(t);
  const g = defectGate(f.ctx.root);
  const stats = newStats();
  const exec = staticCacheExec(g.exec, f.ctx, { probe: f.probe, stats });
  const tsArgs = ['-p', 'tsconfig.json'];
  const docArgs = ['.agents/siso-kit.ts', 'doctor', '.'];

  assert.equal((await exec('/kit/node_modules/.bin/tsgo', tsArgs, f.ctx.root, 1000)).code, 0);
  assert.deepEqual(stats.stored, ['typecheck']);
  assert.equal(g.runs(), 1);

  const replay = await exec('/kit/node_modules/.bin/tsgo', tsArgs, f.ctx.root, 1000);
  assert.deepEqual([replay.code, replay.timedOut, g.runs()], [0, false, 1]);
  assert.deepEqual(stats.hits, ['typecheck']);

  // Each check has its own key; non-root cwd is never cached.
  assert.equal((await exec(process.execPath, docArgs, f.ctx.root, 1000)).code, 0);
  assert.equal(g.runs(), 2);
  assert.equal((await exec('/kit/node_modules/.bin/tsgo', tsArgs, join(f.ctx.root, 'src'), 1000)).code, 0);
  assert.equal(g.runs(), 3);

  // Path folding + key sensitivity.
  const s1 = inputState(f.ctx, f.probe, 'typecheck');
  assert.ok(s1.ok);
  const moved: StaticCacheContext = { ...f.ctx, root: '/elsewhere/work/tree', work: '/elsewhere/work', kit: '/elsewhere/kit' };
  const k1 = cacheKey(f.ctx, 'typecheck', `${f.ctx.kit}/node_modules/.bin/tsgo`, tsArgs, s1.digest);
  const kMoved = cacheKey(moved, 'typecheck', `${moved.kit}/node_modules/.bin/tsgo`, tsArgs, s1.digest);
  assert.match(k1, /^[0-9a-f]{64}$/);
  assert.equal(kMoved, k1);

  // Tree-only checks replay across moved base/head; diff/history checks miss.
  const movedRefs: StaticCacheContext = { ...f.ctx, base: 'b'.repeat(40), head: 'c'.repeat(40) };
  assert.ok(DEFAULT_TREE_ONLY_CHECKS.has('typecheck') && isTreeOnlyCheck('typecheck', tsArgs));
  const sMovedTreeOnly = inputState(movedRefs, f.probe, 'typecheck');
  const sDocBase = inputState(f.ctx, f.probe, 'kit-doctor');
  const sDocMoved = inputState(movedRefs, f.probe, 'kit-doctor');
  assert.ok(sMovedTreeOnly.ok && sDocBase.ok && sDocMoved.ok);
  assert.equal(sMovedTreeOnly.digest, s1.digest);
  assert.notEqual(sDocMoved.digest, sDocBase.digest);

  // Volatile env vars keep key; PATH tool change busts key.
  const volProbe: StaticProbe = {
    ...f.probe,
    env: () => ({ ...f.probe.env(), NODE_COMPILE_CACHE: '/tmp/cc', SISO_TEST_CAS_DIR: '/tmp/cas' }),
  };
  const sVol = inputState(f.ctx, volProbe, 'typecheck');
  assert.ok(sVol.ok);
  assert.equal(sVol.digest, s1.digest);

  const binDir = join(f.top, 'bin');
  mkdirSync(binDir);
  const binProbe: StaticProbe = { ...f.probe, env: () => ({ ...f.probe.env(), PATH: `${binDir}:/usr/bin:/bin` }) };
  const beforeTool = inputState(f.ctx, binProbe, 'typecheck');
  writeFileSync(join(binDir, 'unrelated-tool'), 'x');
  utimesSync(binDir, new Date(), new Date(Date.now() + 5000));
  const afterDirTouch = inputState(f.ctx, binProbe, 'typecheck');
  writeFileSync(join(binDir, 'actionlint'), '#!/bin/sh\nexit 0\n');
  const afterToolAdded = inputState(f.ctx, binProbe, 'typecheck');
  assert.ok(beforeTool.ok && afterDirTouch.ok && afterToolAdded.ok);
  assert.equal(afterDirTouch.digest, beforeTool.digest);
  assert.notEqual(afterToolAdded.digest, beforeTool.digest);

  // Allowed .out/ buildinfo keeps tree clean; untracked or ignored outside .out/ fails closed.
  putFiles(f.ctx.root, { '.out/tsgo.tsbuildinfo': '{}' });
  assert.equal(inputState(f.ctx, f.probe, 'typecheck').ok, true);
  putFiles(f.ctx.root, { 'coverage/report.json': '{}' });
  const ignoredState = inputState(f.ctx, f.probe, 'typecheck');
  assert.equal(ignoredState.ok, false);
  if (!ignoredState.ok) assert.match(ignoredState.why, /ignored file coverage/);
  putFiles(f.ctx.root, { 'coverage/report.json': null });

  // Planted failure NEVER writes a cache entry; timedOut and tampered receipts never replay.
  appendFileSync(join(f.ctx.root, 'src/app.ts'), '// DEFECT\n');
  assert.equal(inputState(f.ctx, f.probe, 'typecheck').ok, false);
  const badCtx = f.recommit('plant defect');
  const failStats = newStats();
  const failExec = staticCacheExec(g.exec, badCtx, { probe: f.probe, stats: failStats });
  const r1 = await failExec('/kit/node_modules/.bin/tsgo', tsArgs, badCtx.root, 1000);
  const r2 = await failExec('/kit/node_modules/.bin/tsgo', tsArgs, badCtx.root, 1000);
  assert.deepEqual([r1.code, r2.code, failStats.hits, failStats.stored], [1, 1, [], []]);
  assert.match(r1.tail, /DEFECT/);

  // Timed-out pass is never stored.
  let timeoutRuns = 0;
  const timeoutExec = staticCacheExec(
    async () => { timeoutRuns++; return { ...PASS, timedOut: true }; },
    badCtx,
    { probe: f.probe },
  );
  await timeoutExec('/kit/node_modules/.bin/tsgo', tsArgs, badCtx.root, 100);
  await timeoutExec('/kit/node_modules/.bin/tsgo', tsArgs, badCtx.root, 100);
  assert.equal(timeoutRuns, 2);

  // Tampered or foreign receipt never replays; pruneReceipts removes stale files only.
  const validKey = 'a'.repeat(64);
  assert.equal(readReceipt(f.ctx.dir, validKey, 'typecheck'), false);
  assert.equal(writeReceipt(f.ctx.dir, validKey, 'typecheck', 120), true);
  assert.equal(readReceipt(f.ctx.dir, validKey, 'typecheck'), true);
  assert.equal(readReceipt(f.ctx.dir, validKey, 'kit-doctor'), false);
  assert.equal(readReceipt(f.ctx.dir, '../../etc/passwd', 'typecheck'), false);
  const receiptPath = join(f.ctx.dir, `${validKey}.json`);
  const parsed = parseJson(readFileSync(receiptPath, 'utf8'));
  assert.ok(typeof parsed === 'object' && parsed !== null);
  assert.equal(Reflect.get(parsed, 'schema'), STATIC_CACHE_SCHEMA);
  writeFileSync(receiptPath, JSON.stringify({ ...parsed, ms: 999 }));
  assert.equal(readReceipt(f.ctx.dir, validKey, 'typecheck'), false);
  writeReceipt(f.ctx.dir, validKey, 'typecheck', 120);
  const oldFile = join(f.ctx.dir, 'old.json');
  writeFileSync(oldFile, '{}');
  utimesSync(oldFile, new Date(0), new Date(0));
  assert.equal(pruneReceipts(f.ctx.dir, Date.now()), 1);
  assert.equal(existsSync(oldFile), false);
  assert.equal(existsSync(receiptPath), true);
});

test('planted-bug S2-02 scan cache: unrelated PR hits (0 runs), observed or reader edit misses & fails closed', async (t) => {
  const f = makeFixture(t);
  putFiles(f.ctx.root, {
    'tools/scanner.ts': 'export const scanVersion = 1;\n',
    'tools/rules.json': '{"strict":true}\n',
    'src/mod.ts': 'export const ok = true;\n',
    'docs/notes.md': '# initial notes\n',
  });
  let ctx = f.recommit('setup scan fixture');
  const kitHead = git(f.ctx.kit, 'rev-parse', 'HEAD');
  const idx = treeIndex(git(ctx.root, 'ls-tree', '-r', '-z', ctx.tree) + '\0');
  const auditedReader = computeReaderDigest(idx, ['tools/scanner.ts']);
  const pinnedRuleBlob = idx.blobs.get('tools/rules.json');
  assert.ok(auditedReader !== null && pinnedRuleBlob !== undefined);

  const scanCmd = process.execPath;
  const scanArgs = ['tools/scanner.ts', '--strict'];
  const buildPolicy = (auditedDigests: readonly string[], auditedKitHeads: readonly string[] = [kitHead]): StaticCheckPolicy => ({
    checkId: (_cmd, args) => (sameArgs(args, scanArgs) ? 'custom-scan' : null),
    treeOnlyChecks: new Set(['custom-scan']),
    scanSpecs: new Map<string, ScanSpec>([
      ['custom-scan', {
        inputGlobs: ['src/**/*.ts'],
        excludeGlobs: ['src/**/*.test.ts'],
        matchInvocation: (_c, cmd, args) => cmd === scanCmd && sameArgs(args, scanArgs),
        reader: { readerGlobs: ['tools/scanner.ts'], auditedDigests, auditedKitHeads },
        pinnedConfigs: { 'tools/rules.json': pinnedRuleBlob },
      }],
    ]),
  });

  let runs = 0;
  const runRealScan: StaticExecFn = async () => {
    runs++;
    // Simulate a static scanner checking all non-test files under src/ plus its own reader code.
    const srcFiles = readdirSync(join(ctx.root, 'src')).filter((n) => n.endsWith('.ts') && !n.endsWith('.test.ts'));
    const badSrc = srcFiles.some((n) => readFileSync(join(ctx.root, 'src', n), 'utf8').includes('DEFECT'));
    const badReader = readFileSync(join(ctx.root, 'tools/scanner.ts'), 'utf8').includes('DEFECT');
    return { ...PASS, code: badSrc || badReader ? 1 : 0, tail: badSrc || badReader ? 'DEFECT detected' : '' };
  };

  const invoke = async (policy: StaticCheckPolicy) => {
    const stats = newStats();
    const res = await staticCacheExec(runRealScan, ctx, { probe: f.probe, stats, policy })(scanCmd, scanArgs, ctx.root, 5000);
    return { res, stats };
  };

  // 1. Cold pass populates both whole-tree and cross-PR scan receipt.
  const cold = await invoke(buildPolicy([auditedReader]));
  assert.deepEqual([cold.res.code, cold.stats.hits, cold.stats.stored, runs], [0, [], ['custom-scan'], 1]);

  // 2. Unrelated PR edit to existing doc (outside inputGlobs) -> VERIFIED CROSS-PR HIT (0 re-execution!).
  putFiles(ctx.root, { 'docs/notes.md': '# PR editing only docs\n' });
  ctx = f.recommit('PR1 unrelated docs edit');
  const crossPrHit = await invoke(buildPolicy([auditedReader]));
  assert.deepEqual([crossPrHit.res.code, crossPrHit.stats.hits, runs], [0, ['custom-scan'], 1]);

  // 2b. With trackOtherPaths: false, even adding a brand-new excluded test file hits cross-PR (0 re-runs).
  const rootOnlyPolicy: StaticCheckPolicy = {
    ...buildPolicy([auditedReader]),
    scanSpecs: new Map<string, ScanSpec>([
      ['custom-scan', {
        inputGlobs: ['src/**/*.ts'],
        excludeGlobs: ['src/**/*.test.ts'],
        matchInvocation: (_c, cmd, args) => cmd === scanCmd && sameArgs(args, scanArgs),
        reader: { readerGlobs: ['tools/scanner.ts'], auditedDigests: [auditedReader], auditedKitHeads: [kitHead] },
        pinnedConfigs: { 'tools/rules.json': pinnedRuleBlob },
        trackOtherPaths: false,
      }],
    ]),
  };
  putFiles(ctx.root, { 'docs/notes.md': '# seed trackOtherPaths false\n' });
  ctx = f.recommit('PR1b seed trackOtherPaths false');
  assert.deepEqual((await invoke(rootOnlyPolicy)).stats.hits, []);
  assert.equal(runs, 2);
  putFiles(ctx.root, { 'src/mod.test.ts': '// excluded test file\n', 'docs/extra.md': '# extra\n' });
  ctx = f.recommit('PR1c add excluded test file');
  assert.deepEqual((await invoke(rootOnlyPolicy)).stats.hits, ['custom-scan']);
  assert.equal(runs, 2);
  putFiles(ctx.root, { 'src/mod.test.ts': null, 'docs/extra.md': null });
  ctx = f.recommit('PR1d clean extra files');
  assert.deepEqual((await invoke(buildPolicy([auditedReader]))).stats.hits, ['custom-scan']);
  assert.equal(runs, 2);

  // 3. Planted defect in an observed glob file (src/mod.ts) -> MUST MISS and catch failure (and NEVER cache failure!).
  putFiles(ctx.root, { 'src/mod.ts': 'export const ok = "DEFECT";\n' });
  ctx = f.recommit('PR2 planted defect in observed file');
  const modMiss = await invoke(buildPolicy([auditedReader]));
  assert.deepEqual([modMiss.res.code, modMiss.stats.hits, modMiss.stats.stored, runs], [1, [], [], 3]);
  const modMissAgain = await invoke(buildPolicy([auditedReader]));
  assert.deepEqual([modMissAgain.res.code, modMissAgain.stats.hits, runs], [1, [], 4]);

  // 4. Planted new file matching inputGlobs (src/bad.ts) -> MUST MISS and catch failure!
  putFiles(ctx.root, { 'src/mod.ts': 'export const ok = true;\n', 'src/bad.ts': 'export const x = "DEFECT";\n' });
  ctx = f.recommit('PR3 planted new file');
  const newFileMiss = await invoke(buildPolicy([auditedReader]));
  assert.deepEqual([newFileMiss.res.code, newFileMiss.stats.hits, runs], [1, [], 5]);

  // 5. Planted deleted observed file (src/bad.ts deleted, src/mod.ts deleted) -> MUST MISS!
  putFiles(ctx.root, { 'src/bad.ts': null, 'src/mod.ts': null });
  ctx = f.recommit('PR4 delete observed file');
  const delMiss = await invoke(buildPolicy([auditedReader]));
  assert.deepEqual([delMiss.res.code, delMiss.stats.hits, runs], [0, [], 6]);

  // Restore clean src/mod.ts -> cross-PR hit against PR1 receipt!
  putFiles(ctx.root, { 'src/mod.ts': 'export const ok = true;\n' });
  ctx = f.recommit('PR5 restore clean src');
  assert.deepEqual((await invoke(buildPolicy([auditedReader]))).stats.hits, ['custom-scan']);
  assert.equal(runs, 6);

  // 6. Unknown / changed reader fingerprint on a fresh PR tree -> MUST MISS (fail closed)!
  putFiles(ctx.root, { 'docs/notes.md': '# PR5b unrelated edit for unknown reader check\n' });
  ctx = f.recommit('PR5b unknown reader fingerprint');
  const unknownPin = await invoke(buildPolicy(['0'.repeat(64)]));
  assert.deepEqual([unknownPin.res.code, unknownPin.stats.hits, runs], [0, [], 7]);

  // 7. Planted edit to reader implementation file itself -> MUST MISS on BOTH first and second PR after the edit!
  putFiles(ctx.root, { 'tools/scanner.ts': 'export const scanVersion = 2; // DEFECT\n' });
  ctx = f.recommit('PR6 edit reader implementation');
  const readerMiss1 = await invoke(buildPolicy([auditedReader]));
  assert.deepEqual([readerMiss1.res.code, readerMiss1.stats.hits, runs], [1, [], 8]);
  putFiles(ctx.root, { 'tools/scanner.ts': 'export const scanVersion = 2;\n' });
  ctx = f.recommit('PR7 unaudited clean reader');
  const unaudited1 = await invoke(buildPolicy([auditedReader]));
  assert.deepEqual([unaudited1.res.code, unaudited1.stats.hits, runs], [0, [], 9]);
  putFiles(ctx.root, { 'docs/notes.md': '# another docs edit after unaudited reader\n' });
  ctx = f.recommit('PR8 second tree after unaudited reader');
  const unaudited2 = await invoke(buildPolicy([auditedReader]));
  assert.deepEqual([unaudited2.res.code, unaudited2.stats.hits, runs], [0, [], 10]);
});

test('planted-bug S2-02 runtime observed cache: cross-PR hit on unrelated edit, miss on observed/reader edit', async (t) => {
  const f = makeFixture(t);
  const CHECK_SCRIPT = 'tools/check.ts';
  const TOPO_SCRIPT = 'tools/topology.ts';
  const BASE_TREE: Readonly<Record<string, string>> = {
    [CHECK_SCRIPT]: `import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { hop1 } from '../lib/hop1.ts';
if (hop1().includes('DEFECT')) process.exit(1);
if (readFileSync('data/guarded.txt', 'utf8').includes('DEFECT')) process.exit(1);
if (readdirSync('data/listed').join(',') !== 'a.txt') process.exit(1);
if (existsSync('data/forbidden.txt')) process.exit(1);
`,
    'lib/hop1.ts': `import { hop2 } from './hop2.ts';\nexport const hop1 = (): string => hop2;\n`,
    'lib/hop2.ts': `export const hop2 = 'clean';\n`,
    'data/guarded.txt': 'ok\n',
    'data/listed/a.txt': 'a\n',
    [TOPO_SCRIPT]: `import { execFileSync } from 'node:child_process';
process.exitCode = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).includes('DEFECT') ? 1 : 0;
`,
    'docs/unrelated.md': '# docs\n',
  };
  putFiles(f.ctx.root, BASE_TREE);
  const initCtx = f.recommit('init observed tree');
  const initIdx = treeIndex(git(initCtx.root, 'ls-tree', '-r', '-z', initCtx.tree) + '\0');
  const checkReaderDigest = computeReaderDigest(initIdx, [CHECK_SCRIPT]);
  assert.ok(checkReaderDigest !== null);

  const buildPolicy = (pinDigest: string): StaticCheckPolicy => ({
    checkId: (cmd, args) => {
      if (cmd !== process.execPath) return null;
      if (args[0] === CHECK_SCRIPT) return 'obs-check';
      if (args[0] === TOPO_SCRIPT) return 'obs-topo';
      return null;
    },
    treeOnlyChecks: new Set(['obs-check', 'obs-topo']),
    observedSpecs: new Map<string, ObservedSpec>([
      ['obs-check', {
        entry: CHECK_SCRIPT,
        program: () => null,
        reader: { readerGlobs: [CHECK_SCRIPT], auditedDigests: [pinDigest] },
      }],
      ['obs-topo', {
        entry: TOPO_SCRIPT,
        program: (argv, inRoot) => (inRoot && sameArgs(argv, ['git', 'ls-files', '-z']) ? 'p' : null),
      }],
    ]),
  });

  let spawnedRuns = 0;
  const realExec: StaticExecFn = (cmd, args, cwd, timeoutMs) => new Promise((done) => {
    spawnedRuns++;
    const child = spawn(cmd, [...args], { cwd, env: { ...f.probe.env() }, stdio: 'ignore', timeout: timeoutMs });
    child.on('close', (code) => { done({ code, tail: '', ms: 5, timedOut: false }); });
  });

  const runCheck = async (args: readonly string[], pin = checkReaderDigest) => {
    const stats = newStats();
    const logs: string[] = [];
    const ctx = f.recommit(`commit-${String(spawnedRuns)}`);
    const res = await staticCacheExec(realExec, ctx, {
      probe: f.probe,
      stats,
      policy: buildPolicy(pin),
      log: (s) => { logs.push(s); },
    })(process.execPath, args, ctx.root, 30_000);
    return { code: res.code, hit: stats.hits.length === 1, stored: stats.stored.length, log: logs.join('') };
  };

  // Cold runs observe and store cross-PR scopes.
  assert.deepEqual((await runCheck([CHECK_SCRIPT])).hit, false);
  assert.deepEqual((await runCheck([TOPO_SCRIPT])).hit, false);
  assert.equal(spawnedRuns, 2);

  // Unrelated file edit -> VERIFIED CROSS-PR HIT for BOTH observed checks (0 re-execution!).
  putFiles(f.ctx.root, { 'docs/unrelated.md': '# DEFECT unread by either check\n' });
  const hit1 = await runCheck([CHECK_SCRIPT]);
  const hit2 = await runCheck([TOPO_SCRIPT]);
  assert.ok(hit1.hit && hit1.code === 0 && hit1.log.includes('every input it read is unchanged'));
  assert.ok(hit2.hit && hit2.code === 0);
  assert.equal(spawnedRuns, 2);

  // Adding a new file outside listed folders -> obs-check still HITS, obs-topo MISSES (reads git ls-files).
  putFiles(f.ctx.root, { 'docs/new-note.md': '# new\n' });
  assert.equal((await runCheck([CHECK_SCRIPT])).hit, true);
  assert.equal((await runCheck([TOPO_SCRIPT])).hit, false);
  assert.equal(spawnedRuns, 3);

  // Planted defect in EVERY observed input class MUST miss and catch the failure (and never cache it).
  const plants: readonly [string, string | null, readonly string[]][] = [
    ['data/guarded.txt', 'DEFECT\n', [CHECK_SCRIPT]],
    ['lib/hop2.ts', "export const hop2 = 'DEFECT';\n", [CHECK_SCRIPT]],
    ['data/listed/b.txt', 'b\n', [CHECK_SCRIPT]],
    ['data/listed/a.txt', null, [CHECK_SCRIPT]],
    ['data/forbidden.txt', 'present\n', [CHECK_SCRIPT]],
    ['lib/package.json', '{"type":"commonjs","exports":DEFECT}', [CHECK_SCRIPT]],
    [CHECK_SCRIPT, 'process.exit(1);\n', [CHECK_SCRIPT]],
    ['docs/DEFECT.md', '# forbidden path\n', [TOPO_SCRIPT]],
  ];
  for (const [rel, body, args] of plants) {
    putFiles(f.ctx.root, { [rel]: body });
    const red = await runCheck(args);
    assert.ok(!red.hit && red.code !== 0 && red.stored === 0, `${rel}: ${JSON.stringify(red)}`);
    putFiles(f.ctx.root, { [rel]: BASE_TREE[rel] ?? null });
  }

  // Unknown reader fingerprint on ObservedSpec fails closed (miss).
  const unknownReader = await runCheck([CHECK_SCRIPT], 'f'.repeat(64));
  assert.equal(unknownReader.hit, false);
  assert.equal(unknownReader.code, 0);

  // Undoing all planted defects restores verified cross-PR hit.
  assert.equal((await runCheck([CHECK_SCRIPT])).hit, true);
  assert.equal((await runCheck([TOPO_SCRIPT])).hit, true);

  // Fail-closed observation gaps: disallowed child, unwatched node child, write, symlink, empty dir -> no cross-PR scope stored.
  const outside = join(f.top, 'outside');
  mkdirSync(outside);
  mkdirSync(join(f.ctx.root, '.out'), { recursive: true });
  mkdirSync(join(f.ctx.root, 'data/empty'), { recursive: true });
  symlinkSync('guarded.txt', join(f.ctx.root, 'data/link.txt'));
  const scopeCount = (): number => readdirSync(f.ctx.dir).filter((n) => n.startsWith('scope-obs-topo-')).length;
  for (const n of readdirSync(f.ctx.dir).filter((x) => x.startsWith('scope-obs-topo-'))) rmSync(join(f.ctx.dir, n));

  const failClosedCases: readonly [string, string, RegExp][] = [
    ['disallowed git subcommand', "cp.spawnSync('git', ['log', '-1']);", /it starts git log -1/],
    ['shell execSync', "cp.execSync('true');", /it starts execSync true/],
    ['unwatched node child', "cp.spawnSync(process.execPath, ['--version'], { env: {} });", /node child left no log/],
    ['unresolved import', "await import('./does-not-exist.ts').catch(() => 0);", /an import that was not found/],
    ['outside folder listing', `fs.readdirSync(${JSON.stringify(outside)});`, /it lists/],
    ['repo file write', "fs.writeFileSync('.out/dirty.txt', 'x');", /it writes/],
    ['symlink read', "fs.readFileSync('data/link.txt');", /could not be pinned/],
    ['empty untracked dir', "fs.existsSync('data/empty');", /f data\/empty/],
  ];
  for (const [label, snippet, pattern] of failClosedCases) {
    putFiles(f.ctx.root, { [TOPO_SCRIPT]: `import * as cp from 'node:child_process'; import * as fs from 'node:fs';\n${snippet}\n` });
    const r = await runCheck([TOPO_SCRIPT]);
    assert.equal(r.code, 0, label);
    assert.match(r.log, pattern, label);
    assert.equal(scopeCount(), 0, `${label}: must not write cross-PR scope`);
  }
});

test('siso ci static-cache CLI exposes status, prune, reader-digest, check-key, and help', async (t) => {
  const f = makeFixture(t);
  const capture = async (argv: readonly string[]) => {
    let out = '', err = '';
    const code = await ciMain(['static-cache', ...argv], {
      repo: f.ctx.root,
      stdout: (s) => { out += s; },
      stderr: (s) => { err += s; },
    });
    return { code, out, err };
  };

  assert.equal((await capture(['--help'])).code, 0);
  assert.equal((await capture(['bogus'])).code, 2);

  writeReceipt(f.ctx.dir, 'b'.repeat(64), 'typecheck', 10);
  const st = await capture(['status', '--dir', f.ctx.dir]);
  assert.equal(st.code, 0);
  assert.equal(Reflect.get(Object(parseJson(st.out)), 'receipts'), 1);

  const rd = await capture(['reader-digest', '--repo', f.ctx.root, '--glob', 'src/**/*.ts']);
  assert.equal(rd.code, 0, rd.err);
  assert.match(String(Reflect.get(Object(parseJson(rd.out)), 'digest')), /^[0-9a-f]{64}$/);

  const ck = await capture(['check-key', '--repo', f.ctx.root, '--kit', f.ctx.kit, '--id', 'typecheck', '--today', '2026-12-27']);
  assert.equal(ck.code, 0, ck.out);
  assert.equal(Reflect.get(Object(parseJson(ck.out)), 'ok'), true);

  const pr = await capture(['prune', '--dir', f.ctx.dir, '--max-age-hours', '0']);
  assert.equal(pr.code, 0);
  assert.ok(Number(Reflect.get(Object(parseJson(pr.out)), 'dropped')) >= 0);
});

test('a consumer opts in exact commands without a kit and a changed input defeats replay', async t => {
  const f = makeFixture(t), { root } = f.ctx, gate = defectGate(root);
  const checks = [
    { name: 'inspect', cmd: ['tool', 'inspect'], cache: true },
    { name: 'modify', cmd: ['tool', '--fix'], cache: true },
    { name: 'dynamic', cmd: ['tool', 'run'] },
  ];
  putFiles(root, { 'kit.lock': null, 'bedrock-ci.json': JSON.stringify({ checks }) });
  const wrap = (msg: string) => staticCacheExec(gate.exec, { ...f.recommit(msg), kit: '' }, { probe: f.probe });
  const run = wrap('consumer');
  assert.equal((await run('tool', ['inspect'], root, 1000)).code, 0);
  assert.equal((await run('tool', ['inspect'], root, 1000)).code, 0);
  assert.equal(gate.runs(), 1);
  for (const arg of ['--fix', 'run', 'unknown']) {
    await run('tool', [arg], root, 1000);
    await run('tool', [arg], root, 1000);
  }
  assert.equal(gate.runs(), 7);
  putFiles(root, { 'src/other.ts': 'DEFECT' });
  const fail = wrap('planted fault');
  assert.equal((await fail('tool', ['inspect'], root, 1000)).code, 1);
  assert.equal((await fail('tool', ['inspect'], root, 1000)).code, 1);
  assert.equal(gate.runs(), 9);
  for (const invalid of [[], [checks[0], checks[0]], [{ name: 'x', cmd: [] }], [{ name: 'x', cmd: ['test'], cache: 'true' }]]) {
    putFiles(root, { 'bedrock-ci.json': JSON.stringify({ checks: invalid }) });
    assert.throws(() => staticCacheExec(gate.exec, f.ctx), /checks|duplicate|array|cache flag/);
  }
});

test("a reader pinned to 'kit.lock' follows a kit delivery with no edit, where a written commit misses for good", async (t) => {
  const f = makeFixture(t);
  putFiles(f.ctx.root, { 'tools/scanner.ts': '// scanner v1\n' });
  let ctx = f.recommit('scanner');
  const first = git(ctx.kit, 'rev-parse', 'HEAD');
  const reader = computeReaderDigest(treeIndex(git(ctx.root, 'ls-tree', '-r', '-z', ctx.tree) + '\0'), ['tools/scanner.ts']);
  assert.ok(reader !== null);
  const args = ['tools/scanner.ts'];
  let runs = 0, edits = 0;
  /** Fresh or from the cache, after a change to a file that the scan does not read: only a narrowed receipt can answer. */
  const ask = async (auditedKitHeads: readonly string[] | 'kit.lock'): Promise<string> => {
    putFiles(ctx.root, { 'docs/README.md': `# edit ${String(++edits)}\n` });
    ctx = f.recommit('docs');
    const before = runs;
    const policy: StaticCheckPolicy = {
      checkId: () => 'custom-scan', treeOnlyChecks: new Set(['custom-scan']),
      scanSpecs: new Map([['custom-scan', {
        inputGlobs: ['src/**/*.ts'], reader: { readerGlobs: ['tools/scanner.ts'], auditedDigests: [reader], auditedKitHeads },
      }]]),
    };
    const cached = staticCacheExec(async () => { runs++; return PASS; }, ctx, { probe: f.probe, stats: newStats(), policy });
    const result = await cached(process.execPath, args, ctx.root, 5000);
    assert.equal(result.code, 0);
    return runs === before ? 'hit' : 'fresh';
  };
  assert.deepEqual([await ask('kit.lock'), await ask('kit.lock'), await ask([first])], ['fresh', 'hit', 'hit']);

  // A kit delivery: the kit moves on, and kit.lock with it.
  putFiles(ctx.kit, { 'sgconfig.yml': 'ruleDirs: [more]\n' });
  commitAll(ctx.kit, 'kit-next');
  const next = git(ctx.kit, 'rev-parse', 'HEAD');
  assert.equal(await ask('kit.lock'), 'fresh', 'the kit is not the one that kit.lock names: nothing is replayed');
  putFiles(ctx.root, { 'kit.lock': JSON.stringify({ bedrockRef: next }) });
  assert.deepEqual([await ask([first]), await ask([first])], ['fresh', 'fresh'], 'the drift: a commit written by hand never hits again');
  assert.deepEqual([await ask('kit.lock'), await ask('kit.lock')], ['fresh', 'hit'], 'one fresh run for the new kit, then hits');

  // The pin itself fails closed.
  const pin = { readerGlobs: [], auditedDigests: [], auditedKitHeads: 'kit.lock' } as const;
  assert.deepEqual(auditedKitHeads(ctx.root, pin), [next]);
  for (const lock of [null, 'no json', '{}', JSON.stringify({ bedrockRef: next.slice(0, 12) }), JSON.stringify({ bedrockRef: 7 })]) {
    putFiles(ctx.root, { 'kit.lock': lock });
    assert.deepEqual(auditedKitHeads(ctx.root, pin), [], String(lock));
  }
});
