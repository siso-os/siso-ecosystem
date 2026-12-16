import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { BenchResult, Budget } from '../bench/index.ts';
import { checkStatusFreshness } from './sync-meta.ts';
import {
  formatTaskRoute,
  HOW_TO_UPDATE_CMD,
  runTaskRouteCli,
  statusOf,
  TASK_ROUTES,
} from './index.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function stubBench(budgets: readonly Budget[], overrides: Record<string, Partial<BenchResult>> = {}): BenchResult[] {
  return budgets.map((b) => ({
    id: b.id,
    runs: 3,
    samplesMs: [40, 42, 44],
    minMs: 40,
    p50Ms: 42,
    p95Ms: 44,
    exitCode: 0,
    bytes: 128,
    tokens: 32,
    wordTokens: 24,
    ...overrides[b.id],
  }));
}

function makeMiniRepo(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'siso-sync-meta-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'skills/demo'), { recursive: true });
  mkdirSync(join(dir, 'packages/bench'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'mini', version: '2.7.0' }));
  writeFileSync(join(dir, 'shape-budget.json'), JSON.stringify({ sourceLines: 100, lineLength: 160 }));
  writeFileSync(join(dir, 'skills/demo/SKILL.md'), '---\nname: demo\n---\n# demo\n');
  writeFileSync(
    join(dir, 'packages/bench/budgets.json'),
    JSON.stringify({
      schema: 'siso.bench-budgets/1',
      benchmarks: [
        { id: 'ast-grep-1f', argv: ['node', '-e', '0'], maxP50Ms: 250, maxP95Ms: 400, maxBytes: 4096, maxTokens: 1024 },
        { id: 'oxlint-1f', argv: ['node', '-e', '0'], maxP50Ms: 400, maxP95Ms: 600, maxBytes: 4096, maxTokens: 1024 },
        { id: 'tsgo-warm', argv: ['node', '-e', '0'], maxP50Ms: 1500, maxP95Ms: 2500, maxBytes: 8192, maxTokens: 2048 },
        { id: 'unit-test-1f', argv: ['node', '-e', '0'], maxP50Ms: 600, maxP95Ms: 900, maxBytes: 8192, maxTokens: 2048 },
      ],
    }),
  );
  return dir;
}

test('sync-meta: howToUpdate uses route verb and refuses publishing p50 when any benchmark exits non-zero', (t) => {
  const dir = makeMiniRepo(t);
  const okStatus = statusOf(dir, true, (bs) => stubBench(bs));
  assert.equal(okStatus['howToUpdate'], HOW_TO_UPDATE_CMD);
  assert.equal(okStatus['howToUpdate'], 'node bin/siso.ts route <task>');

  assert.throws(
    () => statusOf(dir, true, (bs) => stubBench(bs, { 'oxlint-1f': { exitCode: 1, p50Ms: 3.1 } })),
    /refusing to publish p50 timings for failed benchmark\(s\): oxlint-1f \(exit 1\)/,
  );
});

test('sync-meta --check: rejects tampered/forged benchP50Ms, broken howToUpdate, and failing live benchmarks (no theater)', (t) => {
  const dir = makeMiniRepo(t);
  const good = statusOf(dir, true, (bs) => stubBench(bs));
  const goodText = `${JSON.stringify(good, null, 2)}\n`;

  const pass = checkStatusFreshness(dir, goodText, { runBench: (bs) => stubBench(bs) });
  assert.equal(pass.ok, true, pass.reasons.join('; '));

  // Tamper benchP50Ms to bogus forged timings (old --check copied these into expected and passed!)
  const forged = { ...good, benchP50Ms: { 'ast-grep-1f': 0.01, 'oxlint-1f': 99999, 'tsgo-warm': -5, 'unit-test-1f': 42 } };
  const forgedCheck = checkStatusFreshness(dir, `${JSON.stringify(forged, null, 2)}\n`, { runBench: (bs) => stubBench(bs) });
  assert.equal(forgedCheck.ok, false);
  assert.ok(forgedCheck.reasons.some((r) => r.includes('ast-grep-1f stale')));
  assert.ok(forgedCheck.reasons.some((r) => r.includes('oxlint-1f (99999ms) exceeds budget')));
  assert.ok(forgedCheck.reasons.some((r) => r.includes('tsgo-warm must be a positive finite number')));

  // Old broken howToUpdate must fail --check
  const staleCmd = { ...good, howToUpdate: 'node bin/siso.ts ctx <task>' };
  const staleCheck = checkStatusFreshness(dir, `${JSON.stringify(staleCmd, null, 2)}\n`, { runBench: (bs) => stubBench(bs) });
  assert.equal(staleCheck.ok, false);
  assert.ok(staleCheck.reasons.some((r) => r.includes('howToUpdate drift')));

  // Non-zero live benchmark exit must fail --check
  const failedLive = checkStatusFreshness(dir, goodText, {
    runBench: (bs) => stubBench(bs, { 'tsgo-warm': { exitCode: 2 } }),
  });
  assert.equal(failedLive.ok, false);
  assert.ok(failedLive.reasons.some((r) => r.includes('tsgo-warm (exit 2)')));
});

test('task-router: covers all 10 required tasks, each <100 tokens with existing on-disk golden example', () => {
  const expected = [
    'add-gate', 'add-ast-rule', 'add-skill', 'add-bench', 'add-package',
    'speed-up-suite', 'upgrade-consumer', 'add-security-rule', 'add-adr', 'cut-release',
  ];
  assert.deepEqual(TASK_ROUTES.map((r) => r.task), expected);

  const list = runTaskRouteCli(['--list']);
  assert.equal(list.exit, 0);
  for (const slug of expected) {
    assert.ok(list.out.includes(slug), `--list includes ${slug}`);
    const res = runTaskRouteCli([slug]);
    assert.equal(res.exit, 0, res.err);
    const tokens = Math.ceil(Buffer.byteLength(res.out, 'utf8') / 4);
    assert.ok(tokens < 100, `route ${slug} is ${tokens} tokens, expected < 100`);
    const route = TASK_ROUTES.find((r) => r.task === slug);
    assert.ok(route !== undefined);
    assert.equal(res.out, formatTaskRoute(route));
    assert.equal(existsSync(join(REPO_ROOT, route.example)), true, `golden example exists: ${route.example}`);
  }
  assert.equal(runTaskRouteCli(['unknown-task']).exit, 2);
});
