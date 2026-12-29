// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseJson } from '../contract/contract.api.ts';
import {
  ARENA_RECEIPT_SCHEMA,
  buildInterleavedSchedule,
  checkRatchet,
  computeArenaReceiptSha256,
  computePercentile,
  isPermissiveLicence,
  runArenaSuite,
  runBedrockRatchetSelfTest,
  runBedrockSelfSuite,
  validateArenaReceipt,
  validateContenderLicence,
  type ArenaReceipt,
  type ArenaSuite,
} from './index.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function makeValidReceipt(overrides: Partial<Omit<ArenaReceipt, 'sha256'>> = {}): ArenaReceipt {
  const body: Omit<ArenaReceipt, 'sha256'> = {
    schema: ARENA_RECEIPT_SCHEMA,
    suite_id: 'unit-suite',
    ts: '2026-12-29T16:00:00Z',
    host_info: { platform: 'linux', arch: 'arm64', node_version: '22.18.0', cpu_count: 8 },
    contenders: [
      {
        name: 'subject-a',
        version: '1.0.0',
        licence: 'MIT',
        kind: 'subject',
        metrics: {
          latency_p50_ms: 1.0,
          latency_p95_ms: 1.2,
          latency_p99_ms: 1.4,
          pass_rate: 1,
          peak_rss_mib: 64,
          size_bytes: 1024,
          samples: 10,
        },
      },
      {
        name: 'competitor-b',
        version: '1.0.0',
        licence: 'Apache-2.0',
        kind: 'competitor',
        metrics: {
          latency_p50_ms: 2.5,
          latency_p95_ms: 3.0,
          latency_p99_ms: 3.5,
          pass_rate: 1,
          peak_rss_mib: 80,
          size_bytes: 2048,
          samples: 10,
        },
      },
    ],
    winner: 'subject-a',
    ratio_vs_best_competitor: 2.5,
    verdict: 'beats',
    ...overrides,
  };
  return { ...body, sha256: computeArenaReceiptSha256(body) };
}

test('interleaved ABAB scheduling alternates contenders across warmup and measured rounds', async () => {
  assert.deepEqual(buildInterleavedSchedule(2, 4), [0, 1, 0, 1, 0, 1, 0, 1]);
  assert.deepEqual(buildInterleavedSchedule(3, 2), [0, 1, 2, 0, 1, 2]);
  assert.deepEqual(buildInterleavedSchedule(2, 0), []);

  const observed: string[] = [];
  const suite: ArenaSuite = {
    suite_id: 'interleave-check',
    description: 'Verifies ABAB round order.',
    warmup_rounds: 2,
    measured_rounds: 4,
    contenders: [
      {
        name: 'alpha',
        version: '1.0.0',
        licence: 'MIT',
        kind: 'subject',
        runner: () => true,
      },
      {
        name: 'beta',
        version: '1.0.0',
        licence: 'BSD-3-Clause',
        kind: 'competitor',
        runner: () => true,
      },
    ],
  };

  const receipt = await runArenaSuite(suite, {
    nowIso: '2026-12-29T16:00:00Z',
    onRound: (ev) => observed.push(`${ev.phase}:${String(ev.round)}:${ev.contenderName}`),
  });
  assert.deepEqual(observed, [
    'warmup:0:alpha', 'warmup:0:beta',
    'warmup:1:alpha', 'warmup:1:beta',
    'measured:0:alpha', 'measured:0:beta',
    'measured:1:alpha', 'measured:1:beta',
    'measured:2:alpha', 'measured:2:beta',
    'measured:3:alpha', 'measured:3:beta',
  ]);
  assert.equal(validateArenaReceipt(receipt).ok, true);
  assert.equal(receipt.contenders[0]?.metrics.samples, 4);
  assert.equal(receipt.contenders[1]?.metrics.samples, 4);
});

test('exact percentile math handles sorted, unsorted, single-element, and boundary inputs', () => {
  const sample = [10, 2, 8, 4, 6, 1, 9, 3, 7, 5];
  assert.equal(computePercentile(sample, 0), 1);
  assert.equal(computePercentile(sample, 50), 5.5);
  assert.ok(Math.abs(computePercentile(sample, 95) - 9.55) < 1e-12);
  assert.ok(Math.abs(computePercentile(sample, 99) - 9.91) < 1e-12);
  assert.equal(computePercentile(sample, 100), 10);
  assert.equal(computePercentile([42], 95), 42);
  assert.equal(computePercentile([], 50), 0);
  assert.throws(() => computePercentile(sample, -1));
  assert.throws(() => computePercentile(sample, 101));
});

test('licence allowlist permits MIT/Apache/BSD/ISC and refuses copyleft/proprietary contenders', async () => {
  for (const good of ['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'mit']) {
    assert.equal(isPermissiveLicence(good), true);
    assert.equal(validateContenderLicence(good).ok, true);
  }
  for (const bad of ['GPL-3.0', 'AGPL-3.0-only', 'LGPL-2.1', 'Proprietary', '']) {
    assert.equal(isPermissiveLicence(bad), false);
    assert.equal(validateContenderLicence(bad).ok, false);
  }

  const badSuite: ArenaSuite = {
    suite_id: 'bad-licence',
    description: 'Must fail closed on GPL.',
    warmup_rounds: 0,
    measured_rounds: 1,
    contenders: [
      { name: 'gpl-tool', version: '1.0.0', licence: 'GPL-3.0', kind: 'competitor', runner: () => true },
    ],
  };
  await assert.rejects(() => runArenaSuite(badSuite), /DISALLOWED_LICENCE/);
});

test('validateArenaReceipt fails closed on tampered sha256, bad fields, ordering violations, and leaks', () => {
  const clean = makeValidReceipt();
  assert.equal(validateArenaReceipt(clean).ok, true);

  // Tampered digest
  const tampered: ArenaReceipt = { ...clean, ratio_vs_best_competitor: 9.9 };
  const tamperedRes = validateArenaReceipt(tampered);
  assert.equal(tamperedRes.ok, false);
  if (!tamperedRes.ok) assert.match(tamperedRes.error, /sha256 mismatch/);

  // Unknown field
  const unknownRes = validateArenaReceipt({ ...clean, extra_field: 123 });
  assert.equal(unknownRes.ok, false);

  // Banned sensitive field (e.g. hostname)
  const hostnameRes = validateArenaReceipt({
    ...clean,
    host_info: { ...clean.host_info, hostname: 'private-box.local' },
  });
  assert.equal(hostnameRes.ok, false);

  // Broken percentile ordering (p50 > p95)
  const badOrder = makeValidReceipt({
    contenders: [
      {
        name: 'subject-a',
        version: '1.0.0',
        licence: 'MIT',
        kind: 'subject',
        metrics: {
          latency_p50_ms: 5.0,
          latency_p95_ms: 2.0,
          latency_p99_ms: 6.0,
          pass_rate: 1,
          peak_rss_mib: 64,
          size_bytes: 100,
        },
      },
    ],
    winner: 'subject-a',
    ratio_vs_best_competitor: null,
  });
  const badOrderRes = validateArenaReceipt(badOrder);
  assert.equal(badOrderRes.ok, false);

  // Secret leak inside a field
  const synth = ['ghp', '_'].join('') + 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8';
  const leaky = makeValidReceipt({ suite_id: `suite-${synth}` });
  const leakRes = validateArenaReceipt(leaky);
  assert.equal(leakRes.ok, false);
  if (!leakRes.ok) assert.match(leakRes.error, /leaked secret/);
});

test('checkRatchet enforces 1.15x p95 limit, pass-rate drop refusal, and accepts improvements', () => {
  const baseline = makeValidReceipt();
  const baseSub = baseline.contenders[0];
  const baseComp = baseline.contenders[1];
  assert.ok(baseSub && baseComp);

  // Within 1.15x (1.2 * 1.10 = 1.32ms) -> PASS
  const within = makeValidReceipt({
    contenders: [
      { ...baseSub, metrics: { ...baseSub.metrics, latency_p95_ms: 1.32 } },
      baseComp,
    ],
  });
  const passRes = checkRatchet(within, baseline, 1.15);
  assert.equal(passRes.ok, true);
  assert.equal(passRes.failures.length, 0);

  // Beyond 1.15x (1.2 * 1.25 = 1.50ms) -> FAIL
  const regressed = makeValidReceipt({
    contenders: [
      {
        ...baseSub,
        metrics: { ...baseSub.metrics, latency_p95_ms: 1.5, latency_p99_ms: 1.8 },
      },
      baseComp,
    ],
  });
  const failRes = checkRatchet(regressed, baseline, 1.15);
  assert.equal(failRes.ok, false);
  assert.ok(failRes.failures.some((f) => f.code === 'p95_regression'));

  // Pass-rate drop -> FAIL even if faster
  const droppedPass = makeValidReceipt({
    contenders: [
      { ...baseSub, metrics: { ...baseSub.metrics, latency_p50_ms: 0.8, latency_p95_ms: 0.9, pass_rate: 0.9 } },
      baseComp,
    ],
  });
  const dropRes = checkRatchet(droppedPass, baseline, 1.15);
  assert.equal(dropRes.ok, false);
  assert.ok(dropRes.failures.some((f) => f.code === 'pass_rate_dropped'));
});

test('bedrock-self suite runs under 2s, emits valid siso.arena-receipt/1, and catches planted 4x regression', async () => {
  const t0 = performance.now();
  const receipt = await runBedrockSelfSuite({ warmupRounds: 2, measuredRounds: 10, corpusMultiplier: 2 });
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs < 2000, `bedrock-self took ${elapsedMs.toFixed(1)}ms (budget < 2000ms)`);
  assert.equal(receipt.schema, ARENA_RECEIPT_SCHEMA);
  assert.equal(receipt.suite_id, 'bedrock-self');
  assert.equal(validateArenaReceipt(receipt).ok, true);
  assert.equal(receipt.contenders.length, 2);
  for (const c of receipt.contenders) {
    assert.equal(c.metrics.pass_rate, 1);
    assert.ok(c.metrics.latency_p95_ms > 0, `${c.name} must record positive measured p95`);
    assert.ok(c.metrics.peak_rss_mib > 0, `${c.name} must record positive measured RSS`);
  }

  const selfTest = await runBedrockRatchetSelfTest({ warmupRounds: 2, measuredRounds: 10, corpusMultiplier: 2 });
  assert.equal(selfTest.ok, true, 'planted slowdown must be caught by 1.15x ratchet');
  assert.equal(selfTest.ratchet.ok, false);
  assert.ok(selfTest.ratchet.failures.some((f) => f.code === 'p95_regression'));
});

test('bin/siso.ts arena CLI executes bedrock-self and outputs a valid receipt', () => {
  const res = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'bin/siso.ts'), 'arena', '--suite', 'bedrock-self', '--rounds', '6', '--warmup', '1'],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(res.status, 0, res.stderr);
  const parsed: unknown = parseJson(res.stdout);
  const validated = validateArenaReceipt(parsed);
  assert.equal(validated.ok, true);
});
