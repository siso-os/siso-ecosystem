import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  computeKeysSha256,
  PROMOTION_RECEIPT_SCHEMA,
  verifyPromotionReceipt,
  verifyPromotionReceiptFile,
  writePromotionReceiptExclusive,
  type PromotionReceipt,
} from './promotion-receipt.ts';
import {
  evaluateBurnRateSlo,
  MULTI_WINDOW_BURN_SPECS,
  refuseQuietSlo,
  walLagSample,
  type MultiWindowSloInput,
} from './slo-engine.core.ts';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

function healthySloInput(): MultiWindowSloInput {
  return {
    errorBudgetRatio: 0.001, // 99.9% SLO
    minRequestsLong: 1000,
    minRequestsShort: 100,
    windows: {
      'fast-1h-5m': { long: { total: 10_000, errors: 5 }, short: { total: 1_000, errors: 0 } },
      'mid-6h-30m': { long: { total: 60_000, errors: 30 }, short: { total: 5_000, errors: 2 } },
      'slow-72h-6h': { long: { total: 720_000, errors: 360 }, short: { total: 60_000, errors: 30 } },
    },
  };
}

test('multi-window burn-rate evaluator defines 1h/5m @14.4x, 6h/30m @6x, and 72h/6h @1x', () => {
  assert.deepEqual(
    MULTI_WINDOW_BURN_SPECS.map((s) => [s.longWindowMinutes, s.shortWindowMinutes, s.burnMultiplier, s.severity]),
    [
      [60, 5, 14.4, 'page'],
      [360, 30, 6, 'page'],
      [4320, 360, 1, 'ticket'],
    ],
  );
  const ok = evaluateBurnRateSlo(healthySloInput());
  assert.equal(ok.status, 'ok');
  assert.equal(ok.shouldPage, false);
  assert.equal(ok.shouldTicket, false);
  assert.deepEqual(ok.alerts, []);
  assert.deepEqual(ok.refusedWindows, []);
});

test('multi-window burn-rate fires page on 1h/5m @14.4x and 6h/30m @6x, ticket on 72h/6h @1x', () => {
  // Fast burn: 0.015 / 0.001 = 15x (>= 14.4x) on both long and short.
  const fast = healthySloInput();
  const fastReport = evaluateBurnRateSlo({
    ...fast,
    windows: {
      ...fast.windows,
      'fast-1h-5m': { long: { total: 10_000, errors: 150 }, short: { total: 1_000, errors: 15 } },
    },
  });
  assert.equal(fastReport.status, 'alert');
  assert.equal(fastReport.shouldPage, true);
  assert.deepEqual(fastReport.alerts, ['fast-1h-5m']);

  // Single-window spike only (long is fine) MUST NOT page.
  const spikeOnly = evaluateBurnRateSlo({
    ...fast,
    windows: {
      ...fast.windows,
      'fast-1h-5m': { long: { total: 10_000, errors: 5 }, short: { total: 1_000, errors: 50 } },
    },
  });
  assert.equal(spikeOnly.status, 'ok');
  assert.equal(spikeOnly.shouldPage, false);

  // Mid burn: 0.006 / 0.001 = 6x exact boundary.
  const midReport = evaluateBurnRateSlo({
    ...fast,
    windows: {
      ...fast.windows,
      'mid-6h-30m': { long: { total: 10_000, errors: 60 }, short: { total: 1_000, errors: 6 } },
    },
  });
  assert.equal(midReport.status, 'alert');
  assert.equal(midReport.shouldPage, true);
  assert.deepEqual(midReport.alerts, ['mid-6h-30m']);

  // Slow burn: 0.001 / 0.001 = 1x -> ticket, not page.
  const slowReport = evaluateBurnRateSlo({
    ...fast,
    windows: {
      ...fast.windows,
      'slow-72h-6h': { long: { total: 100_000, errors: 100 }, short: { total: 10_000, errors: 10 } },
    },
  });
  assert.equal(slowReport.status, 'alert');
  assert.equal(slowReport.shouldPage, false);
  assert.equal(slowReport.shouldTicket, true);
  assert.deepEqual(slowReport.alerts, ['slow-72h-6h']);
});

test('refuseQuietSlo refuses zero and low-traffic windows and never masks active burn alerts', () => {
  assert.equal(refuseQuietSlo(0, 100, 'short').reason, 'zero-denominator');
  assert.equal(refuseQuietSlo(50, 100, 'short').reason, 'quiet-window');
  assert.equal(refuseQuietSlo(100, 100, 'short').refused, false);
  assert.equal(refuseQuietSlo(-1, 100, 'short').reason, 'invalid-input');

  const quiet = healthySloInput();
  const quietReport = evaluateBurnRateSlo({
    ...quiet,
    windows: {
      ...quiet.windows,
      'fast-1h-5m': { long: { total: 1000, errors: 0 }, short: { total: 20, errors: 0 } },
    },
  });
  assert.equal(quietReport.status, 'refused-quiet');
  assert.deepEqual(quietReport.refusedWindows, ['fast-1h-5m']);

  // Active mid burn still alerts even if slow window is quiet.
  const alertPlusQuiet = evaluateBurnRateSlo({
    ...quiet,
    windows: {
      ...quiet.windows,
      'mid-6h-30m': { long: { total: 10_000, errors: 70 }, short: { total: 1_000, errors: 7 } },
      'slow-72h-6h': { long: { total: 100, errors: 0 }, short: { total: 10, errors: 0 } },
    },
  });
  assert.equal(alertPlusQuiet.status, 'alert');
  assert.equal(alertPlusQuiet.shouldPage, true);
  assert.deepEqual(alertPlusQuiet.alerts, ['mid-6h-30m']);
  assert.deepEqual(alertPlusQuiet.refusedWindows, ['slow-72h-6h']);

  // Invalid errorBudgetRatio returns invalid.
  assert.equal(evaluateBurnRateSlo({ ...quiet, errorBudgetRatio: 0 }).status, 'invalid');
  assert.equal(evaluateBurnRateSlo({ ...quiet, errorBudgetRatio: 1 }).status, 'invalid');
});

test('walLagSample handles healthy, lagging, stale, future, and reversed LSNs', () => {
  const ok = walLagSample({
    primaryLsnBytes: 1_000_000n,
    replicaLsnBytes: 999_500n,
    observedAtMs: 10_000,
    nowMs: 12_000,
    maxAgeMs: 5_000,
    maxLagBytes: 1_024n,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.lagBytes, 500n);
  assert.equal(ok.ageMs, 2_000);

  const lagging = walLagSample({
    primaryLsnBytes: 20_000,
    replicaLsnBytes: 10_000,
    observedAtMs: 10_000,
    nowMs: 11_000,
    maxAgeMs: 5_000,
    maxLagBytes: 4_096,
  });
  assert.equal(lagging.ok, false);
  assert.equal(lagging.status, 'lagging');
  assert.equal(lagging.lagBytes, 10_000n);

  const stale = walLagSample({
    primaryLsnBytes: 100n,
    replicaLsnBytes: 100n,
    observedAtMs: 1_000,
    nowMs: 10_000,
    maxAgeMs: 5_000,
    maxLagBytes: 1_024n,
  });
  assert.equal(stale.status, 'stale');

  const future = walLagSample({
    primaryLsnBytes: 100n,
    replicaLsnBytes: 100n,
    observedAtMs: 10_001,
    nowMs: 10_000,
    maxAgeMs: 5_000,
    maxLagBytes: 1_024n,
  });
  assert.equal(future.status, 'invalid');

  const reversed = walLagSample({
    primaryLsnBytes: 100n,
    replicaLsnBytes: 200n,
    observedAtMs: 9_000,
    nowMs: 10_000,
    maxAgeMs: 5_000,
    maxLagBytes: 1_024n,
  });
  assert.equal(reversed.status, 'invalid');
});

test('promotion receipt enforces exclusive create, sha, gateFailures===0, keysSha256, age cap, and rejects future dates', () => {
  const keys = ['gate.typecheck', 'gate.lint', 'gate.tests'];
  const keysSha256 = computeKeysSha256(keys);
  assert.equal(keysSha256, computeKeysSha256([...keys].toReversed()));
  assert.throws(() => computeKeysSha256([]), TypeError);
  assert.throws(() => computeKeysSha256(['a', 'a']), TypeError);

  const nowMs = 1_700_000_000_000;
  const receipt: PromotionReceipt = {
    schema: PROMOTION_RECEIPT_SCHEMA,
    sha: SHA_A,
    producedAtMs: nowMs - 30_000,
    gateFailures: 0,
    keysSha256,
    denominatorCount: keys.length,
    env: 'staging',
    signer: 'ci-runner',
  };
  const expected = {
    sha: SHA_A,
    nowMs,
    maxAgeMs: 600_000,
    expectedKeysSha256: keysSha256,
  };

  assert.deepEqual(verifyPromotionReceipt(receipt, expected), { allow: true, reasons: [] });

  assert.equal(verifyPromotionReceipt({ ...receipt, sha: SHA_B }, expected).allow, false);
  assert.equal(verifyPromotionReceipt({ ...receipt, gateFailures: 1 }, expected).allow, false);
  assert.equal(verifyPromotionReceipt({ ...receipt, gateFailures: -1 }, expected).allow, false);
  assert.equal(verifyPromotionReceipt({ ...receipt, keysSha256: computeKeysSha256(['gate.typecheck']) }, expected).allow, false);
  assert.equal(verifyPromotionReceipt({ ...receipt, producedAtMs: nowMs - 600_001 }, expected).allow, false);
  assert.equal(verifyPromotionReceipt({ ...receipt, producedAtMs: nowMs + 60_001 }, expected).allow, false);
  assert.equal(verifyPromotionReceipt({ ...receipt, producedAtMs: nowMs + 1 }, { ...expected, maxFutureSkewMs: 0 }).allow, false);
  assert.equal(verifyPromotionReceipt({ ...receipt, extraField: true }, expected).allow, false);

  const dir = mkdtempSync(join(tmpdir(), 'siso-promo-receipt-'));
  try {
    const file = join(dir, 'receipt.json');
    const first = writePromotionReceiptExclusive(file, receipt);
    assert.equal(first.ok, true);
    assert.deepEqual(verifyPromotionReceiptFile(file, expected), { allow: true, reasons: [] });

    // Second write to same path MUST refuse to overwrite (O_CREAT | O_EXCL).
    const second = writePromotionReceiptExclusive(file, { ...receipt, sha: SHA_B });
    assert.equal(second.ok, false);
    if (!second.ok) assert.equal(second.reason, 'already-exists');

    // Verify original receipt on disk stayed intact.
    assert.deepEqual(verifyPromotionReceiptFile(file, expected), { allow: true, reasons: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
