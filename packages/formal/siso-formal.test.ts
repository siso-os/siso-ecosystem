// siso-formal tests: offline fail-closed runner, scanner, license trap detector, polarity, deadlock guard and CLI contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as formalIndex from './index.ts';
import {
  DEFAULT_MAX_STORED_VALUES,
  FORMAL_REPORT_SCHEMA,
  STEP_CAPPED_PRAGMA,
  checkFormalStatus,
  checkTlaFiles,
  classifyOutcome,
  inspectCompileSoundness,
  inspectTlaLicense,
  inspectTlaLicenseText,
  resolveTlaPackage,
  runFormalSelfTest,
  scanFormalTargets,
} from './tla-runner.ts';
import type { FormalCheckReport, TlaEngine } from './tla-runner.ts';
import { main as formalCliMain, parseArgs, renderCheckText } from './bin/siso-formal.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = join(ROOT, 'packages', 'formal', 'bin', 'siso-formal.ts');

function makeTempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeStubEngine(overrides: Partial<TlaEngine> = {}): TlaEngine {
  return {
    compile: async () => ({
      source: '---- MODULE Test ----\n====',
      config: 'INIT Init\nNEXT Next\nINVARIANT Safe\nCHECK_DEADLOCK FALSE',
      notes: [],
      exportCounts: { functions: 2, called: 2 },
    }),
    parseConfig: () => ({ checkDeadlock: false, invariants: ['Safe'], properties: [] }),
    check: async () => ({ status: 'success', generatedStates: 12, distinctStates: 5, depth: 3 }),
    formatValue: (v) => String(v),
    ...overrides,
  };
}

test('adversarial self-test passes all fail-closed controls', async () => {
  const r = await runFormalSelfTest();
  assert.equal(r.ok, true, JSON.stringify(r, null, 2));
  assert.equal(r.checks.length, 5);
  for (const c of r.checks) assert.equal(c.ok, true, `${c.id}: ${c.detail}`);
});

test('inspectTlaLicense catches NoAI/NoSaaS LICENSE text even when package.json says MIT', (t) => {
  const dir = makeTempDir(t, 'formal-lic-');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'tla', version: '0.0.22-dev.1', license: 'MIT' }));
  writeFileSync(join(dir, 'LICENSE'), [
    'MIT License',
    'Permission is hereby granted, free of charge, to any person obtaining a copy.',
    'Our only modification is that the following uses require prior written permission:',
    '1. Using the Software as training, fine-tuning, or evaluation data.',
    '2. Selling the Software as a paid, hosted, or managed product or service.',
  ].join('\n'));
  const bad = inspectTlaLicense(dir);
  assert.equal(bad.status, 'modified-noai-nosaas');
  assert.equal(bad.packageJsonLicense, 'MIT');
  assert.ok(bad.restrictions.length >= 2);

  writeFileSync(join(dir, 'LICENSE'), 'MIT License\nPermission is hereby granted, free of charge, to any person.\n');
  const good = inspectTlaLicense(dir);
  assert.equal(good.status, 'pure-mit');
  assert.equal(good.restrictions.length, 0);

  const missing = inspectTlaLicenseText(null, 'MIT', '0.0.22', null);
  assert.equal(missing.status, 'missing');
});

test('inspectCompileSoundness rejects skipped exports, non-empty notes and vacuous specs', () => {
  const skipped = inspectCompileSoundness({
    source: '---- MODULE M ----\n====',
    config: 'INIT Init\nNEXT Next',
    notes: ['tla-ts calls no async function badOp'],
    exportCounts: { functions: 3, called: 2 },
  });
  assert.equal(skipped.ok, false);
  assert.ok(skipped.reasons.some((r) => r.includes('compile note')));
  assert.ok(skipped.reasons.some((r) => r.includes('called 2 of 3')));

  const zeroFns = inspectCompileSoundness({
    source: '---- MODULE M ----\n====',
    config: 'INIT Init\nNEXT Next',
    notes: [],
    exportCounts: { functions: 0, called: 0 },
  });
  assert.equal(zeroFns.ok, false);
  assert.ok(zeroFns.reasons.some((r) => r.includes('0 checkable functions')));

  const clean = inspectCompileSoundness({
    source: '---- MODULE M ----\n====',
    config: 'INIT Init\nNEXT Next',
    notes: [],
    exportCounts: { functions: 4, called: 4 },
  });
  assert.equal(clean.ok, true);
  assert.equal(clean.reasons.length, 0);
});

test('scanFormalTargets discovers .tla.ts, .qnt and classifies direct-import vs node-coupled TS reducers', (t) => {
  const dir = makeTempDir(t, 'formal-scan-');
  mkdirSync(join(dir, 'src', 'core'), { recursive: true });
  mkdirSync(join(dir, '.git'), { recursive: true });
  mkdirSync(join(dir, 'node_modules', 'ignored'), { recursive: true });
  writeFileSync(join(dir, '.git', 'ignored.tla.ts'), 'export let g = 0;\n');
  writeFileSync(join(dir, 'src', 'core', 'lease.core.ts'), 'export function acquire(x: number): number { return x + 1; }\n');
  writeFileSync(join(dir, 'src', 'core', 'sync.ts'), "import { readFileSync } from 'node:fs';\nexport async function run() { return readFileSync; }\n");
  writeFileSync(join(dir, 'src', 'core', 'lease.tla.ts'), 'export let n = 0;\n');
  writeFileSync(join(dir, 'src', 'core', 'proto.qnt'), 'module proto {}\n');
  writeFileSync(join(dir, 'src', 'core', 'lease.core.test.ts'), 'export const ignored = 1;\n');
  writeFileSync(join(dir, 'node_modules', 'ignored', 'bad.tla.ts'), 'export let x = 0;\n');

  const scan = scanFormalTargets(dir);
  assert.deepEqual(scan.tlaModels, ['src/core/lease.tla.ts']);
  assert.deepEqual(scan.quintSpecs, ['src/core/proto.qnt']);
  assert.equal(scan.candidates.length, 2);
  const lease = scan.candidates.find((c) => c.path === 'src/core/lease.core.ts');
  const sync = scan.candidates.find((c) => c.path === 'src/core/sync.ts');
  assert.equal(lease?.directImportReady, true);
  assert.deepEqual(lease?.nodeImports, []);
  assert.equal(sync?.directImportReady, false);
  assert.deepEqual(sync?.nodeImports, ['node:fs']);
  assert.equal(sync?.hasAsync, true);
});

test('checkTlaFiles refuses 0 targets with exit 2 (open-ontologies #456)', async (t) => {
  const dir = makeTempDir(t, 'formal-empty-');
  const r = await checkTlaFiles({ repoDir: dir, engine: makeStubEngine() });
  assert.equal(r.ok, false);
  assert.equal(r.exitCode, 2);
  assert.match(r.error ?? '', /NO_TARGETS/);
});

test('checkTlaFiles blocks modified-license tla package unless --allow-modified-license is set', async (t) => {
  const dir = makeTempDir(t, 'formal-lic-gate-');
  const fakeTla = join(dir, 'fake-tla');
  mkdirSync(fakeTla, { recursive: true });
  writeFileSync(join(fakeTla, 'package.json'), JSON.stringify({ name: 'tla', version: '0.0.22-dev.1', license: 'MIT', main: 'index.mjs' }));
  writeFileSync(join(fakeTla, 'LICENSE'), 'Permission is hereby granted. Uses require prior written permission for training, fine-tuning, or evaluation data.');
  writeFileSync(join(fakeTla, 'index.mjs'), [
    'export async function compile() { return { source: "M", config: "INVARIANT Ok", notes: [], exportCounts: { functions: 1, called: 1 } }; }',
    'export function parseConfig() { return { checkDeadlock: false, invariants: ["Ok"], properties: [] }; }',
    'export async function check() { return { status: "success", generatedStates: 2, distinctStates: 2, depth: 1 }; }',
    'export function formatValue(v) { return String(v); }',
  ].join('\n'));
  const model = join(dir, 'ok.tla.ts');
  writeFileSync(model, 'export let x = 0;\n');

  const blocked = await checkTlaFiles({ repoDir: dir, files: [model], tlaPath: fakeTla });
  assert.equal(blocked.exitCode, 2);
  assert.equal(blocked.licenseStatus, 'modified-noai-nosaas');
  assert.match(blocked.error ?? '', /LICENSE_BLOCKED/);

  const allowed = await checkTlaFiles({ repoDir: dir, files: [model], tlaPath: fakeTla, allowModifiedLicense: true });
  assert.equal(allowed.exitCode, 0);
  assert.equal(allowed.files[0]?.status, 'proven');
});

test('checkTlaFiles enforces 3-state exit codes, deadlock flipping, step-capped pragma and disproof polarity', async (t) => {
  const dir = makeTempDir(t, 'formal-states-');
  const cleanModel = join(dir, 'clean.tla.ts');
  const cappedModel = join(dir, 'capped.tla.ts');
  writeFileSync(cleanModel, 'export let n = 0;\n');
  writeFileSync(cappedModel, `// ${STEP_CAPPED_PRAGMA}\nexport let n = 0;\n`);

  const seenDeadlocks: boolean[] = [];
  const engine = makeStubEngine({
    check: async (o) => {
      const cfg = o['config'] as { checkDeadlock: boolean };
      seenDeadlocks.push(cfg.checkDeadlock);
      return { status: 'success', generatedStates: 4, distinctStates: 2, depth: 1 };
    },
  });
  const okRun = await checkTlaFiles({ repoDir: dir, files: [cleanModel, cappedModel], engine });
  assert.equal(okRun.exitCode, 0);
  assert.deepEqual(seenDeadlocks, [true, false]);
  assert.equal(okRun.files[0]?.sourceSha256.length, 64);

  const bugEngine = makeStubEngine({
    check: async () => ({
      status: 'invariant-violation',
      generatedStates: 10,
      distinctStates: 6,
      depth: 3,
      violation: { name: 'Safe', trace: [{ action: '<Init>', state: { n: 0 } }, { action: 'bump', state: { n: 9 } }] },
    }),
  });
  const bugProof = await checkTlaFiles({ repoDir: dir, files: [cleanModel], engine: bugEngine, polarity: 'proof' });
  assert.equal(bugProof.exitCode, 1);
  assert.equal(bugProof.files[0]?.status, 'counterexample');
  assert.equal(bugProof.files[0]?.violationName, 'Safe');
  assert.equal(bugProof.files[0]?.trace?.length, 2);

  const bugDisproof = await checkTlaFiles({ repoDir: dir, files: [cleanModel], engine: bugEngine, polarity: 'disproof' });
  assert.equal(bugDisproof.exitCode, 0);
  assert.equal(bugDisproof.files[0]?.status, 'disproven');

  const missedDisproof = await checkTlaFiles({ repoDir: dir, files: [cleanModel], engine, polarity: 'disproof' });
  assert.equal(missedDisproof.exitCode, 1);
  assert.equal(missedDisproof.files[0]?.status, 'unexpected-pass');

  const skipEngine = makeStubEngine({
    compile: async () => ({
      source: 'M',
      config: 'INVARIANT Safe',
      notes: ['tla-ts calls no async function bad'],
      exportCounts: { functions: 2, called: 1 },
    }),
  });
  const unverified = await checkTlaFiles({ repoDir: dir, files: [cleanModel], engine: skipEngine });
  assert.equal(unverified.exitCode, 2);
  assert.equal(unverified.files[0]?.status, 'unverified');
});

test('siso-formal CLI self-test, scan, empty-check refusal and usage errors', (t) => {
  const st = spawnSync(process.execPath, [CLI, 'self-test', '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
  assert.equal(st.status, 0, st.stderr);
  const stJson = JSON.parse(st.stdout) as { ok: boolean; checks: unknown[] };
  assert.equal(stJson.ok, true);
  assert.equal(stJson.checks.length, 5);

  const emptyDir = makeTempDir(t, 'formal-cli-empty-');
  const emptyCheck = spawnSync(process.execPath, [CLI, 'check', '--repo', emptyDir, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
  assert.equal(emptyCheck.status, 2, emptyCheck.stdout);
  const emptyJson = JSON.parse(emptyCheck.stdout) as { exitCode: number; error: string };
  assert.equal(emptyJson.exitCode, 2);
  assert.match(emptyJson.error, /NO_TARGETS/);

  const withSpec = makeTempDir(t, 'formal-scan-');
  writeFileSync(join(withSpec, 'model.qnt'), 'module model {}\n');
  const scan = spawnSync(process.execPath, [CLI, 'scan', '--repo', withSpec, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
  assert.equal(scan.status, 0, scan.stderr);
  assert.deepEqual((JSON.parse(scan.stdout) as { quintSpecs: string[] }).quintSpecs, ['model.qnt']);

  const badVerb = spawnSync(process.execPath, [CLI, 'bogus'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
  assert.equal(badVerb.status, 2);
});

test('resolveTlaPackage falls back to $XDG_DATA_HOME/siso/tla when repo and local node_modules lack tla', (t) => {
  const dir = makeTempDir(t, 'formal-xdg-');
  const repoDir = join(dir, 'repo');
  const pkgDir = join(dir, 'xdg', 'siso', 'tla', 'node_modules', 'tla');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'tla', version: '0.0.22', license: 'MIT', main: 'index.mjs' }));
  writeFileSync(join(pkgDir, 'LICENSE'), 'MIT License\nPermission is hereby granted, free of charge, to any person.\n');
  writeFileSync(join(pkgDir, 'index.mjs'), 'export {};\n');

  const prevXdg = process.env['XDG_DATA_HOME'];
  const prevTla = process.env['SISO_TLA_PATH'];
  process.env['XDG_DATA_HOME'] = join(dir, 'xdg');
  delete process.env['SISO_TLA_PATH'];
  try {
    const resolved = resolveTlaPackage({ repoDir });
    assert.equal(resolved.ok, true);
    if (resolved.ok) {
      assert.equal(resolved.license.status, 'pure-mit');
      assert.equal(resolved.license.version, '0.0.22');
      assert.equal(resolved.entryPath, join(pkgDir, 'index.mjs'));
    }
  } finally {
    if (prevXdg === undefined) delete process.env['XDG_DATA_HOME'];
    else process.env['XDG_DATA_HOME'] = prevXdg;
    if (prevTla === undefined) delete process.env['SISO_TLA_PATH'];
    else process.env['SISO_TLA_PATH'] = prevTla;
  }
});

test('index barrel exports all tla-runner public symbols and classifyOutcome covers all polarity pairs', () => {
  assert.equal(formalIndex.DEFAULT_MAX_STORED_VALUES, DEFAULT_MAX_STORED_VALUES);
  assert.equal(formalIndex.FORMAL_REPORT_SCHEMA, FORMAL_REPORT_SCHEMA);
  assert.equal(formalIndex.STEP_CAPPED_PRAGMA, STEP_CAPPED_PRAGMA);
  assert.equal(formalIndex.checkFormalStatus, checkFormalStatus);
  assert.equal(formalIndex.checkTlaFiles, checkTlaFiles);
  assert.equal(formalIndex.classifyOutcome, classifyOutcome);
  assert.equal(formalIndex.inspectCompileSoundness, inspectCompileSoundness);
  assert.equal(formalIndex.inspectTlaLicense, inspectTlaLicense);
  assert.equal(formalIndex.inspectTlaLicenseText, inspectTlaLicenseText);
  assert.equal(formalIndex.resolveTlaPackage, resolveTlaPackage);
  assert.equal(formalIndex.runFormalSelfTest, runFormalSelfTest);
  assert.equal(formalIndex.scanFormalTargets, scanFormalTargets);

  assert.equal(classifyOutcome('error', 'proof'), 'unverified');
  assert.equal(classifyOutcome('error', 'disproof'), 'unverified');
  assert.equal(classifyOutcome('success', 'proof'), 'proven');
  assert.equal(classifyOutcome('invariant-violation', 'proof'), 'counterexample');
  assert.equal(classifyOutcome('success', 'disproof'), 'unexpected-pass');
  assert.equal(classifyOutcome('deadlock', 'disproof'), 'disproven');
});

test('parseArgs validates all CLI verbs, flags, positional args and error cases', () => {
  const empty = parseArgs([]);
  assert.ok('usageError' in empty && empty.usageError.startsWith('usage:'));
  const help = parseArgs(['--help']);
  assert.ok('usageError' in help && help.usageError.startsWith('usage:'));
  const shortHelp = parseArgs(['-h']);
  assert.ok('usageError' in shortHelp && shortHelp.usageError.startsWith('usage:'));
  const badVerb = parseArgs(['nope']);
  assert.ok('usageError' in badVerb && badVerb.usageError.includes('unknown verb "nope"'));

  for (const args of [
    ['check', '--repo'],
    ['check', '--root'],
    ['check', '--file'],
    ['check', '--tla-path'],
    ['check', '--polarity', 'bogus'],
    ['check', '--max-stored-values', '0'],
    ['check', '--max-stored-values', '1.5'],
    ['check', '--max-stored-values'],
    ['check', '--workers', '-1'],
    ['check', '--workers', 'abc'],
    ['check', '--bogus-flag'],
  ]) {
    const r = parseArgs(args);
    assert.ok('usageError' in r, `expected usageError for ${args.join(' ')}`);
  }

  const ok = parseArgs([
    'check', '--root', '/tmp/r', '--file', 'a.tla.ts', 'b.tla.ts', '--tla-path', '/tmp/tla',
    '--polarity', 'disproof', '--no-deadlock', '--deadlock', '--max-stored-values', '123',
    '--workers', '2', '--allow-modified-license', '--json',
  ]);
  assert.ok(!('usageError' in ok));
  assert.equal(ok.verb, 'check');
  assert.equal(ok.repoDir, resolve('/tmp/r'));
  assert.deepEqual(ok.files, ['a.tla.ts', 'b.tla.ts']);
  assert.equal(ok.tlaPath, '/tmp/tla');
  assert.equal(ok.polarity, 'disproof');
  assert.equal(ok.checkDeadlock, true);
  assert.equal(ok.maxStoredValues, 123);
  assert.equal(ok.workers, 2);
  assert.equal(ok.allowModifiedLicense, true);
  assert.equal(ok.json, true);

  const defaultCheck = parseArgs(['check']);
  assert.ok(!('usageError' in defaultCheck));
  assert.equal(defaultCheck.allowModifiedLicense, false);

  const noDeadlock = parseArgs(['check', '--repo', '/tmp/r2', '--no-deadlock']);
  assert.ok(!('usageError' in noDeadlock));
  assert.equal(noDeadlock.checkDeadlock, false);
});

test('renderCheckText formats top-level error, PASS, FAIL, UNVERIFIED, traces and soundness reasons', () => {
  const base: FormalCheckReport = {
    schema: FORMAL_REPORT_SCHEMA,
    ok: false,
    exitCode: 2,
    repoDir: '/tmp/r',
    polarity: 'proof',
    tlaVersion: '0.0.22',
    licenseStatus: 'pure-mit',
    files: [],
  };
  assert.match(renderCheckText({ ...base, error: 'NO_TARGETS: none' }), /^UNVERIFIED \(2\): NO_TARGETS: none\n$/);

  const passText = renderCheckText({
    ...base,
    ok: true,
    exitCode: 0,
    files: [{
      file: 'a.tla.ts',
      sourceSha256: '0123456789abcdef0123456789abcdef',
      polarity: 'proof',
      status: 'proven',
      rawStatus: 'success',
      generatedStates: 10,
      distinctStates: 4,
      depth: 2,
      compileMs: 12,
      checkMs: 34,
      checkDeadlock: true,
      originalCheckDeadlock: false,
      stepCappedPragma: false,
      invariants: ['Ok'],
      properties: [],
      exportCounts: { functions: 3, called: 3 },
      soundnessReasons: [],
    }],
  });
  assert.match(passText, /^PASS siso-formal \(proof, tla@0\.0\.22, license=pure-mit\)/);
  assert.match(passText, /\[proven\] a\.tla\.ts sha256=0123456789ab states=10\/4 depth=2 deadlock=true exports=3\/3/);

  const failText = renderCheckText({
    ...base,
    ok: false,
    exitCode: 1,
    tlaVersion: null,
    licenseStatus: null,
    files: [{
      file: 'b.tla.ts',
      sourceSha256: 'fedcba9876543210',
      polarity: 'proof',
      status: 'counterexample',
      rawStatus: 'invariant-violation',
      generatedStates: 5,
      distinctStates: 3,
      depth: 2,
      compileMs: 1,
      checkMs: 2,
      checkDeadlock: false,
      originalCheckDeadlock: false,
      stepCappedPragma: true,
      invariants: ['InvSafe'],
      properties: [],
      exportCounts: null,
      soundnessReasons: [],
      violationName: 'InvSafe',
      trace: [{ step: 1, action: '<Init>', state: { n: '0' } }],
      error: 'boom',
    }],
  });
  assert.match(failText, /^FAIL siso-formal \(proof, tla@\?, license=\?\)/);
  assert.match(failText, /exports=\?/);
  assert.match(failText, /violation: InvSafe \(trace steps: 1\)/);
  assert.match(failText, /error: boom/);

  const unvText = renderCheckText({
    ...base,
    ok: false,
    exitCode: 2,
    files: [{
      file: 'c.tla.ts',
      sourceSha256: 'aaaaaaaaaaaaaaaa',
      polarity: 'proof',
      status: 'unverified',
      rawStatus: 'error',
      generatedStates: 0,
      distinctStates: 0,
      depth: 0,
      compileMs: 1,
      checkMs: 0,
      checkDeadlock: true,
      originalCheckDeadlock: false,
      stepCappedPragma: false,
      invariants: [],
      properties: [],
      exportCounts: null,
      soundnessReasons: ['compile note: skip'],
      error: 'ignored when soundnessReasons non-empty',
    }],
  });
  assert.match(unvText, /^UNVERIFIED siso-formal/);
  assert.match(unvText, /soundness: compile note: skip/);
  assert.ok(!unvText.includes('error: ignored'));
});

test('formalCliMain exercises self-test, scan, status, check and usageError in-process', async (t) => {
  const dir = makeTempDir(t, 'formal-main-');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'a.tla.ts'), 'export let x = 0;\n');
  writeFileSync(join(dir, 'src', 'b.qnt'), 'module b {}\n');
  writeFileSync(join(dir, 'src', 'pure.core.ts'), 'export function step(x: number) { return x + 1; }\n');
  writeFileSync(join(dir, 'src', 'sync.ts'), "import { readFileSync } from 'node:fs';\nexport async function f() { return readFileSync; }\n");

  const capture = async (argv: readonly string[]): Promise<{ code: number; out: string; err: string }> => {
    let out = '';
    let err = '';
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    process.stdout.write = (chunk: string | Uint8Array) => { out += String(chunk); return true; };
    process.stderr.write = (chunk: string | Uint8Array) => { err += String(chunk); return true; };
    try {
      const code = await formalCliMain(argv);
      return { code, out, err };
    } finally {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    }
  };

  const bad = await capture(['bogus']);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /unknown verb "bogus"/);

  const stText = await capture(['self-test']);
  assert.equal(stText.code, 0);
  assert.match(stText.out, /PASS siso-formal self-test \(5 checks\)/);
  assert.match(stText.out, /\[ok\]/);

  const stJson = await capture(['self-test', '--json']);
  assert.equal(stJson.code, 0);
  assert.equal((JSON.parse(stJson.out) as { ok: boolean }).ok, true);

  const scanText = await capture(['scan', '--repo', dir]);
  assert.equal(scanText.code, 0);
  assert.match(scanText.out, /1 \.tla\.ts, 1 \.qnt, 2 TS candidates/);
  assert.match(scanText.out, /\[tla\] src\/a\.tla\.ts/);
  assert.match(scanText.out, /\[quint\] src\/b\.qnt/);
  assert.match(scanText.out, /\[candidate:direct-import\] src\/pure\.core\.ts/);
  assert.match(scanText.out, /\[candidate:extract\(node:fs,async\)\] src\/sync\.ts/);

  const scanJson = await capture(['scan', '--repo', dir, '--json']);
  assert.equal(scanJson.code, 0);
  assert.deepEqual((JSON.parse(scanJson.out) as { tlaModels: string[] }).tlaModels, ['src/a.tla.ts']);

  const statusText = await capture(['status', '--repo', dir, '--tla-path', join(dir, 'nope')]);
  assert.equal(statusText.code, 0);
  assert.match(statusText.out, /siso-formal status/);
  assert.match(statusText.out, /tla: missing/);
  assert.match(statusText.out, /quint: .* veilReady=/);
  assert.match(statusText.out, /inventory: 1 \.tla\.ts, 1 \.qnt, 2 candidates/);

  const statusJson = await capture(['status', '--repo', dir, '--tla-path', join(dir, 'nope'), '--json']);
  assert.equal(statusJson.code, 0);
  assert.equal((JSON.parse(statusJson.out) as { tla: { ok: boolean } }).tla.ok, false);

  const chkText = await capture(['check', '--repo', dir, '--tla-path', join(dir, 'nope')]);
  assert.equal(chkText.code, 2);
  assert.match(chkText.out, /UNVERIFIED \(2\):/);

  const chkJson = await capture(['check', '--repo', dir, '--tla-path', join(dir, 'nope'), '--json']);
  assert.equal(chkJson.code, 2);
  assert.equal((JSON.parse(chkJson.out) as { exitCode: number }).exitCode, 2);
});

test('license inspection handles each restriction clause, missing/invalid package.json and directory LICENSE', (t) => {
  for (const clause of [
    'All uses require prior written permission.',
    'No training, fine-tuning, or evaluation data allowed.',
    'No paid, hosted, or managed product or service allowed.',
  ]) {
    const r = inspectTlaLicenseText(`MIT License\nPermission is hereby granted.\n${clause}`, 'MIT', '0.0.22', 'LICENSE');
    assert.equal(r.status, 'modified-noai-nosaas', clause);
    assert.equal(r.restrictions.length, 1, clause);
  }

  const emptyDir = makeTempDir(t, 'formal-lic-empty-');
  const emptyRes = inspectTlaLicense(emptyDir);
  assert.equal(emptyRes.status, 'missing');
  assert.equal(emptyRes.packageJsonLicense, null);
  assert.equal(emptyRes.version, null);

  const badJsonDir = makeTempDir(t, 'formal-lic-badjson-');
  writeFileSync(join(badJsonDir, 'package.json'), '{not-json');
  mkdirSync(join(badJsonDir, 'LICENSE'), { recursive: true });
  writeFileSync(join(badJsonDir, 'LICENSE.md'), 'MIT License\nPermission is hereby granted, free of charge, to any person obtaining a copy.\n');
  const dirLicRes = inspectTlaLicense(badJsonDir);
  assert.equal(dirLicRes.status, 'pure-mit');
  assert.equal(dirLicRes.licenseFile, 'LICENSE.md');
  assert.equal(dirLicRes.packageJsonLicense, null);
});

test('resolveTlaPackage resolves exports object, exports string, main, dist fallback and nested entry files', (t) => {
  const mkPkg = (label: string, pkgJson: string | null, files: Record<string, string>, dirs: string[] = []): string => {
    const d = makeTempDir(t, `formal-res-${label}-`);
    if (pkgJson !== null) writeFileSync(join(d, 'package.json'), pkgJson);
    writeFileSync(join(d, 'LICENSE'), 'MIT License\nPermission is hereby granted, free of charge, to any person obtaining a copy.\n');
    for (const sub of dirs) mkdirSync(join(d, sub), { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(dirname(join(d, rel)), { recursive: true });
      writeFileSync(join(d, rel), content);
    }
    return d;
  };

  const expObj = mkPkg('expobj', JSON.stringify({ name: 'tla', version: '1.0.0', exports: { '.': { import: './esm.mjs' } } }), { 'esm.mjs': 'export {};\n' });
  const r1 = resolveTlaPackage({ repoDir: expObj, tlaPath: expObj });
  assert.equal(r1.ok, true);
  if (r1.ok) assert.equal(r1.entryPath, join(expObj, 'esm.mjs'));

  const expStr = mkPkg('expstr', JSON.stringify({ name: 'tla', version: '1.0.0', exports: { '.': './str.mjs' } }), { 'str.mjs': 'export {};\n' });
  const r2 = resolveTlaPackage({ repoDir: expStr, tlaPath: expStr });
  assert.equal(r2.ok, true);
  if (r2.ok) assert.equal(r2.entryPath, join(expStr, 'str.mjs'));

  const mainStr = mkPkg('main', JSON.stringify({ name: 'tla', version: '1.0.0', main: './m.mjs' }), { 'm.mjs': 'export {};\n' });
  const r3 = resolveTlaPackage({ repoDir: mainStr, tlaPath: mainStr });
  assert.equal(r3.ok, true);
  if (r3.ok) assert.equal(r3.entryPath, join(mainStr, 'm.mjs'));

  const mainDirFallback = mkPkg(
    'maindir',
    JSON.stringify({ name: 'tla', version: '1.0.0', main: './adir' }),
    { 'dist/index.js': 'export {};\n' },
    ['adir'],
  );
  const r4 = resolveTlaPackage({ repoDir: mainDirFallback, tlaPath: mainDirFallback });
  assert.equal(r4.ok, true);
  if (r4.ok) assert.equal(r4.entryPath, join(mainDirFallback, 'dist', 'index.js'));

  const noPkg = mkPkg('nopkg', null, { 'dist/index.js': 'export {};\n' });
  const r5 = resolveTlaPackage({ repoDir: noPkg, tlaPath: noPkg });
  assert.equal(r5.ok, true);
  if (r5.ok) assert.equal(r5.entryPath, join(noPkg, 'dist', 'index.js'));

  const badPkg = mkPkg('badpkg', '{broken', { 'dist/index.js': 'export {};\n' });
  const r6 = resolveTlaPackage({ repoDir: badPkg, tlaPath: badPkg });
  assert.equal(r6.ok, true);
  if (r6.ok) assert.equal(r6.entryPath, join(badPkg, 'dist', 'index.js'));

  const nested = mkPkg('nested', JSON.stringify({ name: 'tla', version: '0.0.22', license: 'MIT' }), { 'dist/sub/entry.mjs': 'export {};\n' });
  const r7 = resolveTlaPackage({ repoDir: nested, tlaPath: join(nested, 'dist', 'sub', 'entry.mjs') });
  assert.equal(r7.ok, true);
  if (r7.ok) {
    assert.equal(r7.packageDir, nested);
    assert.equal(r7.license.status, 'pure-mit');
  }
});

test('checkTlaFiles formats Error and non-Error compile failures and formalCliMain forwards all check flags and sets TZ=UTC', async (t) => {
  const dir = makeTempDir(t, 'formal-fwd-');
  const model = join(dir, 'ok.tla.ts');
  writeFileSync(model, 'export let x = 0;\n');

  const errEngine = makeStubEngine({
    compile: async () => { throw new Error('compile exploded'); },
  });
  const e1 = await checkTlaFiles({ repoDir: dir, files: [model], engine: errEngine });
  assert.equal(e1.exitCode, 2);
  assert.match(e1.files[0]?.error ?? '', /compile exploded/);

  const fakeTla = join(dir, 'fake-tla');
  mkdirSync(fakeTla, { recursive: true });
  writeFileSync(join(fakeTla, 'package.json'), JSON.stringify({ name: 'tla', version: '0.0.22', license: 'MIT', main: 'index.mjs' }));
  writeFileSync(join(fakeTla, 'LICENSE'), 'MIT License\nPermission is hereby granted.\nUses require prior written permission.');
  writeFileSync(join(fakeTla, 'index.mjs'), [
    'import { writeFileSync } from "node:fs";',
    'export async function compile() { return { source: "M", config: "INVARIANT Ok", notes: [], exportCounts: { functions: 1, called: 1 } }; }',
    'export function parseConfig() { return { checkDeadlock: false, invariants: ["Ok"], properties: [] }; }',
    'export async function check(opts) {',
    '  const seen = { checkDeadlock: opts.config.checkDeadlock, maxStoredValues: opts.maxStoredValues, workers: opts.workers };',
    '  writeFileSync(process.env.SISO_FORMAL_TEST_LOG, JSON.stringify(seen));',
    '  return { status: "invariant-violation", generatedStates: 3, distinctStates: 2, depth: 1, violation: { name: "Ok", trace: [] } };',
    '}',
    'export function formatValue(v) { return String(v); }',
  ].join('\n'));

  const logFile = join(dir, 'opts.json');
  const prevTz = process.env['TZ'];
  const prevLog = process.env['SISO_FORMAL_TEST_LOG'];
  process.env['TZ'] = 'America/New_York';
  process.env['SISO_FORMAL_TEST_LOG'] = logFile;
  const origOut = process.stdout.write.bind(process.stdout);
  let out = '';
  process.stdout.write = (chunk: string | Uint8Array) => { out += String(chunk); return true; };
  try {
    // Auto-discover model without --file, forward polarity/deadlock/maxStoredValues/workers/allowModifiedLicense
    const code = await formalCliMain([
      'check', '--repo', dir, '--tla-path', fakeTla,
      '--polarity', 'disproof', '--no-deadlock', '--max-stored-values', '77', '--workers', '3',
      '--allow-modified-license', '--json',
    ]);
    assert.equal(code, 0, out);
    assert.equal(process.env['TZ'], 'UTC');
    const rep = JSON.parse(out) as FormalCheckReport;
    assert.equal(rep.polarity, 'disproof');
    assert.equal(rep.files[0]?.status, 'disproven');

    // Explicit --file also passes cleanly and without --allow-modified-license is blocked
    out = '';
    const blockedCode = await formalCliMain(['check', '--repo', dir, '--file', model, '--tla-path', fakeTla, '--json']);
    assert.equal(blockedCode, 2, out);
  } finally {
    process.stdout.write = origOut;
    if (prevTz === undefined) delete process.env['TZ'];
    else process.env['TZ'] = prevTz;
    if (prevLog === undefined) delete process.env['SISO_FORMAL_TEST_LOG'];
    else process.env['SISO_FORMAL_TEST_LOG'] = prevLog;
  }

  const seen = JSON.parse(await import('node:fs').then((m) => m.readFileSync(logFile, 'utf8'))) as {
    checkDeadlock: boolean; maxStoredValues: number; workers: number;
  };
  assert.deepEqual(seen, { checkDeadlock: false, maxStoredValues: 77, workers: 3 });
});
