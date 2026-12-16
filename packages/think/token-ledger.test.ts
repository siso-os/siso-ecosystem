// Planted-fault tests for the token ledger: every law goes RED on a planted defect and GREEN on clean input.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  EMPTY_LEDGER,
  LedgerError,
  appendDailyUsage,
  computeUtilisation,
  costPerAcceptedChange,
  isAccepted,
  parseChangeReceipts,
  parseLedgerJsonl,
  renderLedgerJsonl,
  shadowCostMinor,
  type ChangeReceipt,
  type LedgerErrorCode,
  type PriceCard,
  type TokenLedger,
  type UsageRow,
} from './token-ledger.ts';

const TODAY = '2026-12-10';
const WINDOW = { from: '2026-12-01', to: '2026-12-10' } as const;

// Minor units (cents) per billion tokens: $4/M input = 400 cents/M = 400_000 cents/B.
const CARD: PriceCard = {
  asOf: '2026-11-15',
  currency: 'USD',
  models: {
    'model-large-5': { status: 'current', input: 400_000, cachedInput: 20_000, cacheWrite: 800_000, output: 2_000_000 },
    'model-small-5': { status: 'current', input: 10_000, cachedInput: 1_000, cacheWrite: 20_000, output: 50_000 },
    'model-small-4': { status: 'retired', input: 100_000, cachedInput: 10_000, cacheWrite: 200_000, output: 500_000 },
  },
};

const row = (over: Partial<UsageRow> = {}): UsageRow => ({
  day: '2026-12-05',
  machine: 'node-a',
  provider: 'claude',
  model: 'model-large-5',
  input: 1_000_000,
  cachedInput: 9_000_000,
  cacheWrite: 500_000,
  output: 200_000,
  reasoning: 50_000,
  costMinor: 1_000,
  ...over,
});

function refuses(fn: () => unknown, code: LedgerErrorCode): void {
  assert.throws(fn, (error: unknown) => error instanceof LedgerError && error.code === code, `expected ${code}`);
}

function ledgerOf(...rows: UsageRow[]): TokenLedger {
  let ledger = EMPTY_LEDGER;
  for (const r of rows) ledger = appendDailyUsage(ledger, { day: r.day, machine: r.machine, rows: [r] }).ledger;
  return ledger;
}

test('monotonic ledger: a new day lands, a higher snapshot raises it, an equal one is unchanged', () => {
  const first = appendDailyUsage(EMPTY_LEDGER, { day: '2026-12-05', machine: 'node-a', rows: [row()] });
  assert.equal(first.outcome, 'new-day');
  assert.equal(first.ledger.rows[0]?.tokens, 10_700_000, 'tokens = input + cachedInput + cacheWrite + output; reasoning is inside output');
  const raised = appendDailyUsage(first.ledger, { day: '2026-12-05', machine: 'node-a', rows: [row({ output: 300_000, costMinor: 1_200 })] });
  assert.equal(raised.outcome, 'raised');
  const same = appendDailyUsage(raised.ledger, { day: '2026-12-05', machine: 'node-a', rows: [row({ output: 300_000, costMinor: 1_200 })] });
  assert.equal(same.outcome, 'unchanged');
  assert.equal(same.ledger.rows.length, 1);
});

test('PLANTED: truncated telemetry (a lower day total) is refused, not silently written', () => {
  const ledger = ledgerOf(row());
  refuses(() => appendDailyUsage(ledger, { day: '2026-12-05', machine: 'node-a', rows: [row({ cachedInput: 1_000 })] }), 'DAILY_REGRESSION');
  refuses(() => appendDailyUsage(ledger, { day: '2026-12-05', machine: 'node-a', rows: [] }), 'DAILY_REGRESSION');
});

test('PLANTED: the cost total is a ratchet too: same tokens with less money is a regression', () => {
  const ledger = ledgerOf(row());
  refuses(() => appendDailyUsage(ledger, { day: '2026-12-05', machine: 'node-a', rows: [row({ costMinor: 999 })] }), 'DAILY_REGRESSION');
});

test('a day is replaced whole: a renamed model moves tokens instead of counting them twice', () => {
  const ledger = ledgerOf(row({ model: 'model-large-5' }));
  const renamed = appendDailyUsage(ledger, { day: '2026-12-05', machine: 'node-a', rows: [row({ model: 'model-large-5b' })] });
  assert.equal(renamed.ledger.rows.length, 1);
  assert.equal(renamed.ledger.rows[0]?.model, 'model-large-5b');
  const otherMachine = appendDailyUsage(renamed.ledger, { day: '2026-12-05', machine: 'node-b', rows: [row({ machine: 'node-b' })] });
  assert.equal(otherMachine.ledger.rows.length, 2, 'another machine on the same day is its own day');
});

test('a forced lowering needs a reason and leaves a correction record', () => {
  const ledger = ledgerOf(row());
  const lower = { day: '2026-12-05', machine: 'node-a', rows: [row({ cachedInput: 0 })] };
  refuses(() => appendDailyUsage(ledger, lower, { reason: '  ' }), 'FORCE_WITHOUT_REASON');
  const forced = appendDailyUsage(ledger, lower, { reason: 'double-counted import on this day' });
  assert.deepEqual(forced.ledger.corrections, [
    { day: '2026-12-05', machine: 'node-a', fromTokens: 10_700_000, toTokens: 1_700_000, reason: 'double-counted import on this day' },
  ]);
});

test('PLANTED: float money is refused everywhere it can enter', () => {
  const fixturePath = new URL('./fixtures/float-reject.json', import.meta.url);
  const bad = JSON.parse(readFileSync(fixturePath, 'utf8')) as { readonly badMinor: number; readonly badUsd: number };
  refuses(() => ledgerOf(row({ costMinor: bad.badMinor })), 'FLOAT_MONEY');
  refuses(() => ledgerOf(row({ costMinor: Number.NaN })), 'FLOAT_MONEY');
  const legacy = `${JSON.stringify({ ...row(), tokens: 10_700_000, costUsd: bad.badUsd })}\n`;
  refuses(() => parseLedgerJsonl(legacy), 'FLOAT_MONEY');
  const floatRate: PriceCard = { ...CARD, models: { 'model-large-5': { status: 'current', input: 0.5, cachedInput: 0, cacheWrite: 0, output: 0 } } };
  refuses(() => computeUtilisation(ledgerOf(row()), 1e9, { card: floatRate, today: TODAY, window: WINDOW, subscriptionMinor: 20_000 }), 'FLOAT_MONEY');
});

test('PLANTED: bad counts, bad days, mixed snapshots and duplicate rows are refused', () => {
  refuses(() => ledgerOf(row({ input: 1.5 })), 'BAD_FIELD');
  refuses(() => ledgerOf(row({ output: -1 })), 'BAD_FIELD');
  refuses(() => ledgerOf(row({ reasoning: 300_000 })), 'BAD_FIELD');
  refuses(() => ledgerOf(row({ day: '2026-02-30' })), 'BAD_DAY');
  refuses(() => appendDailyUsage(EMPTY_LEDGER, { day: '2026-12-05', machine: 'node-a', rows: [row({ machine: 'node-b' })] }), 'BAD_FIELD');
  refuses(() => appendDailyUsage(EMPTY_LEDGER, { day: '2026-12-05', machine: 'node-a', rows: [row(), row()] }), 'DUPLICATE_ROW');
});

test('JSONL round-trips byte-identically; a damaged or tampered line stops the read', () => {
  const ledger = ledgerOf(row(), row({ day: '2026-12-06' }), row({ machine: 'node-b' }));
  const body = renderLedgerJsonl(ledger);
  assert.equal(renderLedgerJsonl(parseLedgerJsonl(body)), body);
  assert.equal(renderLedgerJsonl(EMPTY_LEDGER), '');
  refuses(() => parseLedgerJsonl(`${body}{not json\n`), 'BAD_JSONL');
  refuses(() => parseLedgerJsonl(body.replace('"tokens":10700000', '"tokens":99')), 'BAD_JSONL');
});

test('shadow pricing is exact integer arithmetic at list rates, rounded half-up once per row', () => {
  const [priced] = ledgerOf(row()).rows;
  assert.ok(priced !== undefined);
  // 1M*400k + 9M*20k + 0.5M*800k + 0.2M*2M = 4e11 + 1.8e11 + 4e11 + 4e11 = 1.38e12 / 1e9 = 1380 cents.
  assert.equal(shadowCostMinor(priced, CARD), 1_380);
  const [tiny] = ledgerOf(row({ model: 'model-small-5', input: 49_999, cachedInput: 0, cacheWrite: 0, output: 0, reasoning: 0 })).rows;
  assert.ok(tiny !== undefined);
  assert.equal(shadowCostMinor(tiny, CARD), 0, '0.49999 cents rounds down');
});

test('PLANTED: retired, unknown and look-alike model ids are refused, never priced by substring', () => {
  const opts = { card: CARD, today: TODAY, window: WINDOW, subscriptionMinor: 20_000 };
  refuses(() => computeUtilisation(ledgerOf(row({ model: 'model-small-4' })), 1e9, opts), 'RETIRED_MODEL');
  refuses(() => computeUtilisation(ledgerOf(row({ model: 'model-large-5-preview' })), 1e9, opts), 'UNPRICED_MODEL');
  refuses(() => computeUtilisation(ledgerOf(row({ model: 'constructor' })), 1e9, opts), 'UNPRICED_MODEL');
});

test('PLANTED: a stale or future-dated price card is refused', () => {
  const ledger = ledgerOf(row());
  const base = { today: TODAY, window: WINDOW, subscriptionMinor: 20_000 };
  refuses(() => computeUtilisation(ledger, 1e9, { ...base, card: { ...CARD, asOf: '2026-08-01' } }), 'STALE_PRICE_CARD');
  refuses(() => computeUtilisation(ledger, 1e9, { ...base, card: { ...CARD, asOf: '2026-12-11' } }), 'BAD_PRICE_CARD');
  assert.equal(computeUtilisation(ledger, 1e9, { ...base, card: { ...CARD, asOf: '2026-08-01' }, maxCardAgeDays: 200 }).verdict, 'WASTE');
});

test('utilisation catches the 0.4% seat as WASTE, a used seat as HEALTHY and an overrun as OVER_CAP', () => {
  const ledger = ledgerOf(row({ cachedInput: 0, cacheWrite: 0, input: 3_000_000, output: 1_000_000, reasoning: 0 }));
  const base = { card: CARD, today: TODAY, window: WINDOW, subscriptionMinor: 20_000 };
  const waste = computeUtilisation(ledger, 1_000_000_000, base);
  assert.equal(waste.usedTokens, 4_000_000);
  assert.equal(waste.utilisationBps, 40, '0.4% is 40 basis points');
  assert.equal(waste.verdict, 'WASTE');
  // 3M*400k + 1M*2M = 1.2e12 + 2e12 = 3.2e12 / 1e9 = 3200 cents shadow vs 1000 the source claimed.
  assert.equal(waste.shadowCostMinor, 3_200);
  assert.equal(waste.priceDriftMinor, 2_200);
  assert.equal(waste.leverageBps, 1_600, 'the seat returned 16% of its fee at list price');
  assert.equal(computeUtilisation(ledger, 10_000_000, base).verdict, 'HEALTHY');
  assert.equal(computeUtilisation(ledger, 3_999_999, base).verdict, 'OVER_CAP');
  assert.equal(computeUtilisation(ledger, 10_000_000, { ...base, subscriptionMinor: 0 }).leverageBps, null);
  refuses(() => computeUtilisation(ledger, 0, base), 'BAD_CAP');
  refuses(() => computeUtilisation(ledger, 1e9, { ...base, window: { from: '2026-12-10', to: '2026-12-01' } }), 'BAD_DAY');
});

test('utilisation only counts the window', () => {
  const ledger = ledgerOf(row({ day: '2026-11-30' }), row());
  assert.equal(computeUtilisation(ledger, 1e9, { card: CARD, today: TODAY, window: WINDOW, subscriptionMinor: 1 }).usedTokens, 10_700_000);
});

const receipt = (id: string, over: Partial<ChangeReceipt> = {}): ChangeReceipt => ({
  id,
  mergedDay: '2026-12-04',
  merged: true,
  reverted14d: false,
  reachedDev: true,
  ...over,
});

const observed = { card: CARD, today: '2026-12-18', window: WINDOW };

test('GQ-023 bridge: only mature, merged, unreverted, DEV-reached receipts count', () => {
  const ledger = ledgerOf(row(), row({ day: '2026-12-06' }));
  const report = costPerAcceptedChange(
    ledger,
    [
      receipt('c1'),
      receipt('c2'),
      receipt('c3'),
      receipt('p1', { mergedDay: '2026-12-05' }),
      receipt('r1', { reverted14d: true }),
      receipt('d1', { reachedDev: false }),
      receipt('m1', { merged: false }),
      receipt('o1', { mergedDay: '2026-11-20' }),
    ],
    observed,
  );
  assert.equal(report.acceptedChanges, 3);
  assert.equal(report.pendingChanges, 1);
  assert.deepEqual(report.rejected, { notMerged: 1, reverted: 1, notOnDev: 1, outsideWindow: 1 });
  assert.equal(report.shadowCostMinor, 2_760);
  assert.equal(report.costPerAcceptedChangeMinor, 920);
  assert.equal(report.tokensPerAcceptedChange, 7_133_333);
  assert.equal(report.verdict, 'MEASURED');
  assert.equal(report.exit, 0);
});

test('PLANTED: day 13 is pending even with DEV evidence, day 14 is mature across a month boundary', () => {
  const change = receipt('c1', { mergedDay: '2026-11-30' });
  const options = { card: CARD, today: '2026-12-13', window: { from: change.mergedDay, to: '2026-12-06' } };
  const result = costPerAcceptedChange(ledgerOf(row()), [change], options);
  assert.equal(result.pendingChanges, 1);
  assert.equal(result.acceptedChanges, 0);
  assert.equal(result.exit, 2);
  assert.equal(result.costPerAcceptedChangeMinor, null);
  assert.equal(result.tokensPerAcceptedChange, null);
  assert.equal(isAccepted(change, options.today), false);
  assert.equal(isAccepted(change, '2026-12-14'), true);
  assert.equal(isAccepted({ ...change, reverted14d: true }, '2026-12-14'), false);
  assert.equal(isAccepted({ ...change, reachedDev: false }, '2026-12-14'), false);
  assert.equal(isAccepted({ ...change, merged: false }, '2026-12-14'), false);
});

test('PLANTED: zero accepted changes fails closed (UNMEASURABLE, exit 2), never a cost of zero or infinity', () => {
  const ledger = ledgerOf(row());
  const report = costPerAcceptedChange(ledger, [receipt('r1', { reverted14d: true }), receipt('d1', { reachedDev: false })], observed);
  assert.equal(report.acceptedChanges, 0);
  assert.equal(report.costPerAcceptedChangeMinor, null);
  assert.equal(report.verdict, 'UNMEASURABLE');
  assert.equal(report.exit, 2);
  assert.equal(costPerAcceptedChange(ledger, [], { card: CARD, today: TODAY, window: WINDOW }).exit, 2);
});

test('PLANTED: missing telemetry is not free: accepted changes with zero tokens are UNMEASURABLE', () => {
  const report = costPerAcceptedChange(EMPTY_LEDGER, [receipt('c1')], observed);
  assert.equal(report.acceptedChanges, 1);
  assert.equal(report.exit, 2);
  assert.match(report.reasons.join(' '), /telemetry is missing/);
});

test('PLANTED: double-counted receipts and receipts with a missing flag are refused', () => {
  const opts = { card: CARD, today: TODAY, window: WINDOW };
  refuses(() => costPerAcceptedChange(ledgerOf(row()), [receipt('c1'), receipt('c1')], opts), 'DUPLICATE_RECEIPT');
  refuses(() => costPerAcceptedChange(ledgerOf(row()), [receipt(' ')], opts), 'BAD_RECEIPT');
  refuses(() => parseChangeReceipts('[{"id":"c1","mergedDay":"2026-12-04","merged":true,"reverted14d":false}]'), 'BAD_RECEIPT');
  refuses(() => parseChangeReceipts('{"id":"c1"}'), 'BAD_RECEIPT');
  refuses(() => parseChangeReceipts(JSON.stringify([receipt('c1'), receipt('c1')])), 'DUPLICATE_RECEIPT');
  refuses(() => parseChangeReceipts(JSON.stringify([receipt(' c1')])), 'BAD_RECEIPT');
  refuses(() => parseChangeReceipts(JSON.stringify([receipt('c1', { mergedDay: '2026-02-30' })])), 'BAD_DAY');
  const parsed = parseChangeReceipts(JSON.stringify([receipt('c1')]));
  assert.deepEqual(parsed, [receipt('c1')]);
});
