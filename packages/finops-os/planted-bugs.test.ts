// Every check here passes a clean fixture and refuses each planted bug by its own rule name.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { main } from './bin/siso-finops.ts';
import { checkInvoiceSequence, checkLedger, checkMoney, convertMinor, evaluateBudget, minorDigits, reconcileDay } from './index.ts';
import type { BudgetPolicy, BudgetReport, Finding, FxQuote, LedgerEntry, ReconcileInput, SpendReading } from './index.ts';

const rules = (found: readonly Finding[]): string[] => [...new Set(found.map((f) => f.rule))].toSorted();
const HOUR = 3_600_000;
/** An amount no whole unit can hold, for the planted float bugs. */
const PART_UNIT = 1_999 / 100;

// --- budget --------------------------------------------------------------------------------------------------------
const POLICY: BudgetPolicy = {
  capMinor: 100_000,
  currency: 'EUR',
  periodStartMs: 0,
  periodEndMs: 100 * HOUR,
  warnBps: 7_000,
  throttleBps: 9_000,
  egressWarnBps: 3_000,
  egressThrottleBps: 5_000,
  egressFloorMinor: 1_000,
  burnWindowMs: 10 * HOUR,
  reactionMs: HOUR,
  maxMeterAgeMs: 2 * HOUR,
};
const spend = (hour: number, amountMinor: number, kind: SpendReading['kind'] = 'compute'): SpendReading => ({
  atMs: hour * HOUR,
  amountMinor,
  currency: 'EUR',
  kind,
});
const judge = (
  readings: readonly SpendReading[],
  hour: number,
  options: Parameters<typeof evaluateBudget>[3] = {},
  change: Partial<BudgetPolicy> = {},
): BudgetReport => evaluateBudget({ ...POLICY, ...change }, readings, hour * HOUR, options);
const why = (r: BudgetReport): readonly [string, readonly string[]] => [r.level, r.reasons.map((x) => x.code)];

test('budget: a steady spend inside the cap is OK, and its numbers are exact', () => {
  const r = judge([spend(10, 5_000), spend(20, 4_000), spend(20, 1_000, 'egress')], 20);
  assert.deepEqual(r, {
    level: 'OK',
    reasons: [],
    spentMinor: 10_000,
    burnMinorPerHour: 500,
    egress_pct: 10,
    projectedMinor: 50_000,
    exhaustedAtMs: null,
  });
});

test('budget: each way to blow the budget trips its own level', () => {
  const quiet = spend(50, 0);
  for (const [r, level, code] of [
    [judge([spend(1, 70_000), quiet], 50), 'WARN', 'budget/spend'],
    [judge([spend(1, 69_999), quiet], 50), 'OK', undefined],
    [judge([spend(1, 90_000), quiet], 50), 'THROTTLE', 'budget/spend'],
    [judge([spend(1, 100_000), quiet], 50), 'HARD_STOP', 'budget/cap-reached'],
    [judge([spend(1, 99_999), quiet], 50), 'THROTTLE', 'budget/spend'],
    [judge([spend(1, 60_000), quiet], 50, { reservedMinor: 40_000 }), 'HARD_STOP', 'budget/cap-reached'],
    [judge([spend(50, 14_000)], 50), 'OK', undefined],
    [judge([spend(50, 18_000)], 50), 'WARN', 'budget/burn-rate'],
    [judge([spend(20, 30_000)], 20), 'THROTTLE', 'budget/burn-rate'],
    [judge([spend(1, 1_000), spend(50, 500, 'egress')], 50), 'WARN', 'budget/egress-share'],
    [judge([spend(1, 1_000), spend(50, 1_000, 'egress')], 50), 'THROTTLE', 'budget/egress-share'],
    [judge([spend(50, 999, 'egress')], 50), 'OK', undefined],
    [judge([spend(1, 1_000)], 50), 'THROTTLE', 'budget/stale-meter'],
    [judge([], 50), 'THROTTLE', 'budget/stale-meter'],
    [judge([quiet], 50, { previous: 'HARD_STOP' }), 'HARD_STOP', 'budget/latched'],
  ] as const)
    assert.deepEqual([r.level, r.reasons[0]?.code], [level, code]);
});

test('budget: a runaway job is stopped while there is still money left', () => {
  // 30,000 an hour from hour 50: a check that only compares spend with the cap says fine at hour 53 and is over at 54.
  const readings: SpendReading[] = [],
    spentAt: [number, string][] = [];
  for (let hour = 50; hour < 60; hour++) {
    readings.push(spend(hour, 30_000));
    const r = judge(readings, hour, {}, { burnWindowMs: HOUR });
    spentAt.push([r.spentMinor, r.level]);
    if (r.level === 'HARD_STOP') break;
  }
  assert.deepEqual(spentAt, [
    [30_000, 'THROTTLE'],
    [60_000, 'THROTTLE'],
    [90_000, 'HARD_STOP'],
  ]);
});

test('budget: readings or limits it cannot trust stop it, and never read as zero spend', () => {
  for (const [r, code] of [
    [judge([spend(1, 12.5)], 2), 'budget/bad-reading'],
    [judge([spend(1, Number.NaN)], 2), 'budget/bad-reading'],
    [judge([spend(1, -5)], 2), 'budget/bad-reading'],
    [judge([spend(3, 5)], 2), 'budget/bad-reading'],
    [judge([{ ...spend(1, 5), currency: 'USD' }], 2), 'budget/mixed-currency'],
    [judge([{ ...spend(1, 5), currency: '' }], 2), 'budget/bad-reading'],
    [judge([], 100), 'budget/wrong-period'],
    [judge([], 2, { reservedMinor: 0.5 }), 'budget/bad-reading'],
    [judge([], 2, {}, { capMinor: 0 }), 'budget/bad-policy'],
    [judge([], 2, {}, { warnBps: 9_500 }), 'budget/bad-policy'],
    [judge([], 2, {}, { capMinor: Number.NaN }), 'budget/bad-policy'],
    [judge([], 2, {}, { burnWindowMs: 0 }), 'budget/bad-policy'],
    [judge([], 2, {}, { currency: 'EURO' }), 'budget/bad-policy'],
  ] as const)
    assert.deepEqual(why(r), ['HARD_STOP', [code]]);
});

// --- ledger and exchange -------------------------------------------------------------------------------------------
const QUOTE: FxQuote = { id: 'q1', base: 'EUR', quote: 'USD', rate: '1.0842', asOfMs: 1_000_000, source: 'ecb' };
const eur = (amountMinor: number): { amountMinor: number; currency: string } => ({ amountMinor, currency: 'EUR' }),
  usd = (amountMinor: number): { amountMinor: number; currency: string } => ({ amountMinor, currency: 'USD' });
const ENTRY: LedgerEntry = {
  id: 'e1',
  atMs: 1_060_000,
  conversion: { quoteId: 'q1', from: eur(10_000), to: usd(10_842) },
  lines: [
    { account: 'cash-eur', ...eur(-10_000) },
    { account: 'exchange', ...eur(10_000) },
    { account: 'exchange', ...usd(-10_842) },
    { account: 'cash-usd', ...usd(10_842) },
  ],
};
const ledger = (entry: Partial<LedgerEntry>, quote: Partial<FxQuote> = {}, maxAgeSeconds = 60): string[] =>
  rules(checkLedger([{ ...ENTRY, ...entry }], [{ ...QUOTE, ...quote }], { maxAgeSeconds }));

test('ledger: the clean entry passes, and every planted fault is refused by name', () => {
  assert.deepEqual(ledger({}), []);
  const [a, b, c, d] = ENTRY.lines;
  assert.ok(a && b && c && d);
  // A rate that a careless reader took in as a number.
  const asNumber: Partial<FxQuote> = Object.assign({}, QUOTE, { rate: 1.0842 });
  for (const [got, want] of [
    [ledger({ lines: [{ ...a, amountMinor: -PART_UNIT }, { ...b, amountMinor: PART_UNIT }, c, d] }), 'money/not-whole-minor-units'],
    [ledger({ lines: [{ ...a, currency: '' }, b, c, d] }), 'money/no-currency'],
    [ledger({ lines: [a, b, c, { ...d, currency: 'usd' }] }), 'money/unknown-currency'],
    [ledger({ lines: [a, b, c, { ...d, amountMinor: 10_842 }, { ...d, amountMinor: 1 }] }), 'ledger/unbalanced'],
    [ledger({ atMs: 1_061_000 }), 'fx/stale-rate'],
    [ledger({ atMs: 999_999 }), 'fx/future-rate'],
    [ledger({}, { id: 'other' }), 'fx/no-quote'],
    [ledger({}, { quote: 'GBP' }), 'fx/wrong-pair'],
    [ledger({}, asNumber), 'fx/float-rate'],
    [ledger({}, { rate: '0.00' }), 'fx/bad-rate'],
    [ledger({}, { rate: '1e3' }), 'fx/bad-rate'],
    [ledger({}, { asOfMs: Number.NaN }), 'fx/no-time'],
    [ledger({}, { source: '' }), 'fx/no-source'],
    [ledger({}, {}, 0), 'fx/bad-policy'],
    [ledger({}, { rate: '1.0843' }), 'fx/wrong-amount'],
  ] as const)
    assert.deepEqual(got, [want]);
  const { conversion: _, ...plain } = ENTRY;
  assert.deepEqual(rules(checkLedger([plain], [QUOTE], { maxAgeSeconds: 60 })), ['fx/no-conversion']);
  assert.deepEqual(rules(checkLedger([ENTRY, ENTRY], [QUOTE], { maxAgeSeconds: 60 })), ['ledger/entry-id-reused']);
  assert.deepEqual(ledger({ conversion: { quoteId: 'q1', from: eur(20_000), to: usd(21_684) } }), ['fx/not-posted']);
});

test("money: conversion is exact, knows each currency's smallest unit, and rounds half to even", () => {
  assert.deepEqual(['EUR', 'VND', 'JPY', 'KWD', 'XXZ', 'eur'].map(minorDigits), [2, 0, 0, 3, null, null]);
  const vnd: FxQuote = { ...QUOTE, base: 'USD', quote: 'VND', rate: '25345.5' };
  assert.equal(convertMinor(usd(100), 'VND', vnd), 25_346n);
  assert.equal(convertMinor(usd(300), 'VND', vnd), 76_036n);
  assert.equal(convertMinor({ amountMinor: 25_346, currency: 'VND' }, 'USD', vnd), 100n);
  const half: FxQuote = { ...QUOTE, rate: '0.5' };
  assert.deepEqual(
    [1, 3, 5, -1, -3].map((n) => convertMinor(eur(n), 'USD', half)),
    [0n, 2n, 2n, 0n, -2n],
  );
  assert.equal(convertMinor(eur(90_000_000_000_001), 'USD', { ...QUOTE, rate: '1.000000000001' }), 90_000_000_000_091n);
  assert.deepEqual(rules(checkMoney({ amountMinor: PART_UNIT, currency: 'EUR' }, 'x')), ['money/not-whole-minor-units']);
  assert.deepEqual(rules(checkMoney({ amountMinor: 5 }, 'x')), ['money/no-currency']);
});

// --- bank day ------------------------------------------------------------------------------------------------------
const DAY: ReconcileInput = {
  statement: {
    day: '2026-03-02',
    currency: 'EUR',
    openingMinor: 1_000,
    closingMinor: 3_400,
    lines: [
      { settlementId: 's1', ...eur(2_500) },
      { settlementId: 's2', ...eur(-100) },
    ],
  },
  booked: [
    { entryId: 'e1', settlementId: 's1', day: '2026-03-02', ...eur(2_500) },
    { entryId: 'e2', settlementId: 's2', day: '2026-03-01', ...eur(-100) },
  ],
  previousClosingMinor: 1_000,
  maxDaysInTransit: 2,
};
const [B1, B2] = DAY.booked,
  [L1, L2] = DAY.statement.lines;
const day = (change: Partial<ReconcileInput>, statement: Partial<ReconcileInput['statement']> = {}): string[] =>
  rules(reconcileDay({ ...DAY, ...change, statement: { ...DAY.statement, ...statement } }).findings);

test('bank: the clean day passes, and every planted fault is refused by name', () => {
  assert.deepEqual(reconcileDay(DAY), { ok: true, matched: 2, inTransit: [], driftMinor: '0', findings: [] });
  assert.ok(B1 && B2 && L1 && L2);
  for (const [got, want] of [
    [day({ booked: [{ ...B1, amountMinor: 2_499 }, B2] }), ['ledger/amount-drift']],
    [day({}, { closingMinor: 3_401 }), ['bank/statement-does-not-add-up']],
    [day({ previousClosingMinor: 999 }), ['bank/opening-mismatch']],
    [day({}, { lines: [L1, L1, L2], closingMinor: 5_900 }), ['bank/duplicate-settlement']],
    [day({ booked: [B1, { ...B1, entryId: 'e3' }, B2] }), ['ledger/duplicate-settlement']],
    [day({ booked: [B1, { ...B2, entryId: 'e1' }] }), ['ledger/duplicate-entry']],
    [day({ booked: [B1] }), ['bank/not-in-ledger']],
    [day({ booked: [B1, B2, { entryId: 'e3', settlementId: 's3', day: '2026-02-28', ...eur(5) }] }), ['ledger/not-in-bank']],
    [day({ booked: [B1, B2, { entryId: 'e3', settlementId: 's3', day: '2026-03-03', ...eur(5) }] }), ['ledger/future-payment']],
    [day({ booked: [{ ...B1, currency: 'USD' }, B2] }), ['ledger/wrong-currency']],
    [day({}, { lines: [L1, { ...L2, currency: 'USD' }] }), ['bank/wrong-currency', 'ledger/wrong-currency']],
    [day({}, { lines: [L1, { ...L2, amountMinor: -PART_UNIT }] }), ['money/not-whole-minor-units']],
    [day({}, { day: '2026-02-30' }), ['bank/bad-day']],
    [day({ maxDaysInTransit: -1 }), ['bank/bad-policy']],
    [day({ booked: [B1, { ...B2, settlementId: '' }] }), ['bank/no-settlement-id']],
  ] as const)
    assert.deepEqual(got, want);
});

test('bank: one unit of drift is named to the unit, and two that cancel out are both named', () => {
  assert.ok(B1 && B2);
  const one = reconcileDay({ ...DAY, booked: [{ ...B1, amountMinor: 2_499 }, B2] });
  assert.deepEqual(
    [one.ok, one.driftMinor, one.matched, one.findings[0]?.message],
    [false, '1', 1, 'the bank moved 1 more than the ledger says'],
  );
  const two = reconcileDay({
    ...DAY,
    booked: [
      { ...B1, amountMinor: 2_499 },
      { ...B2, amountMinor: -99 },
    ],
  });
  assert.deepEqual([two.ok, two.driftMinor, two.findings.length], [false, '0', 2]);
  const waiting = reconcileDay({ ...DAY, booked: [B1, B2, { entryId: 'e3', settlementId: 's3', day: '2026-03-01', ...eur(5) }] });
  assert.deepEqual([waiting.ok, waiting.inTransit], [true, ['s3']]);
});

test('invoices: a series without gaps passes; a gap, a repeat and a missing first number are refused', () => {
  const list = (...numbers: number[]): { series: string; number: number }[] => numbers.map((number) => ({ series: 'A', number }));
  assert.deepEqual(checkInvoiceSequence([...list(3, 1, 2), { series: 'B', number: 8 }], { B: 7 }), []);
  assert.deepEqual(
    checkInvoiceSequence(list(1, 2, 4)).map((f) => [f.rule, f.message]),
    [['invoice/gap', 'number 3 is missing']],
  );
  assert.deepEqual(
    checkInvoiceSequence(list(1, 5)).map((f) => f.message),
    ['numbers 2 to 4 are missing'],
  );
  assert.deepEqual(rules(checkInvoiceSequence(list(2, 3))), ['invoice/gap']);
  assert.deepEqual(rules(checkInvoiceSequence(list(1, 2, 2))), ['invoice/number-reused']);
  assert.deepEqual(rules(checkInvoiceSequence(list(7), { A: 7 }))[0], 'invoice/number-reused');
  assert.deepEqual(rules(checkInvoiceSequence(list(1, 1.5))), ['invoice/bad-number']);
});

// --- command line --------------------------------------------------------------------------------------------------
test('the command exits 0 when clean, 1 on a finding and 2 on bad usage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-finops-'));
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
    const at20 = ['--now', new Date(20 * HOUR).toISOString()];
    assert.equal(run('budget', '--config', save('b.json', { policy: POLICY, readings: [spend(20, 1_000)] }), ...at20)[0], 0);
    assert.match(
      run('budget', '--config', save('b2.json', { policy: POLICY, readings: [spend(20, 100_000, 'egress')] }), ...at20, '--json')[1],
      /"level": "HARD_STOP"[\s\S]*"egress_pct": 100[\s\S]*"ok": false/,
    );
    const book = { maxAgeSeconds: 60, quotes: [QUOTE], entries: [ENTRY] };
    assert.deepEqual(run('ledger', '--config', save('l.json', book)), [0, 'ledger: clean, 1 entries\n']);
    assert.match(run('ledger', '--config', save('l2.json', { ...book, quotes: [{ ...QUOTE, rate: 1.0842 }] }))[1], /fx\/float-rate/);
    assert.match(
      run(
        'ledger',
        '--config',
        save('l3.json', { ...book, entries: [{ id: 'e', atMs: 1, lines: [{ account: 'a', amountMinor: PART_UNIT }] }] }),
      )[1],
      /money\/no-currency[\s\S]*money\/not-whole-minor-units/,
    );
    assert.deepEqual(
      run('reconcile', '--config', save('r.json', { ...DAY, invoices: [{ series: 'A', number: 8 }], invoicesAfter: { A: 7 } })),
      [0, 'reconcile: clean, 2 matched, 0 on the way\n'],
    );
    const [code, text] = run(
      'reconcile',
      '--config',
      save('r2.json', { ...DAY, invoices: [{ series: 'A', number: 9 }], invoicesAfter: { A: 7 } }),
    );
    assert.equal(code, 1);
    assert.match(text, /invoice\/gap/);
    assert.match(run('reconcile', '--config', save('r3.json', { ...DAY, bookd: [] }))[1], /bookd: unknown key/);
    for (const argv of [
      [],
      ['budget'],
      ['other', '--config', join(dir, 'r.json')],
      ['budget', '--config', join(dir, 'none.json')],
      ['budget', '--config', join(dir, 'b.json'), '--now', 'soon'],
    ])
      assert.equal(run(...argv)[0], 2, argv.join(' '));
  } finally {
    rmSync(dir, { recursive: true });
  }
});
