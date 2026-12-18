// siso-formal tests: offline fail-closed runner, scanner, license trap detector, polarity, deadlock guard and CLI contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  STEP_CAPPED_PRAGMA,
  checkTlaFiles,
  inspectCompileSoundness,
  inspectTlaLicense,
  inspectTlaLicenseText,
  resolveTlaPackage,
  runFormalSelfTest,
  scanFormalTargets,
} from './index.ts';
import type { TlaEngine } from './index.ts';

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
  mkdirSync(join(dir, 'node_modules', 'ignored'), { recursive: true });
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

  const scan = spawnSync(process.execPath, [CLI, 'scan', '--repo', ROOT, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
  assert.equal(scan.status, 0, scan.stderr);
  const scanJson = JSON.parse(scan.stdout) as { quintSpecs: string[] };
  assert.ok(scanJson.quintSpecs.includes('packages/formal/idempotency-ledger.qnt'));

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
