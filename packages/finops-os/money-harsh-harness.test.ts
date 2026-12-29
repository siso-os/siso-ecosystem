// Planted-exploit and clean tests for the adversarial money harsh-harness & Idiot-Index margin-floor gate.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { main } from './bin/siso-finops.ts';
import {
  MONEY_HARNESS_SCHEMA,
  allocateMinorUnits,
  createReferenceMoneyLedger,
  evaluateIdiotIndex,
  runAdversarialMoneyHarness,
} from './index.ts';
import type {
  AdversarialMoneyLedger,
  Finding,
  FxConvertRequest,
  FxConvertResult,
  IdiotIndexInput,
  JournalRequest,
  LedgerOpResult,
  RefundRequest,
  SplitResult,
  TransferRequest,
} from './index.ts';

const rules = (found: readonly Finding[]): string[] => [...new Set(found.map((f) => f.rule))].toSorted();
const INITIAL = { USD: { alice: 100_000, bob: 100_000, merchant: 100_000 } };

const wrapLedger = (overrides: Partial<AdversarialMoneyLedger>): AdversarialMoneyLedger => {
  const base = createReferenceMoneyLedger(INITIAL);
  return {
    postTransfer: (req) => (overrides.postTransfer ? overrides.postTransfer(req) : base.postTransfer(req)),
    postJournal: (req) => (overrides.postJournal ? overrides.postJournal(req) : base.postJournal(req)),
    refundCapture: (req) => (overrides.refundCapture ? overrides.refundCapture(req) : base.refundCapture(req)),
    convertFx: (req) => (overrides.convertFx ? overrides.convertFx(req) : base.convertFx(req)),
    allocateSplit: (totalMinor, weights, currency) =>
      overrides.allocateSplit ? overrides.allocateSplit(totalMinor, weights, currency) : base.allocateSplit(totalMinor, weights, currency),
    snapshot: () => (overrides.snapshot ? overrides.snapshot() : base.snapshot()),
  };
};

const CLEAN_SKU: IdiotIndexInput = {
  sku: 'siso-core-pro',
  currency: 'USD',
  revenueMinor: 100_000,
  rawComputeFloorMinor: 10_000,
  costLines: [
    { category: 'raw-compute', amountMinor: 10_000, attributed: true },
    { category: 'storage-and-net', amountMinor: 5_000, attributed: true },
    { category: 'support-ops', amountMinor: 5_000, attributed: true },
  ],
  policy: {
    minMarginBps: 7_500,
    maxIdiotIndex: '2.500',
  },
};

test('money-harness: clean integer-cent ledger passes 1,000+ adversarial ops with conservation held', () => {
  const ledger = createReferenceMoneyLedger(INITIAL);
  const report = runAdversarialMoneyHarness(ledger, { seeds: [1, 7, 42], opsPerSeed: 350 });
  assert.equal(report.schema, MONEY_HARNESS_SCHEMA);
  assert.equal(report.ok, true);
  assert.deepEqual(report.findings, []);
  assert.ok(report.totalOps >= 1_050);

  const snap = ledger.snapshot();
  const usdTotal = Object.values(snap.balances['USD'] ?? {}).reduce((acc, v) => acc + v, 0n);
  assert.equal(usdTotal, 300_000n);
});

test('money-harness: catches planted double-spend race allowing balance to go negative', () => {
  const balances: Record<string, bigint> = { alice: 100_000n, bob: 100_000n, merchant: 100_000n };
  const base = createReferenceMoneyLedger(INITIAL);
  const buggy = wrapLedger({
    postTransfer(req: TransferRequest): LedgerOpResult {
      if (req.idempotencyKey.includes(':race-')) {
        const units = BigInt(req.amountMinor);
        balances[req.fromAccount] = (balances[req.fromAccount] ?? 0n) - units;
        balances[req.toAccount] = (balances[req.toAccount] ?? 0n) + units;
        return { ok: true };
      }
      return base.postTransfer(req);
    },
    snapshot() {
      return { balances: { USD: { ...balances } }, journals: base.snapshot().journals };
    },
  });
  const report = runAdversarialMoneyHarness(buggy, { seeds: [1], opsPerSeed: 20 });
  assert.equal(report.ok, false);
  assert.ok(rules(report.findings).includes('money-harness/double-spend'));
});

test('money-harness: catches planted buggy ledger accepting negative, zero, NaN, unsafe, and fractional amounts', () => {
  const base = createReferenceMoneyLedger(INITIAL);
  const buggy = wrapLedger({
    postTransfer(req: TransferRequest): LedgerOpResult {
      if (req.idempotencyKey.includes(':invalid-')) return { ok: true };
      return base.postTransfer(req);
    },
  });
  const report = runAdversarialMoneyHarness(buggy, { seeds: [1], opsPerSeed: 10 });
  assert.equal(report.ok, false);
  const invalidFindings = report.findings.filter((f) => f.rule === 'money-harness/invalid-amount-accepted');
  assert.equal(invalidFindings.length, 6);
});

test('money-harness: catches planted float-rounding FX penny-shave leak', () => {
  const buggy = wrapLedger({
    convertFx(req: FxConvertRequest): FxConvertResult {
      // Planted floor truncation instead of exact half-to-even conversion.
      const scaled = Math.floor(req.fromMinor * Number(req.rateText));
      return { ok: true, toMinor: scaled };
    },
  });
  const report = runAdversarialMoneyHarness(buggy, { seeds: [1], opsPerSeed: 15 });
  assert.equal(report.ok, false);
  assert.ok(rules(report.findings).includes('money-harness/fx-penny-shave'));
});

test('money-harness: catches planted over-refund exceeding original capture', () => {
  const base = createReferenceMoneyLedger(INITIAL);
  const buggy = wrapLedger({
    refundCapture(req: RefundRequest): LedgerOpResult {
      if (req.captureId.endsWith(':cap-1')) return { ok: true };
      return base.refundCapture(req);
    },
  });
  const report = runAdversarialMoneyHarness(buggy, { seeds: [1], opsPerSeed: 10 });
  assert.equal(report.ok, false);
  assert.ok(rules(report.findings).includes('money-harness/over-refund'));
});

test('money-harness: catches planted idempotency-key double-apply on exact replay', () => {
  const base = createReferenceMoneyLedger(INITIAL);
  let replayCount = 0;
  const buggy = wrapLedger({
    postTransfer(req: TransferRequest): LedgerOpResult {
      if (req.idempotencyKey.endsWith(':idem-tx-1')) {
        replayCount++;
        const { captureId: _, ...rest } = req;
        return base.postTransfer({ ...rest, idempotencyKey: `non-idem-${replayCount}` });
      }
      return base.postTransfer(req);
    },
  });
  const report = runAdversarialMoneyHarness(buggy, { seeds: [1], opsPerSeed: 10 });
  assert.equal(report.ok, false);
  assert.ok(rules(report.findings).includes('money-harness/idempotency-double-apply'));
});

test('money-harness: catches planted idempotency-key payload hijack', () => {
  const base = createReferenceMoneyLedger(INITIAL);
  const seenKeys = new Set<string>();
  const buggy = wrapLedger({
    postTransfer(req: TransferRequest): LedgerOpResult {
      if (seenKeys.has(req.idempotencyKey)) return { ok: true, replayed: true };
      const res = base.postTransfer(req);
      if (res.ok) seenKeys.add(req.idempotencyKey);
      return res;
    },
  });
  const report = runAdversarialMoneyHarness(buggy, { seeds: [1], opsPerSeed: 10 });
  assert.equal(report.ok, false);
  assert.ok(rules(report.findings).includes('money-harness/idempotency-payload-hijack'));
});

test('money-harness: catches planted unbalanced debit/credit journal acceptance', () => {
  const base = createReferenceMoneyLedger(INITIAL);
  const buggy = wrapLedger({
    postJournal(req: JournalRequest): LedgerOpResult {
      if (req.id.endsWith(':unbalanced-1')) return { ok: true };
      return base.postJournal(req);
    },
  });
  const report = runAdversarialMoneyHarness(buggy, { seeds: [1], opsPerSeed: 10 });
  assert.equal(report.ok, false);
  assert.ok(rules(report.findings).includes('money-harness/unbalanced-journal'));
});

test('money-harness: catches planted split-penny truncation leak', () => {
  const buggy = wrapLedger({
    allocateSplit(totalMinor: number, weights: readonly number[]): SplitResult {
      const weightTotal = weights.reduce((a, b) => a + b, 0);
      const parts = weights.map((w) => Number((BigInt(totalMinor) * BigInt(w)) / BigInt(weightTotal)));
      return { ok: true, parts };
    },
  });
  const report = runAdversarialMoneyHarness(buggy, { seeds: [1], opsPerSeed: 10 });
  assert.equal(report.ok, false);
  assert.ok(rules(report.findings).includes('money-harness/split-conservation-breach'));
});

test('money-harness: catches planted global supply conservation breach', () => {
  const base = createReferenceMoneyLedger(INITIAL);
  let calls = 0;
  const buggy = wrapLedger({
    snapshot() {
      calls++;
      const snap = base.snapshot();
      if (calls > 5) {
        return {
          balances: { USD: { ...snap.balances['USD'], phantom_fee: 1n } },
          journals: snap.journals,
        };
      }
      return snap;
    },
  });
  const report = runAdversarialMoneyHarness(buggy, { seeds: [1], opsPerSeed: 10 });
  assert.equal(report.ok, false);
  assert.ok(rules(report.findings).includes('money-harness/conservation-breach'));
});

test('money-harness: allocateMinorUnits strictly conserves exact minor units across prime weights', () => {
  assert.deepEqual(allocateMinorUnits(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(allocateMinorUnits(1, [1, 1, 1]), [1, 0, 0]);
  const split = allocateMinorUnits(10_001, [3, 7, 11]);
  assert.ok(split !== null);
  assert.equal(
    split.reduce((a, b) => a + b, 0),
    10_001,
  );
  assert.equal(allocateMinorUnits(-5, [1, 2]), null);
  assert.equal(allocateMinorUnits(100, [0, 1]), null);
});

test('idiot-index: clean SKU passes with exact integer margin bps and Idiot-Index ratio', () => {
  const report = evaluateIdiotIndex(CLEAN_SKU);
  assert.equal(report.schema, MONEY_HARNESS_SCHEMA);
  assert.equal(report.ok, true);
  assert.equal(report.totalDeliveredCostMinor, 20_000);
  assert.equal(report.grossProfitMinor, 80_000);
  assert.equal(report.grossMarginBps, 8_000);
  assert.equal(report.idiotIndexMilli, 2_000);
  assert.equal(report.idiotIndexRatio, '2.000');
  assert.deepEqual(report.findings, []);
});

test('idiot-index: catches planted Idiot-Index ceiling breach', () => {
  const bloated = evaluateIdiotIndex({
    ...CLEAN_SKU,
    costLines: [
      { category: 'raw-compute', amountMinor: 10_000, attributed: true },
      { category: 'bloat-layer', amountMinor: 20_000, attributed: true },
    ],
    policy: { minMarginBps: 6_500, maxIdiotIndexMilli: 2_500 },
  });
  assert.equal(bloated.ok, false);
  assert.equal(bloated.idiotIndexRatio, '3.000');
  assert.deepEqual(rules(bloated.findings), ['idiot-index/idiot-index-breach']);
});

test('idiot-index: catches planted gross margin-floor collapse', () => {
  const lowMargin = evaluateIdiotIndex({
    ...CLEAN_SKU,
    revenueMinor: 50_000,
    policy: { minMarginBps: 7_500, maxIdiotIndex: '2.500' },
  });
  assert.equal(lowMargin.ok, false);
  assert.equal(lowMargin.grossMarginBps, 6_000);
  assert.deepEqual(rules(lowMargin.findings), ['idiot-index/margin-floor-breach']);
});

test('idiot-index: fails closed on unattributed cost lines, zero phantom floor, and below-physics cost', () => {
  const unattributed = evaluateIdiotIndex({
    ...CLEAN_SKU,
    costLines: [
      { category: 'raw-compute', amountMinor: 10_000, attributed: true },
      { category: 'mystery-bucket', amountMinor: 5_000, attributed: false },
    ],
  });
  assert.deepEqual(rules(unattributed.findings), ['idiot-index/unattributed-cost']);

  const zeroFloor = evaluateIdiotIndex({ ...CLEAN_SKU, rawComputeFloorMinor: 0 });
  assert.deepEqual(rules(zeroFloor.findings), ['idiot-index/zero-floor']);

  const belowPhysics = evaluateIdiotIndex({
    ...CLEAN_SKU,
    costLines: [{ category: 'raw-compute', amountMinor: 9_000, attributed: true }],
  });
  assert.deepEqual(rules(belowPhysics.findings), ['idiot-index/below-physics-floor']);
});

test('finops CLI harness: exits 0 on clean config, 1 on economics breach with siso.money-harness/1 JSON, and 2 on bad usage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-finops-harness-'));
  try {
    const run = (...argv: string[]): readonly [number, string] => {
      const out: string[] = [];
      return [
        main(argv, (t) => {
          out.push(t);
        }),
        out.join(''),
      ];
    };
    const save = (name: string, value: unknown): string => {
      const p = join(dir, name);
      writeFileSync(p, JSON.stringify(value));
      return p;
    };

    const cleanPath = save('clean.json', {
      schema: MONEY_HARNESS_SCHEMA,
      seeds: [1, 7, 42],
      opsPerSeed: 350,
      initialBalances: INITIAL,
      idiotIndex: [CLEAN_SKU],
    });
    const [okCode, okOut] = run('harness', '--config', cleanPath);
    assert.equal(okCode, 0);
    assert.match(okOut, /harness: clean, \d+ ops, 1 SKUs/);

    const badPath = save('bad.json', {
      schema: MONEY_HARNESS_SCHEMA,
      idiotIndex: [{ ...CLEAN_SKU, revenueMinor: 40_000 }],
    });
    const [failCode, failOut] = run('harness', '--config', badPath, '--json');
    assert.equal(failCode, 1);
    assert.match(failOut, /"schema": "siso\.money-harness\/1"[\s\S]*"ok": false[\s\S]*idiot-index\/margin-floor-breach/);

    assert.equal(run('harness')[0], 2);
    assert.equal(run('harness', '--config', join(dir, 'nope.json'))[0], 2);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
