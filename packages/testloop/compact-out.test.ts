import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CI_TELEMETRY_SCHEMA,
  estimateCompactTokens,
  formatCiTelemetry,
  formatCompactCheckResult,
  formatCompactTestResult,
  isCompactMode,
  telemetryFromCheck,
  telemetryFromSuite,
} from './compact-out.ts';
import type { CheckStepLike } from './compact-out.ts';
import { formatHuman } from './index.ts';
import type { FileReport, SuiteResult } from './index.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function makeFile(idx: number, overrides: Partial<FileReport> = {}): FileReport {
  return {
    file: `packages/mod-${String(idx).padStart(3, '0')}/feature-${idx}.test.ts`,
    status: 'pass',
    ms: 12 + (idx % 40),
    isolation: 'none',
    isolatedBecause: [],
    reason: '',
    counts: { pass: 8, fail: 0, skip: 0, todo: 0 },
    errors: [],
    stored: true,
    inputs: 4,
    ...overrides,
  };
}

function makeSuite(files: readonly FileReport[], wallMs = 412): SuiteResult {
  const cached = files.filter((f) => f.status === 'cached').length;
  const pass = files.filter((f) => f.status === 'pass').length;
  const fail = files.filter((f) => f.status === 'fail').length;
  const unaffected = files.filter((f) => f.status === 'unaffected').length;
  return {
    ok: fail === 0,
    wallMs,
    root: '/repo',
    node: 'v22.20.0',
    mode: 'cached',
    trace: { mode: 'graph', why: 'test' },
    isolation: 'none',
    concurrency: 4,
    files,
    counts: { files: files.length, cached, ran: pass + fail, pass, fail, unaffected },
  };
}

test('formatCompactTestResult: 182-file green run collapses to 1 line <= 25 tokens with >100x byte/token shrinkage', (t) => {
  const files = Array.from({ length: 182 }, (_, i) => makeFile(i + 1));
  const suite = makeSuite(files, 412);
  const human = formatHuman(suite, 412);
  const compact = formatCompactTestResult(suite, 412);
  const lines = compact.trimEnd().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(compact, 'PASS 182/182 files (0 fail, 0 skip) 412ms [0 cached, 182 ran]\n');

  const compactTokens = estimateCompactTokens(compact);
  const humanTokens = estimateCompactTokens(human);
  const byteRatio = Buffer.byteLength(human, 'utf8') / Buffer.byteLength(compact, 'utf8');
  const tokenRatio = humanTokens / compactTokens;
  t.diagnostic(
    `182-file green: human=${Buffer.byteLength(human)}B (${humanTokens} tok) -> `
      + `compact=${Buffer.byteLength(compact)}B (${compactTokens} tok), ratio=${byteRatio.toFixed(1)}x`,
  );
  assert.ok(compactTokens <= 25, `expected <= 25 tokens, got ${compactTokens}`);
  assert.ok(byteRatio > 100, `expected >100x byte reduction, got ${byteRatio.toFixed(1)}x`);
  assert.ok(tokenRatio > 100, `expected >100x token reduction, got ${tokenRatio.toFixed(1)}x`);

  // Cached-heavy run matches exact prompt shape
  const cachedFiles = Array.from({ length: 182 }, (_, i) => makeFile(i + 1, { status: i < 178 ? 'cached' : 'pass' }));
  const cachedCompact = formatCompactTestResult(makeSuite(cachedFiles, 412), 412);
  assert.equal(cachedCompact, 'PASS 182/182 files (0 fail, 0 skip) 412ms [178 cached, 4 ran]\n');
  assert.ok(estimateCompactTokens(cachedCompact) <= 25);
});

test('formatCompactTestResult: red run keeps 100% of error signal, caps at 12 lines & <= 150 tokens/failure, emits 1-line rerun', () => {
  const verboseDiff = [
    'ledger rejects float cents: AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
    '  + actual: 19.99',
    '  - expected: 1999',
    '    at Context.<anonymous> (packages/mod-002/feature-2.test.ts:44:10)',
    '    at node:internal/test_runner/test:820:15',
    ...Array.from({ length: 20 }, (_, i) => `  diff detail line ${i + 1}`),
  ].join('\n');
  const files = [
    makeFile(1),
    makeFile(2, { status: 'fail', counts: { pass: 4, fail: 1, skip: 0, todo: 0 }, errors: [verboseDiff] }),
    makeFile(3, { status: 'cached' }),
    makeFile(4, { status: 'fail', counts: { pass: 2, fail: 1, skip: 0, todo: 0 }, errors: ['auth checks capability: expected 403 got 200'] }),
  ];
  const out = formatCompactTestResult(makeSuite(files, 185), 185);
  assert.doesNotMatch(out, /feature-1\.test\.ts/);
  assert.doesNotMatch(out, /feature-3\.test\.ts/);
  assert.match(out, /FAIL packages\/mod-002\/feature-2\.test\.ts/);
  assert.match(out, /ledger rejects float cents/);
  assert.match(out, /actual: 19\.99/);
  assert.match(out, /FAIL packages\/mod-004\/feature-4\.test\.ts/);
  assert.match(out, /auth checks capability/);
  assert.match(out, /rerun: TZ=UTC node --test packages\/mod-002\/feature-2\.test\.ts packages\/mod-004\/feature-4\.test\.ts$/m);

  const tokensPerFailure = estimateCompactTokens(out) / 2;
  assert.ok(tokensPerFailure <= 150, `expected <= 150 tokens/failure, got ${tokensPerFailure}`);
  const fail2Section = out.split('FAIL packages/mod-004')[0] ?? '';
  const fail2DetailLines = fail2Section.split('\n').filter((l) => l.startsWith('  x '));
  assert.ok(fail2DetailLines.length >= 2 && fail2DetailLines.length <= 12);
});

test('formatCompactCheckResult: 26/26 green -> 1 line <= 25 tokens; red -> failing steps, first 10 actionable lines, --only rerun', () => {
  const greenSteps: CheckStepLike[] = Array.from({ length: 26 }, (_, i) => ({
    name: `step-${i + 1}`,
    ok: true,
    ms: 46,
    cached: i > 4,
    exit: 0,
    tail: '',
  }));
  const green = formatCompactCheckResult(greenSteps, 1200);
  assert.equal(green, 'VERIFY PASS 26/26 steps 1.2s\n');
  assert.ok(estimateCompactTokens(green) <= 25);

  const noisyTail = [
    '',
    '----------',
    ...Array.from({ length: 18 }, (_, i) => `\u001b[31merror line ${i + 1}: packages/foo.ts:${i + 1}\u001b[0m`),
  ].join('\n');
  const redSteps: CheckStepLike[] = [
    ...greenSteps.slice(0, 24),
    { name: 'oxlint', ok: false, ms: 90, cached: false, exit: 1, tail: noisyTail },
    { name: 'typecheck', ok: false, ms: 210, cached: false, exit: 2, tail: 'TS2322: Type string is not assignable to number\n' },
  ];
  const red = formatCompactCheckResult(redSteps, 1500);
  assert.doesNotMatch(red, /step-1\b/);
  assert.match(red, /FAIL oxlint \(exit 1, 90ms\)/);
  assert.match(red, /FAIL typecheck \(exit 2, 210ms\)/);
  assert.match(red, /error line 1: packages\/foo\.ts:1/);
  assert.doesNotMatch(red, /error line 11:/);
  assert.equal(red.includes(String.fromCharCode(0x1b)), false);
  assert.match(red, /rerun: TZ=UTC node bin\/siso-check\.ts --only oxlint,typecheck$/m);
});

test('isCompactMode + CLI wiring: --compact and SISO_COMPACT=1 work on siso-check and siso-test without breaking JSON', (t) => {
  assert.equal(isCompactMode(true, {}), true);
  assert.equal(isCompactMode(false, { SISO_COMPACT: '1' }), true);
  assert.equal(isCompactMode(false, {}), false);

  const checkCompact = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'bin/siso-check.ts'), '--only', 'stack,bugs', '--no-cache', '--compact'],
    { cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } },
  );
  assert.equal(checkCompact.status, 0, checkCompact.stdout + checkCompact.stderr);
  assert.match(checkCompact.stdout, /^VERIFY PASS 2\/2 steps \d+(?:\.\d+)?(?:ms|s)\n$/);

  const checkEnv = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'bin/siso-check.ts'), '--only', 'stack', '--no-cache'],
    { cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, TZ: 'UTC', SISO_COMPACT: '1' } },
  );
  assert.equal(checkEnv.status, 0, checkEnv.stdout + checkEnv.stderr);
  assert.match(checkEnv.stdout, /^VERIFY PASS 1\/1 steps /);

  const tmpRepo = mkdtempSync(join(tmpdir(), 'siso-compact-test-'));
  t.after(() => rmSync(tmpRepo, { recursive: true, force: true }));
  mkdirSync(join(tmpRepo, 'test'), { recursive: true });
  writeFileSync(join(tmpRepo, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test "test/*.test.ts"' } }));
  writeFileSync(
    join(tmpRepo, 'test/ok.test.ts'),
    "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('ok', () => assert.equal(1, 1));\n",
  );

  const testCompact = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'bin/siso-test.ts'), '--repo', tmpRepo, '--trace=off', '--compact', '--telemetry'],
    { encoding: 'utf8', env: { ...process.env, TZ: 'UTC', NODE_TEST_CONTEXT: undefined } },
  );
  assert.equal(testCompact.status, 0, testCompact.stdout + testCompact.stderr);
  assert.match(testCompact.stdout, /^PASS 1\/1 files \(0 fail, 0 skip\) \d+ms \[0 cached, 1 ran\]\n$/);

  assert.match(testCompact.stderr, /CI_TELEMETRY .*"schema":"siso.ci-telemetry\/1"/);
  assert.ok(testCompact.stderr.includes(`"rawBytes":${Buffer.byteLength(testCompact.stdout)}`));
  assert.ok(testCompact.stderr.includes(`"tokens":${estimateCompactTokens(testCompact.stdout)}`));
  assert.ok(testCompact.stderr.includes('"tokenUnit":"est."'));

  const testEnv = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'bin/siso-test.ts'), '--repo', tmpRepo, '--trace=off'],
    { encoding: 'utf8', env: { ...process.env, TZ: 'UTC', SISO_COMPACT: '1', NODE_TEST_CONTEXT: undefined } },
  );
  assert.equal(testEnv.status, 0, testEnv.stdout + testEnv.stderr);
  assert.match(testEnv.stdout, /^PASS 1\/1 files \(0 fail, 0 skip\) \d+ms \[1 cached, 0 ran\]\n$/);

  const suiteTel = telemetryFromSuite(makeSuite([makeFile(1, { status: 'cached' }), makeFile(2, { status: 'pass' })]), 42.4);
  assert.deepEqual(suiteTel, {
    schema: CI_TELEMETRY_SCHEMA, ok: true, wallMs: 42, passed: 2, failed: 0, cached: 1, ran: 1,
    tokens: estimateCompactTokens(formatCompactTestResult(makeSuite([makeFile(1, { status: 'cached' }), makeFile(2, { status: 'pass' })]), 42.4)),
  });
  const checkSteps: CheckStepLike[] = [
    { name: 'typecheck', ok: true, ms: 100, cached: true },
    { name: 'lint', ok: false, ms: 50, exit: 1, tail: 'err' },
  ];
  const checkTel = telemetryFromCheck(checkSteps);
  assert.equal(checkTel.schema, CI_TELEMETRY_SCHEMA);
  assert.equal(checkTel.ok, false);
  assert.equal(checkTel.wallMs, 150);
  assert.equal(checkTel.passed, 1);
  assert.equal(checkTel.failed, 1);
  assert.equal(checkTel.cached, 1);
  assert.equal(checkTel.ran, 1);
  assert.match(formatCiTelemetry(checkTel), /^CI_TELEMETRY \{"schema":"siso\.ci-telemetry\/1",/);
});
