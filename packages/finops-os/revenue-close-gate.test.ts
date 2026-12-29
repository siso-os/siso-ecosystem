// Clean and planted-fault tests for period-close and revenue-recognition gate (siso.revenue-close/1).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isRecord, parseStrictJson } from '../contract/contract.api.ts';
import { main } from './bin/siso-finops.ts';
import { REVENUE_CLOSE_SCHEMA, evaluateRevenueClose } from './index.ts';
import type { Finding, RevenueCloseInput } from './index.ts';

const rules = (found: readonly Finding[]): string[] => [...new Set(found.map((f) => f.rule))].toSorted();
const FRACTIONAL_MINOR = 1_234 / 100;

const CLEAN_CLOSE: RevenueCloseInput = {
  period: { id: '2026-03', startDay: '2026-03-01', endDay: '2026-03-31', status: 'closing' },
  policy: { maxUnreconciledAgeDays: 5 },
  trialBalance: [
    { account: '1000-cash-usd', currency: 'USD', debitMinor: 500_000, creditMinor: 0 },
    { account: '2100-deferred-rev-usd', currency: 'USD', debitMinor: 0, creditMinor: 300_000 },
    { account: '4000-revenue-usd', currency: 'USD', debitMinor: 0, creditMinor: 200_000 },
    { account: '1001-cash-eur', currency: 'EUR', debitMinor: 120_000, creditMinor: 0 },
    { account: '4001-revenue-eur', currency: 'EUR', debitMinor: 0, creditMinor: 120_000 },
  ],
  bankReconciliations: [
    {
      accountId: 'bank-usd-main',
      currency: 'USD',
      asOfDay: '2026-03-31',
      bankStatementBalanceMinor: 485_000,
      cashLedgerBalanceMinor: 500_000,
      reconcilingItems: [
        {
          id: 'dep-01',
          kind: 'deposit_in_transit',
          amountMinor: 20_000,
          currency: 'USD',
          originDay: '2026-03-29',
        },
        {
          id: 'chk-01',
          kind: 'outstanding_check',
          amountMinor: -5_000,
          currency: 'USD',
          originDay: '2026-03-28',
        },
      ],
    },
  ],
  lockedPeriods: [
    { id: '2026-02', startDay: '2026-02-01', endDay: '2026-02-28', lockedAtDay: '2026-03-05' },
  ],
  journalPostings: [
    {
      id: 'JE-2026-03-001',
      postingDay: '2026-03-15',
      recordedDay: '2026-03-15',
      periodId: '2026-03',
      currency: 'USD',
      debitMinor: 100_000,
      creditMinor: 100_000,
    },
    {
      id: 'JE-ADJ-001',
      postingDay: '2026-02-26',
      recordedDay: '2026-03-10',
      periodId: '2026-03',
      currency: 'USD',
      debitMinor: 2_500,
      creditMinor: 2_500,
      isAdjustment: true,
      adjustsPeriodId: '2026-02',
    },
  ],
  revenueSchedules: [
    {
      contractId: 'SUB-ANNUAL-001',
      currency: 'USD',
      contractTotalMinor: 100_000,
      startDay: '2026-01-01',
      endDay: '2026-03-31',
      servicePeriodCount: 3,
      recognitionMethod: 'ratable',
      periods: [
        { periodId: '2026-01', recognizedMinor: 33_334, deferredEndingMinor: 66_666 },
        { periodId: '2026-02', recognizedMinor: 33_333, deferredEndingMinor: 33_333 },
        { periodId: '2026-03', recognizedMinor: 33_333, deferredEndingMinor: 0 },
      ],
    },
  ],
};

test('revenue-close: clean multi-currency period close passes with exact summaries', () => {
  const report = evaluateRevenueClose(CLEAN_CLOSE);
  assert.equal(report.schema, REVENUE_CLOSE_SCHEMA);
  assert.equal(report.ok, true);
  assert.equal(report.periodId, '2026-03');
  assert.deepEqual(report.trialBalanceByCurrency['USD'], {
    debitsMinor: '500000',
    creditsMinor: '500000',
    deltaMinor: '0',
  });
  assert.deepEqual(report.trialBalanceByCurrency['EUR'], {
    debitsMinor: '120000',
    creditsMinor: '120000',
    deltaMinor: '0',
  });
  assert.deepEqual(report.bankReconSummary, [
    { accountId: 'bank-usd-main', currency: 'USD', varianceMinor: '0', staleItems: 0 },
  ]);
  assert.equal(report.checkedPostings, 2);
  assert.equal(report.checkedSchedules, 1);
  assert.deepEqual(report.findings, []);
});

test('revenue-close: catches unbalanced trial balance and negative or float sides', () => {
  const unbalanced = evaluateRevenueClose({
    ...CLEAN_CLOSE,
    trialBalance: [
      { account: '1000-cash-usd', currency: 'USD', debitMinor: 500_001, creditMinor: 0 },
      { account: '4000-revenue-usd', currency: 'USD', debitMinor: 0, creditMinor: 500_000 },
    ],
  });
  assert.equal(unbalanced.ok, false);
  assert.equal(unbalanced.trialBalanceByCurrency['USD']?.deltaMinor, '1');
  assert.deepEqual(rules(unbalanced.findings), ['close/unbalanced-trial-balance']);

  const badAmounts = evaluateRevenueClose({
    ...CLEAN_CLOSE,
    trialBalance: [
      { account: '1000-cash-usd', currency: 'USD', debitMinor: -100, creditMinor: 0 },
      { account: '4000-revenue-usd', currency: 'USD', debitMinor: 0, creditMinor: FRACTIONAL_MINOR },
    ],
  });
  assert.equal(badAmounts.ok, false);
  assert.deepEqual(rules(badAmounts.findings), ['close/negative-trial-balance-side', 'money/not-whole-minor-units']);
});

test('revenue-close: catches cross-currency balance mixing where global debits equal global credits', () => {
  const mixed = evaluateRevenueClose({
    ...CLEAN_CLOSE,
    trialBalance: [
      { account: '1000-cash-usd', currency: 'USD', debitMinor: 100_000, creditMinor: 0 },
      { account: '4001-revenue-eur', currency: 'EUR', debitMinor: 0, creditMinor: 100_000 },
    ],
  });
  assert.equal(mixed.ok, false);
  assert.deepEqual(rules(mixed.findings), ['close/cross-currency-balance-mixing', 'close/unbalanced-trial-balance']);
  assert.equal(mixed.trialBalanceByCurrency['USD']?.deltaMinor, '100000');
  assert.equal(mixed.trialBalanceByCurrency['EUR']?.deltaMinor, '-100000');
});

test('revenue-close: catches 1-unit bank-to-cash variance and reconciling item currency mismatch', () => {
  const drift = evaluateRevenueClose({
    ...CLEAN_CLOSE,
    bankReconciliations: [
      {
        accountId: 'bank-usd-main',
        currency: 'USD',
        asOfDay: '2026-03-31',
        bankStatementBalanceMinor: 485_001,
        cashLedgerBalanceMinor: 500_000,
        reconcilingItems: [
          { id: 'dep-01', kind: 'deposit_in_transit', amountMinor: 15_000, currency: 'USD', originDay: '2026-03-30' },
        ],
      },
    ],
  });
  assert.equal(drift.ok, false);
  assert.equal(drift.bankReconSummary[0]?.varianceMinor, '1');
  assert.deepEqual(rules(drift.findings), ['close/bank-recon-variance']);

  const wrongCur = evaluateRevenueClose({
    ...CLEAN_CLOSE,
    bankReconciliations: [
      {
        accountId: 'bank-usd-main',
        currency: 'USD',
        asOfDay: '2026-03-31',
        bankStatementBalanceMinor: 490_000,
        cashLedgerBalanceMinor: 500_000,
        reconcilingItems: [
          { id: 'dep-eur', kind: 'deposit_in_transit', amountMinor: 10_000, currency: 'EUR', originDay: '2026-03-30' },
        ],
      },
    ],
  });
  assert.equal(wrongCur.ok, false);
  assert.deepEqual(rules(wrongCur.findings), ['close/bank-recon-currency-mismatch']);
});

test('revenue-close: catches unreconciled items exceeding age SLA, future items, and duplicate item ids', () => {
  const stale = evaluateRevenueClose({
    ...CLEAN_CLOSE,
    bankReconciliations: [
      {
        accountId: 'bank-usd-main',
        currency: 'USD',
        asOfDay: '2026-03-31',
        bankStatementBalanceMinor: 490_000,
        cashLedgerBalanceMinor: 500_000,
        reconcilingItems: [
          { id: 'old-dep', kind: 'deposit_in_transit', amountMinor: 10_000, currency: 'USD', originDay: '2026-03-20' },
        ],
      },
    ],
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.bankReconSummary[0]?.staleItems, 1);
  assert.deepEqual(rules(stale.findings), ['close/bank-recon-stale-item']);

  const futureAndDup = evaluateRevenueClose({
    ...CLEAN_CLOSE,
    bankReconciliations: [
      {
        accountId: 'bank-usd-main',
        currency: 'USD',
        asOfDay: '2026-03-31',
        bankStatementBalanceMinor: 480_000,
        cashLedgerBalanceMinor: 500_000,
        reconcilingItems: [
          { id: 'dup-1', kind: 'deposit_in_transit', amountMinor: 10_000, currency: 'USD', originDay: '2026-04-02' },
          { id: 'dup-1', kind: 'deposit_in_transit', amountMinor: 10_000, currency: 'USD', originDay: '2026-03-30' },
        ],
      },
    ],
  });
  assert.equal(futureAndDup.ok, false);
  assert.deepEqual(rules(futureAndDup.findings), ['close/bank-recon-duplicate-item', 'close/bank-recon-future-item']);
});

test('revenue-close: rejects direct postings into locked periods and unmarked backdated entries', () => {
  const directLocked = evaluateRevenueClose({
    ...CLEAN_CLOSE,
    journalPostings: [
      {
        id: 'JE-MUTATE-FEB',
        postingDay: '2026-02-20',
        recordedDay: '2026-03-18',
        periodId: '2026-02',
        currency: 'USD',
        debitMinor: 5_000,
        creditMinor: 5_000,
      },
    ],
  });
  assert.equal(directLocked.ok, false);
  assert.deepEqual(rules(directLocked.findings), ['close/locked-period-mutation']);

  const sneakyBackdate = evaluateRevenueClose({
    ...CLEAN_CLOSE,
    journalPostings: [
      {
        id: 'JE-BACKDATE-FEB',
        postingDay: '2026-02-15',
        recordedDay: '2026-03-18',
        periodId: '2026-03',
        currency: 'USD',
        debitMinor: 5_000,
        creditMinor: 5_000,
      },
    ],
  });
  assert.equal(sneakyBackdate.ok, false);
  assert.deepEqual(rules(sneakyBackdate.findings), ['close/backdated-locked-period-posting']);
});

test('revenue-close: catches unbalanced journal postings, invalid adjustment targets, and out-of-period postings', () => {
  const badPostings = evaluateRevenueClose({
    ...CLEAN_CLOSE,
    journalPostings: [
      {
        id: 'JE-UNBAL',
        postingDay: '2026-03-12',
        recordedDay: '2026-03-12',
        periodId: '2026-03',
        currency: 'USD',
        debitMinor: 10_000,
        creditMinor: 9_999,
      },
      {
        id: 'JE-BAD-ADJ',
        postingDay: '2026-03-12',
        recordedDay: '2026-03-12',
        periodId: '2026-03',
        currency: 'USD',
        debitMinor: 1_000,
        creditMinor: 1_000,
        isAdjustment: true,
        adjustsPeriodId: '2025-12',
      },
      {
        id: 'JE-OUTSIDE',
        postingDay: '2026-04-02',
        recordedDay: '2026-03-31',
        periodId: '2026-03',
        currency: 'USD',
        debitMinor: 1_000,
        creditMinor: 1_000,
      },
    ],
  });
  assert.equal(badPostings.ok, false);
  assert.deepEqual(rules(badPostings.findings), [
    'close/invalid-adjustment-target',
    'close/posting-outside-period',
    'close/unbalanced-journal-posting',
  ]);
});

test('revenue-close: catches deferred-revenue sum conservation drift and waterfall mismatch', () => {
  // 100_000 / 3 truncated to 33_333 * 3 = 99_999 -> loses 1 minor unit.
  const pennyLoss = evaluateRevenueClose({
    ...CLEAN_CLOSE,
    revenueSchedules: [
      {
        contractId: 'SUB-LEAK',
        currency: 'USD',
        contractTotalMinor: 100_000,
        startDay: '2026-01-01',
        endDay: '2026-03-31',
        servicePeriodCount: 3,
        recognitionMethod: 'ratable',
        periods: [
          { periodId: '2026-01', recognizedMinor: 33_333 },
          { periodId: '2026-02', recognizedMinor: 33_333 },
          { periodId: '2026-03', recognizedMinor: 33_333 },
        ],
      },
    ],
  });
  assert.equal(pennyLoss.ok, false);
  assert.deepEqual(rules(pennyLoss.findings), ['close/revenue-schedule-sum-mismatch']);

  const waterfallDrift = evaluateRevenueClose({
    ...CLEAN_CLOSE,
    revenueSchedules: [
      {
        contractId: 'SUB-WATERFALL',
        currency: 'USD',
        contractTotalMinor: 100_000,
        startDay: '2026-01-01',
        endDay: '2026-03-31',
        servicePeriodCount: 3,
        recognitionMethod: 'ratable',
        periods: [
          { periodId: '2026-01', recognizedMinor: 33_334, deferredEndingMinor: 66_660 }, // off by 6
          { periodId: '2026-02', recognizedMinor: 33_333, deferredEndingMinor: 33_333 },
          { periodId: '2026-03', recognizedMinor: 33_333, deferredEndingMinor: 0 },
        ],
      },
    ],
  });
  assert.equal(waterfallDrift.ok, false);
  assert.deepEqual(rules(waterfallDrift.findings), ['close/deferred-balance-drift']);
});

test('revenue-close: blocks premature full-upfront and front-loaded recognition on multi-period subscriptions', () => {
  // 100% recognized in month 1 of a 12-month subscription.
  const fullUpfront = evaluateRevenueClose({
    ...CLEAN_CLOSE,
    revenueSchedules: [
      {
        contractId: 'SUB-UPFRONT',
        currency: 'USD',
        contractTotalMinor: 120_000,
        startDay: '2026-01-01',
        endDay: '2026-12-31',
        servicePeriodCount: 12,
        recognitionMethod: 'ratable',
        periods: [
          { periodId: '2026-01', recognizedMinor: 120_000, deferredEndingMinor: 0 },
        ],
      },
    ],
  });
  assert.equal(fullUpfront.ok, false);
  assert.deepEqual(rules(fullUpfront.findings), ['close/premature-upfront-recognition']);

  // point_in_time method claimed on a 12-period subscription.
  const pointInTime = evaluateRevenueClose({
    ...CLEAN_CLOSE,
    revenueSchedules: [
      {
        contractId: 'SUB-PIT',
        currency: 'USD',
        contractTotalMinor: 120_000,
        startDay: '2026-01-01',
        endDay: '2026-12-31',
        servicePeriodCount: 12,
        recognitionMethod: 'point_in_time',
        periods: [
          { periodId: '2026-01', recognizedMinor: 120_000 },
        ],
      },
    ],
  });
  assert.equal(pointInTime.ok, false);
  assert.deepEqual(rules(pointInTime.findings), ['close/premature-upfront-recognition']);

  // Front-loaded ratable schedule (70% in first period of a 3-period contract).
  const frontLoaded = evaluateRevenueClose({
    ...CLEAN_CLOSE,
    revenueSchedules: [
      {
        contractId: 'SUB-FRONT',
        currency: 'USD',
        contractTotalMinor: 90_000,
        startDay: '2026-01-01',
        endDay: '2026-03-31',
        servicePeriodCount: 3,
        recognitionMethod: 'ratable',
        periods: [
          { periodId: '2026-01', recognizedMinor: 60_000 },
          { periodId: '2026-02', recognizedMinor: 15_000 },
          { periodId: '2026-03', recognizedMinor: 15_000 },
        ],
      },
    ],
  });
  assert.equal(frontLoaded.ok, false);
  assert.deepEqual(rules(frontLoaded.findings), ['close/premature-upfront-recognition']);
});

test('revenue-close: supports day-prorated ratable contracts and milestone contracts cleanly', () => {
  // 90-day Q1 (Jan=31, Feb=28, Mar=31) for 90_000 minor units: 31_000 + 28_000 + 31_000 = 90_000.
  const dayProrated = evaluateRevenueClose({
    ...CLEAN_CLOSE,
    policy: { maxUnreconciledAgeDays: 5, allowDayProration: true },
    revenueSchedules: [
      {
        contractId: 'SUB-PRORATED',
        currency: 'USD',
        contractTotalMinor: 90_000,
        startDay: '2026-01-01',
        endDay: '2026-03-31',
        servicePeriodCount: 3,
        recognitionMethod: 'ratable',
        periods: [
          { periodId: '2026-01', recognizedMinor: 31_000 },
          { periodId: '2026-02', recognizedMinor: 28_000 },
          { periodId: '2026-03', recognizedMinor: 31_000 },
        ],
      },
      {
        contractId: 'PROJ-MILESTONE',
        currency: 'USD',
        contractTotalMinor: 100_000,
        startDay: '2026-01-01',
        endDay: '2026-03-31',
        servicePeriodCount: 2,
        recognitionMethod: 'milestone',
        periods: [
          { periodId: '2026-01', recognizedMinor: 40_000, deferredEndingMinor: 60_000 },
          { periodId: '2026-03', recognizedMinor: 60_000, deferredEndingMinor: 0 },
        ],
      },
    ],
  });
  assert.equal(dayProrated.ok, true);
  assert.deepEqual(dayProrated.findings, []);
});

test('revenue-close: rejects duplicate contracts, duplicate recognition periods, negative slices, and bad policy', () => {
  const bad = evaluateRevenueClose({
    ...CLEAN_CLOSE,
    policy: { maxUnreconciledAgeDays: -1 },
    revenueSchedules: [
      {
        contractId: 'DUP-C',
        currency: 'USD',
        contractTotalMinor: 10_000,
        startDay: '2026-01-01',
        endDay: '2026-02-28',
        servicePeriodCount: 2,
        recognitionMethod: 'ratable',
        periods: [
          { periodId: '2026-01', recognizedMinor: 12_000 },
          { periodId: '2026-01', recognizedMinor: -2_000 },
        ],
      },
      {
        contractId: 'DUP-C',
        currency: 'USD',
        contractTotalMinor: 10_000,
        startDay: '2026-01-01',
        endDay: '2026-01-31',
        servicePeriodCount: 1,
        recognitionMethod: 'point_in_time',
        periods: [{ periodId: '2026-01', recognizedMinor: 10_000 }],
      },
    ],
  });
  assert.equal(bad.ok, false);
  assert.deepEqual(rules(bad.findings), [
    'close/bad-policy',
    'close/duplicate-contract-id',
    'close/duplicate-recognition-period',
    'close/negative-recognition-slice',
  ]);
});

test('finops CLI close: exits 0 when clean, 1 on planted fault with siso.revenue-close/1 JSON, and 2 on bad usage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-finops-close-'));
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

    const cleanPath = save('clean-close.json', { schema: REVENUE_CLOSE_SCHEMA, ...CLEAN_CLOSE });
    const [okCode, okOut] = run('close', '--config', cleanPath);
    assert.equal(okCode, 0);
    assert.match(okOut, /close: clean, period 2026-03, 2 postings, 1 schedules/);

    const [okJsonCode, okJsonOut] = run('close', '--config', cleanPath, '--json');
    assert.equal(okJsonCode, 0);
    const parsedOk = parseStrictJson(okJsonOut);
    assert.equal(parsedOk.ok, true);
    if (parsedOk.ok && isRecord(parsedOk.value)) {
      assert.equal(parsedOk.value['schema'], REVENUE_CLOSE_SCHEMA);
      assert.equal(parsedOk.value['ok'], true);
    }

    const badPath = save('bad-close.json', {
      schema: REVENUE_CLOSE_SCHEMA,
      ...CLEAN_CLOSE,
      trialBalance: [
        { account: '1000-cash-usd', currency: 'USD', debitMinor: 50_000, creditMinor: 0 },
        { account: '4001-revenue-eur', currency: 'EUR', debitMinor: 0, creditMinor: 50_000 },
      ],
    });
    const [failCode, failOut] = run('close', '--config', badPath, '--json');
    assert.equal(failCode, 1);
    const parsedFail = parseStrictJson(failOut);
    assert.equal(parsedFail.ok, true);
    if (parsedFail.ok && isRecord(parsedFail.value)) {
      assert.equal(parsedFail.value['schema'], REVENUE_CLOSE_SCHEMA);
      assert.equal(parsedFail.value['ok'], false);
      assert.ok(Array.isArray(parsedFail.value['findings']) && parsedFail.value['findings'].length >= 3);
    }

    assert.equal(run('close')[0], 2);
    assert.equal(run('close', '--config', join(dir, 'missing.json'))[0], 2);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
