// SPDX-License-Identifier: MIT
// Deterministic + planted-bug verification suite for the unified `bedrock bench` CLI.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { timeBudget } from '../../test-support/time-budget.ts';
import { main as cliMain } from '../../bin/bedrock-bench.ts';
import {
  runUnifiedBench,
  UNIFIED_AGENT_SCHEMA,
  UNIFIED_BENCH_SCHEMA,
  unifiedBenchMain,
  type UnifiedBenchScorecard,
} from './index.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = join(REPO_ROOT, 'bin/bedrock-bench.ts');
const TMP = mkdtempSync(join(tmpdir(), 'bedrock-bench-unified-'));
after(() => rmSync(TMP, { recursive: true, force: true }));

let seq = 0;
function makeRepo(files: Readonly<Record<string, string>>): string {
  const dir = join(TMP, `repo-${String(++seq)}`);
  mkdirSync(dir, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body, 'utf8');
  }
  return dir;
}

function cleanSyntheticFiles(): Record<string, string> {
  return {
    'package.json': `${JSON.stringify({
      name: 'clean-demo',
      version: '1.0.0',
      type: 'module',
      license: 'MIT',
      scripts: { test: 'node --test "src/*.test.ts"' },
      dependencies: {},
      devDependencies: {},
    }, null, 2)}\n`,
    'tsconfig.json': `${JSON.stringify({
      compilerOptions: {
        target: 'es2023',
        module: 'nodenext',
        strict: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        noEmit: true,
      },
    }, null, 2)}\n`,
    'AGENTS.md': '# clean-demo\n\nCommands: `npm test`.\nWalls: strict TypeScript, zero runtime deps.\n',
    'src/index.ts': 'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
    'src/index.test.ts': [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "import { add } from './index.ts';",
      "test('add sums integers', () => { assert.equal(add(2, 3), 5); });",
      '',
    ].join('\n'),
  };
}

function runCli(args: readonly string[], cwd = REPO_ROOT): {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
} {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, TZ: 'UTC' },
  });
  return { status: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}

function runInProcess(args: readonly string[]): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  let stdout = '';
  let stderr = '';
  const status = unifiedBenchMain(args, { out: (s) => { stdout += s; }, err: (s) => { stderr += s; } });
  return { status, stdout, stderr };
}

function isScorecard(v: unknown): v is UnifiedBenchScorecard {
  return isRecord(v)
    && typeof v['schema'] === 'string'
    && typeof v['generatedAt'] === 'string'
    && isRecord(v['target'])
    && typeof v['mode'] === 'string'
    && typeof v['elapsedMs'] === 'number'
    && typeof v['overall'] === 'number'
    && typeof v['grade'] === 'string'
    && Array.isArray(v['ceilings'])
    && Array.isArray(v['dimensions'])
    && Array.isArray(v['agentPunchList'])
    && isRecord(v['badges']);
}

function parseScorecard(raw: string): UnifiedBenchScorecard {
  const v = parseJson(raw);
  assert.ok(isScorecard(v), `expected UnifiedBenchScorecard JSON: ${raw.slice(0, 200)}`);
  return v;
}

test('clean synthetic repo passes --fast --json within budget with valid siso.bench-scorecard/1', () => {
  const repo = makeRepo(cleanSyntheticFiles());
  const res = runCli([repo, '--fast', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const card = parseScorecard(res.stdout);
  assert.equal(card.schema, UNIFIED_BENCH_SCHEMA);
  assert.equal(card.mode, 'fast');
  assert.equal(card.target.name, 'clean-demo');
  assert.ok(card.elapsedMs < timeBudget(5_000), `expected <5s, got ${card.elapsedMs}ms`);
  assert.equal(card.ceilings.length, 0);
  assert.equal(card.dimensions.length, 7);
  assert.ok(card.overall >= 80, `clean repo scored ${card.overall}`);
  assert.equal(card.badges.score.schemaVersion, 1);
  assert.equal(card.badges.grade.schemaVersion, 1);

  // Scars must explicitly report UNMEASURED when no SCARS.json exists (never faked as 100).
  const scars = card.dimensions.find((d) => d.id === 'scars');
  assert.equal(scars?.status, 'UNMEASURED');
  assert.equal(scars?.score, null);

  // Web must report N/A when no HTML/CSS/web assets exist and stay out of average denominator.
  const web = card.dimensions.find((d) => d.id === 'web');
  assert.equal(web?.status, 'N/A');
  assert.equal(web?.score, null);
});

test('planted-bug #1: hardcoded secret caps overall <= 55, redacts value, and fails --min-score 60', () => {
  const fakeToken = ['ghp', '_'].join('') + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  const repo = makeRepo({
    ...cleanSyntheticFiles(),
    'src/secrets.ts': `export const TOKEN = '${fakeToken}';\n`,
  });
  const res = runInProcess([repo, '--fast', '--json', '--min-score', '60']);
  assert.equal(res.status, 1, 'expected non-zero exit when capped below --min-score 60');
  assert.match(res.stderr, /below --min-score 60/);
  assert.ok(!res.stdout.includes(fakeToken), 'stdout must never echo raw secret');
  const card = parseScorecard(res.stdout);
  assert.ok(card.overall <= 55, `expected <= 55, got ${card.overall}`);
  assert.ok(card.ceilings.some((c) => c.id === 'security:secret' && c.ceiling === 55 && c.binding));
});

test('planted-bug #1b: SQL string concat and shell injection cap overall <= 55 and fail --min-score 60', () => {
  const sqlLine = ['export const findUser = (uid: string): string => ', '`SELECT id FROM users WHERE id = $', '{uid}`;'].join('');
  const shellLine = [
    "import { execSync } from 'node:child_process';",
    ['export const run = (arg: string): Buffer => execSync(`ls $', '{arg}`);'].join(''),
  ].join('\n');
  const repo = makeRepo({
    ...cleanSyntheticFiles(),
    'src/query.ts': `${sqlLine}\n`,
    'src/shell.ts': `${shellLine}\n`,
  });
  const res = runInProcess([repo, '--fast', '--json', '--min-score', '60']);
  assert.equal(res.status, 1);
  const card = parseScorecard(res.stdout);
  assert.ok(card.overall <= 55, `expected <= 55, got ${card.overall}`);
  assert.ok(card.ceilings.some((c) => c.id === 'security:sql-concat' && c.ceiling === 55));
  assert.ok(card.ceilings.some((c) => c.id === 'security:shell-injection' && c.ceiling === 55));
});

test('planted-bug #2: skipped test enforces hard ceiling <= 74 and marks latency guard failed', () => {
  const skippedLine = ['test', ".skip('unproven behavior', () => { assert.equal(1, 2); });"].join('');
  const repo = makeRepo({
    ...cleanSyntheticFiles(),
    'src/index.test.ts': [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "import { add } from './index.ts';",
      "test('add sums integers', () => { assert.equal(add(2, 3), 5); });",
      skippedLine,
      '',
    ].join('\n'),
  });
  const card = runUnifiedBench(repo, { mode: 'fast' });
  assert.ok(card.overall <= 74, `expected <= 74, got ${card.overall}`);
  assert.ok(card.ceilings.some((c) => c.id === 'hygiene:skipped-test' && c.ceiling === 74 && c.binding));
  const latency = card.dimensions.find((d) => d.id === 'latency');
  assert.equal(latency?.partner.ok, false);
});

test('planted-bug #3: denied BSL-1.1 and AGPL-3.0 licenses in package.json trigger security ceiling <= 55', () => {
  for (const badLicense of ['BSL-1.1', 'AGPL-3.0']) {
    const files = cleanSyntheticFiles();
    files['package.json'] = files['package.json']?.replace('"MIT"', `"${badLicense}"`) ?? '';
    const repo = makeRepo(files);
    const res = runInProcess([repo, '--fast', '--json', '--min-score', '60']);
    assert.equal(res.status, 1, `${badLicense} must fail --min-score 60`);
    const card = parseScorecard(res.stdout);
    assert.ok(card.overall <= 55, `${badLicense} expected <= 55, got ${card.overall}`);
    const sec = card.dimensions.find((d) => d.id === 'security');
    assert.ok(sec?.findings.some((f) => f.id === 'security:denied-spdx'), `${badLicense} must be flagged by security`);
    assert.ok(card.ceilings.some((c) => c.id === 'security:denied-spdx' && c.ceiling === 55));
  }
});

test('enterprise ee/ folder, prod stub ceiling <= 65, web auto-activation, and SCARS.json measurement work cleanly', () => {
  const stubToken = ['NOT', '_WIRED'].join('');
  const repo = makeRepo({
    ...cleanSyntheticFiles(),
    'bin/serve.ts': `export const MODE = '${stubToken}';\n`,
    'packages/billing/ee/enterprise.ts': 'export const paid = true;\n',
    'web/index.html': '<!doctype html><html><head></head><body><img src="/a.png"><p>We are 10x faster!</p></body></html>\n',
    'SCARS.json': `${JSON.stringify({
      schema: 'siso.scars/1',
      scars: [{
        id: 'SCAR-001',
        title: 'Regression guard',
        machineGuard: 'src/index.test.ts',
        plant: { file: 'src/index.ts', search: 'return a + b;', replace: 'return a - b;' },
      }],
    }, null, 2)}\n`,
  });
  const card = runUnifiedBench(repo, { mode: 'fast' });
  assert.ok(card.overall <= 65, `prod stub must cap <= 65, got ${card.overall}`);
  assert.ok(card.ceilings.some((c) => c.id === 'hygiene:prod-stub' && c.ceiling === 65));
  const sec = card.dimensions.find((d) => d.id === 'security');
  assert.ok(sec?.findings.some((f) => f.id === 'security:enterprise-ee'));
  const web = card.dimensions.find((d) => d.id === 'web');
  assert.equal(web?.status, 'MEASURED');
  assert.ok(web?.findings.some((f) => f.id === 'web:missing-viewport'));
  assert.ok(web?.findings.some((f) => f.id === 'web:missing-alt'));
  assert.ok(web?.findings.some((f) => f.id === 'web:unsourced-hype'));
  const scars = card.dimensions.find((d) => d.id === 'scars');
  assert.equal(scars?.status, 'MEASURED');
  assert.equal(scars?.score, 80);
});

test('--agent NDJSON ranks fixes by pointsPerEdit and --emit-badges writes valid Shields.io v1 JSON', () => {
  const fakeToken = ['ghp', '_'].join('') + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2';
  const repo = makeRepo({
    ...cleanSyntheticFiles(),
    'src/leak.ts': `export const KEY = '${fakeToken}';\n`,
  });
  const badgeDir = join(TMP, 'badges-out');
  const res = runInProcess([repo, '--fast', '--agent', '--emit-badges', badgeDir]);
  assert.equal(res.status, 0, res.stderr);

  const lines = res.stdout.trim().split('\n').filter((l) => l.length > 0);
  assert.ok(lines.length >= 2, `expected summary + fix lines, got ${lines.length}`);
  const header = parseJson(lines[0] ?? '');
  assert.ok(isRecord(header) && header['schema'] === UNIFIED_AGENT_SCHEMA);
  const fixes = lines.slice(1).map((l) => parseJson(l));
  assert.ok(fixes.length >= 1);
  let prevPpe = Number.POSITIVE_INFINITY;
  for (const item of fixes) {
    assert.ok(isRecord(item));
    const ppe = Number(item['pointsPerEdit']);
    assert.ok(Number.isFinite(ppe) && ppe <= prevPpe, 'fixes must be ranked descending by pointsPerEdit');
    prevPpe = ppe;
  }

  const scoreBadge = parseJson(readFileSync(join(badgeDir, 'bedrock-score.json'), 'utf8'));
  const gradeBadge = parseJson(readFileSync(join(badgeDir, 'bedrock-grade.json'), 'utf8'));
  assert.ok(isRecord(scoreBadge) && scoreBadge['schemaVersion'] === 1 && scoreBadge['label'] === 'bedrock score');
  assert.ok(isRecord(gradeBadge) && gradeBadge['schemaVersion'] === 1 && gradeBadge['label'] === 'bedrock grade');
  assert.match(String(scoreBadge['message']), /^\d+(?:\.\d+)?\/100$/);
  assert.match(String(gradeBadge['message']), /^[A-F][+-]?$/);
});

test('CLI default human output, shebang, exported main, --help, and bad usage exit codes behave cleanly', () => {
  assert.ok(readFileSync(CLI, 'utf8').startsWith('#!/usr/bin/env node\n'));
  const repo = makeRepo(cleanSyntheticFiles());
  const human = runInProcess([repo, '--fast']);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /^BEDROCK BENCH \| clean-demo/m);
  assert.match(human.stdout, /^OVERALL: /m);
  assert.match(human.stdout, /^DIMENSIONS:/m);
  assert.match(human.stdout, /^TOP 3 FIXES:/m);

  let out = '';
  assert.equal(cliMain(['--help'], { out: (s) => { out += s; }, err: () => {} }), 0);
  assert.match(out, /^usage: bedrock-bench/);
  assert.equal(runInProcess(['--bogus-flag']).status, 2);
  assert.equal(runInProcess([join(TMP, 'does-not-exist')]).status, 2);
});

test('self-run against siso-ecosystem produces a valid measured scorecard with zero binding ceilings', () => {
  const card = runUnifiedBench(REPO_ROOT, { mode: 'fast', displayTarget: '.' });
  assert.equal(card.schema, UNIFIED_BENCH_SCHEMA);
  assert.equal(card.target.name, '@siso/ecosystem');
  assert.equal(card.dimensions.length, 7);
  assert.deepEqual(card.ceilings, []);
  const scars = card.dimensions.find((d) => d.id === 'scars');
  assert.equal(scars?.status, 'MEASURED');
  assert.ok((scars?.score ?? 0) >= 80, `scars score ${String(scars?.score)}`);
  const sec = card.dimensions.find((d) => d.id === 'security');
  assert.equal(sec?.status, 'MEASURED');
  assert.equal(sec?.score, 100, `expected clean security score, got ${String(sec?.score)}`);
  assert.ok(card.overall >= 70 && card.overall <= 100, `observed overall ${card.overall}`);
});
