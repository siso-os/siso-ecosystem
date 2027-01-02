#!/usr/bin/env node
// siso-finops: CLI door for packages/finops-os. Exit 0 clean, 1 findings (or a budget at THROTTLE or HARD_STOP), 2 bad usage.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isRecord, readJsonFile, shape } from '../../contract/contract.api.ts';
import type { Obj, Shape } from '../../contract/contract.api.ts';
import {
  MONEY_HARNESS_SCHEMA,
  REVENUE_CLOSE_SCHEMA,
  TAX_EINVOICE_SCHEMA,
  BudgetExceeded,
  checkInvoiceSequence,
  checkLedger,
  createReferenceMoneyLedger,
  dailyBudget,
  evaluateBudget,
  evaluateIdiotIndex,
  evaluateRevenueClose,
  evaluateTaxEinvoiceBatch,
  reconcileDay,
  runAdversarialMoneyHarness,
} from '../index.ts';
import type {
  AccountingPeriod,
  BudgetLevel,
  BudgetReport,
  CashReconciliation,
  CostLine,
  EinvoiceProof,
  Finding,
  FxQuote,
  HarnessReport,
  IdiotIndexReport,
  IssuedInvoiceSnapshot,
  LedgerEntry,
  LockedPeriod,
  Money,
  PeriodJournalPosting,
  PeriodStatus,
  RecognitionMethod,
  RecognitionSlice,
  ReconcileReport,
  ReconcilingItem,
  ReconcilingItemKind,
  RevenueCloseReport,
  RevenueSchedule,
  SpendReading,
  TaxDocumentKind,
  TaxDocumentStatus,
  TaxEinvoiceReport,
  TaxInvoiceLine,
  TaxInvoiceRecord,
  TaxRegimeCode,
  TaxRoundingLevel,
  TaxRoundingMode,
  TrialBalanceRow,
} from '../index.ts';

const USAGE = [
  'usage: siso-finops budget    --config FILE [--now ISO-TIME] [--json]',
  '     | siso-finops ledger    --config FILE [--json]',
  '     | siso-finops reconcile --config FILE [--json]',
  '     | siso-finops harness   --config FILE [--json]',
  '     | siso-finops tax       --config FILE [--json]',
  '     | siso-finops close     --config FILE [--json]',
  '     | siso-finops daily     --config FILE [--json]',
  '  budget     OK, WARN, THROTTLE or HARD_STOP for the spend so far',
  '  ledger     whole minor units, a currency on every amount, fresh exact exchange rates',
  '  reconcile  one bank day against the ledger, and invoice numbers without gaps',
  '  harness    adversarial money ledger invariant suite and Idiot-Index margin-floor gate',
  '  tax        regime-parameterized e-invoicing and indirect-tax invariant verifier',
  '  close      period-close trial balance, bank recon, lock immutability, and revenue schedules',
  '  daily      replays a metered call log through the daily provider ceiling: what it admits and refuses, UTC day by day',
].join('\n');
const ANY = /^[^\0]{0,500}$/,
  TOP = Number.MAX_SAFE_INTEGER;
const LEVELS: readonly BudgetLevel[] = ['OK', 'WARN', 'THROTTLE', 'HARD_STOP'],
  KINDS: readonly SpendReading['kind'][] = ['compute', 'egress', 'storage', 'model', 'other'],
  REGIMES: readonly TaxRegimeCode[] = ['VN', 'UK', 'EU', 'SG', 'US'],
  ROUND_MODES: readonly TaxRoundingMode[] = ['half-even', 'half-up'],
  ROUND_LEVELS: readonly TaxRoundingLevel[] = ['line', 'invoice'],
  DOC_KINDS: readonly TaxDocumentKind[] = ['invoice', 'credit_note'],
  DOC_STATUSES: readonly TaxDocumentStatus[] = ['issued', 'cancelled', 'voided'],
  PERIOD_STATUSES: readonly PeriodStatus[] = ['open', 'closing', 'locked'],
  RECON_KINDS: readonly ReconcilingItemKind[] = ['deposit_in_transit', 'outstanding_check', 'bank_fee_pending', 'timing_difference'],
  RECOG_METHODS: readonly RecognitionMethod[] = ['ratable', 'milestone', 'point_in_time'];

function rows<T>(s: Shape, o: Obj, key: string, keys: readonly string[], read: (row: Obj, at: string) => T): T[] {
  const list = o[key];
  if (!Array.isArray(list)) {
    s.problems.push(`${key}: must be a list`);
    return [];
  }
  return list.map((item: unknown, i) => {
    const at = `${key}[${i}].`;
    return read(s.obj(item, at, keys), at);
  });
}
/** Money is passed on as it stands, so the checks can name a float or a missing currency instead of a parser refusing it. */
const money = (o: Obj): Money => ({
  amountMinor: typeof o['amountMinor'] === 'number' ? o['amountMinor'] : Number.NaN,
  currency: typeof o['currency'] === 'string' ? o['currency'] : '',
});
const pick = <T extends string>(s: Shape, v: unknown, at: string, allowed: readonly [T, ...T[]] | readonly T[], other: T): T => {
  const found = allowed.find((a) => a === v);
  if (found === undefined) s.problems.push(`${at}: must be one of ${allowed.join(', ')}`);
  return found ?? other;
};

interface Answer {
  readonly ok: boolean;
  readonly schema?: string;
  readonly body:
    | BudgetReport
    | ReconcileReport
    | TaxEinvoiceReport
    | RevenueCloseReport
    | { readonly findings: readonly Finding[] }
    | DailyReplay
    | { readonly ledger?: HarnessReport; readonly idiotIndex?: readonly IdiotIndexReport[]; readonly findings: readonly Finding[] };
  readonly lines: readonly string[];
}
/** One UTC day of a replayed call log: calls and units the ceiling admitted, and the calls it refused before they were paid. */
interface DailyDay {
  readonly day: string;
  readonly admitted: number;
  readonly units: number;
  readonly refused: number;
}
interface DailyReplay {
  readonly limit: number;
  readonly days: readonly DailyDay[];
  readonly refused: number;
}
const listed = (
  findings: readonly { readonly rule: string; readonly at: string; readonly message: string; readonly fix: string }[],
): string[] => findings.map((f) => `${f.at}  ${f.rule}\n  ${f.message}\n  fix: ${f.fix}`);

function budget(s: Shape, raw: unknown, nowMs: number): Answer {
  const o = s.obj(raw, '', ['policy', 'readings', 'previous', 'reservedMinor']);
  const limits = [
    'capMinor',
    'periodStartMs',
    'periodEndMs',
    'warnBps',
    'throttleBps',
    'egressWarnBps',
    'egressThrottleBps',
    'egressFloorMinor',
    'burnWindowMs',
    'reactionMs',
    'maxMeterAgeMs',
  ] as const;
  const p = s.obj(o['policy'], 'policy.', [...limits, 'currency']),
    int = (k: (typeof limits)[number]): number => s.int(p, k, 'policy.', 0, TOP);
  const policy = {
    capMinor: int('capMinor'),
    currency: s.str(p, 'currency', 'policy.', ANY),
    periodStartMs: int('periodStartMs'),
    periodEndMs: int('periodEndMs'),
    warnBps: int('warnBps'),
    throttleBps: int('throttleBps'),
    egressWarnBps: int('egressWarnBps'),
    egressThrottleBps: int('egressThrottleBps'),
    egressFloorMinor: int('egressFloorMinor'),
    burnWindowMs: int('burnWindowMs'),
    reactionMs: int('reactionMs'),
    maxMeterAgeMs: int('maxMeterAgeMs'),
  };
  const readings = rows(s, o, 'readings', ['atMs', 'kind', 'amountMinor', 'currency'], (r, at): SpendReading => ({
    ...money(r),
    atMs: s.int(r, 'atMs', at, 0, TOP),
    kind: pick(s, r['kind'], `${at}kind`, KINDS, 'other'),
  }));
  const previous = o['previous'] === undefined ? 'OK' : pick(s, o['previous'], 'previous', LEVELS, 'HARD_STOP');
  const report: BudgetReport = evaluateBudget(policy, readings, nowMs, {
    previous,
    reservedMinor: s.int(o, 'reservedMinor', '', 0, TOP, 0),
  });
  return {
    ok: report.level === 'OK' || report.level === 'WARN',
    body: report,
    lines: [
      `budget: ${report.level}  spent ${report.spentMinor} of ${policy.capMinor} ${policy.currency} minor units, egress ${report.egress_pct}%`,
      ...report.reasons.map((r) => `  ${r.level}  ${r.code}: ${r.message}`),
    ],
  };
}

function ledger(s: Shape, raw: unknown): Answer {
  const o = s.obj(raw, '', ['maxAgeSeconds', 'quotes', 'entries']);
  const quotes = rows(s, o, 'quotes', ['id', 'base', 'quote', 'rate', 'asOfMs', 'source'], (r, at) => {
    if (typeof r['rate'] !== 'string')
      s.problems.push(`${at}rate: must be text such as "1.0842"; a number has already lost digits (fx/float-rate)`);
    const q: FxQuote = {
      id: s.str(r, 'id', at, ANY),
      base: s.str(r, 'base', at, ANY),
      quote: s.str(r, 'quote', at, ANY),
      rate: typeof r['rate'] === 'string' ? r['rate'] : '',
      asOfMs: s.int(r, 'asOfMs', at, 0, TOP),
      source: s.str(r, 'source', at, ANY),
    };
    return q;
  });
  const entries = rows(s, o, 'entries', ['id', 'atMs', 'lines', 'conversion'], (r, at): LedgerEntry => {
    const base = {
      id: s.str(r, 'id', at, ANY),
      atMs: s.int(r, 'atMs', at, 0, TOP),
      lines: rows(s, r, 'lines', ['account', 'amountMinor', 'currency'], (l, lineAt) => ({
        ...money(l),
        account: s.str(l, 'account', `${at}${lineAt}`, ANY),
      })),
    };
    if (r['conversion'] === undefined) return base;
    const c = s.obj(r['conversion'], `${at}conversion.`, ['quoteId', 'from', 'to']),
      side = (k: string): Money => money(s.obj(c[k], `${at}conversion.${k}.`, ['amountMinor', 'currency']));
    return { ...base, conversion: { quoteId: s.str(c, 'quoteId', `${at}conversion.`, ANY), from: side('from'), to: side('to') } };
  });
  const findings = checkLedger(entries, quotes, { maxAgeSeconds: s.int(o, 'maxAgeSeconds', '', 1, TOP) });
  return {
    ok: findings.length === 0,
    body: { findings },
    lines: findings.length === 0 ? [`ledger: clean, ${entries.length} entries`] : listed(findings),
  };
}

function reconcile(s: Shape, raw: unknown): Answer {
  const o = s.obj(raw, '', ['statement', 'booked', 'previousClosingMinor', 'maxDaysInTransit', 'invoices', 'invoicesAfter']);
  const b = s.obj(o['statement'], 'statement.', ['day', 'currency', 'openingMinor', 'closingMinor', 'lines']),
    balance = (v: unknown): number => (typeof v === 'number' ? v : Number.NaN);
  const statement = {
    day: s.str(b, 'day', 'statement.', ANY),
    currency: s.str(b, 'currency', 'statement.', ANY),
    openingMinor: balance(b['openingMinor']),
    closingMinor: balance(b['closingMinor']),
    lines: rows(s, b, 'lines', ['settlementId', 'amountMinor', 'currency'], (r, at) => ({
      ...money(r),
      settlementId: s.str(r, 'settlementId', `statement.${at}`, ANY),
    })),
  };
  const booked = rows(s, o, 'booked', ['entryId', 'settlementId', 'day', 'amountMinor', 'currency'], (r, at) => ({
    ...money(r),
    entryId: s.str(r, 'entryId', at, ANY),
    settlementId: s.str(r, 'settlementId', at, ANY),
    day: s.str(r, 'day', at, ANY),
  }));
  const report = reconcileDay({
    statement,
    booked,
    maxDaysInTransit: s.int(o, 'maxDaysInTransit', '', 0, 365, 0),
    ...(o['previousClosingMinor'] === undefined ? {} : { previousClosingMinor: balance(o['previousClosingMinor']) }),
  });
  const after: Record<string, number> = {};
  if (o['invoicesAfter'] !== undefined) {
    if (!isRecord(o['invoicesAfter'])) s.problems.push('invoicesAfter: must be an object');
    else for (const k of Object.keys(o['invoicesAfter'])) after[k] = s.int(o['invoicesAfter'], k, 'invoicesAfter.', 0, TOP);
  }
  const invoices =
    o['invoices'] === undefined
      ? []
      : rows(s, o, 'invoices', ['series', 'number'], (r, at) => ({ series: s.str(r, 'series', at, ANY), number: balance(r['number']) }));
  const findings = [...report.findings, ...checkInvoiceSequence(invoices, after)],
    ok = findings.length === 0;
  return {
    ok,
    body: { ...report, ok, findings },
    lines: ok ? [`reconcile: clean, ${report.matched} matched, ${report.inTransit.length} on the way`] : listed(findings),
  };
}

function harness(s: Shape, raw: unknown): Answer {
  const o = s.obj(raw, '', ['schema', 'seeds', 'opsPerSeed', 'initialBalances', 'idiotIndex']);
  if (o['schema'] !== undefined) s.str(o, 'schema', '', /^siso\.money-harness\/1$/);
  const runLedger = o['initialBalances'] !== undefined || o['seeds'] !== undefined || o['opsPerSeed'] !== undefined;
  const runEconomics = o['idiotIndex'] !== undefined;
  if (!runLedger && !runEconomics) {
    s.problems.push('harness config must include initialBalances/seeds or idiotIndex');
    return { ok: false, schema: MONEY_HARNESS_SCHEMA, body: { findings: [] }, lines: [] };
  }

  let ledgerReport: HarnessReport | undefined;
  if (runLedger) {
    const seedsRaw = o['seeds'];
    let seeds: number[] = [1, 7, 42];
    if (seedsRaw !== undefined) {
      if (!Array.isArray(seedsRaw) || seedsRaw.length === 0 || !seedsRaw.every((v) => typeof v === 'number' && Number.isSafeInteger(v))) {
        s.problems.push('seeds: must be a non-empty list of integers');
      } else {
        seeds = [...seedsRaw];
      }
    }
    const opsPerSeed = s.int(o, 'opsPerSeed', '', 1, 100_000, 350);
    const balances: Record<string, Record<string, number>> = {};
    if (o['initialBalances'] !== undefined) {
      if (!isRecord(o['initialBalances'])) {
        s.problems.push('initialBalances: must be a currency-to-accounts object');
      } else {
        for (const [cur, accts] of Object.entries(o['initialBalances'])) {
          if (!isRecord(accts)) {
            s.problems.push(`initialBalances.${cur}: must be an account-to-minor-units object`);
            continue;
          }
          const rec: Record<string, number> = {};
          for (const acct of Object.keys(accts)) rec[acct] = s.int(accts, acct, `initialBalances.${cur}.`, 0, TOP);
          balances[cur] = rec;
        }
      }
    } else {
      balances['USD'] = { alice: 100_000, bob: 100_000, merchant: 100_000 };
    }
    if (s.problems.length === 0) {
      ledgerReport = runAdversarialMoneyHarness(createReferenceMoneyLedger(balances), { seeds, opsPerSeed });
    }
  }

  const economicsReports: IdiotIndexReport[] = [];
  if (runEconomics) {
    const items = rows(
      s,
      o,
      'idiotIndex',
      ['sku', 'currency', 'revenueMinor', 'rawComputeFloorMinor', 'costLines', 'policy'],
      (r, at) => {
        const pol = s.obj(r['policy'], `${at}policy.`, ['minMarginBps', 'maxIdiotIndexMilli', 'maxIdiotIndex']);
        const costLines = rows(s, r, 'costLines', ['category', 'amountMinor', 'attributed'], (cl, clAt): CostLine => ({
          category: s.str(cl, 'category', `${at}${clAt}`, ANY),
          amountMinor: typeof cl['amountMinor'] === 'number' ? cl['amountMinor'] : Number.NaN,
          attributed: cl['attributed'] === true,
        }));
        const maxMilli = pol['maxIdiotIndexMilli'];
        const maxStr = pol['maxIdiotIndex'];
        return {
          sku: s.str(r, 'sku', at, ANY),
          currency: s.str(r, 'currency', at, ANY),
          revenueMinor: typeof r['revenueMinor'] === 'number' ? r['revenueMinor'] : Number.NaN,
          rawComputeFloorMinor: typeof r['rawComputeFloorMinor'] === 'number' ? r['rawComputeFloorMinor'] : Number.NaN,
          costLines,
          policy: {
            minMarginBps: typeof pol['minMarginBps'] === 'number' ? pol['minMarginBps'] : Number.NaN,
            ...(typeof maxMilli === 'number' ? { maxIdiotIndexMilli: maxMilli } : {}),
            ...(typeof maxStr === 'string' ? { maxIdiotIndex: maxStr } : {}),
          },
        };
      },
    );
    if (s.problems.length === 0) {
      for (const item of items) economicsReports.push(evaluateIdiotIndex(item));
    }
  }

  const findings: Finding[] = [
    ...(ledgerReport?.findings ?? []),
    ...economicsReports.flatMap((r) => r.findings),
  ];
  const ok = findings.length === 0;
  return {
    ok,
    schema: MONEY_HARNESS_SCHEMA,
    body: {
      ...(ledgerReport === undefined ? {} : { ledger: ledgerReport }),
      ...(runEconomics ? { idiotIndex: economicsReports } : {}),
      findings,
    },
    lines: ok
      ? [
          `harness: clean${ledgerReport === undefined ? '' : `, ${ledgerReport.totalOps} ops`}${
            runEconomics ? `, ${economicsReports.length} SKUs` : ''
          }`,
        ]
      : listed(findings),
  };
}

const rawNum = (v: unknown): number => (typeof v === 'number' ? v : Number.NaN);

function tax(s: Shape, raw: unknown): Answer {
  const o = s.obj(raw, '', ['schema', 'policy', 'invoices', 'priorIssued']);
  if (o['schema'] !== undefined) s.str(o, 'schema', '', /^siso\.tax-einvoice\/1$/);
  const p = s.obj(o['policy'], 'policy.', [
    'regime',
    'roundingMode',
    'roundingLevel',
    'mandatoryEinvoice',
    'requireBuyerTaxId',
    'allowedTaxRatesBps',
    'seriesAfter',
    'customTaxIdPattern',
  ]);
  const regime = pick(s, p['regime'], 'policy.regime', REGIMES, 'VN');
  const roundingMode = p['roundingMode'] === undefined ? undefined : pick(s, p['roundingMode'], 'policy.roundingMode', ROUND_MODES, 'half-even');
  const roundingLevel = p['roundingLevel'] === undefined ? undefined : pick(s, p['roundingLevel'], 'policy.roundingLevel', ROUND_LEVELS, 'line');
  const seriesAfter: Record<string, number> = {};
  if (p['seriesAfter'] !== undefined) {
    if (!isRecord(p['seriesAfter'])) s.problems.push('policy.seriesAfter: must be an object');
    else for (const k of Object.keys(p['seriesAfter'])) seriesAfter[k] = s.int(p['seriesAfter'], k, 'policy.seriesAfter.', 0, TOP);
  }
  let allowedTaxRatesBps: number[] | undefined;
  if (p['allowedTaxRatesBps'] !== undefined) {
    if (!Array.isArray(p['allowedTaxRatesBps'])) s.problems.push('policy.allowedTaxRatesBps: must be a list');
    else allowedTaxRatesBps = p['allowedTaxRatesBps'].map((v: unknown) => rawNum(v));
  }
  const invoices = rows(
    s,
    o,
    'invoices',
    [
      'id',
      'kind',
      'status',
      'series',
      'number',
      'issuedDay',
      'currency',
      'sellerTaxId',
      'buyerTaxId',
      'buyerRegime',
      'regime',
      'lines',
      'subtotalMinor',
      'taxTotalMinor',
      'grossTotalMinor',
      'creditNoteOf',
      'einvoice',
      'contentHash',
    ],
    (r, at): TaxInvoiceRecord => {
      const lines = rows(
        s,
        r,
        'lines',
        ['lineId', 'quantity', 'unitPriceMinor', 'discountMinor', 'netMinor', 'taxRateBps', 'taxMinor', 'grossMinor', 'currency'],
        (l, lAt): TaxInvoiceLine => ({
          lineId: s.str(l, 'lineId', `${at}${lAt}`, ANY),
          quantity: rawNum(l['quantity']),
          unitPriceMinor: rawNum(l['unitPriceMinor']),
          ...(l['discountMinor'] === undefined ? {} : { discountMinor: rawNum(l['discountMinor']) }),
          netMinor: rawNum(l['netMinor']),
          taxRateBps: rawNum(l['taxRateBps']),
          taxMinor: rawNum(l['taxMinor']),
          grossMinor: rawNum(l['grossMinor']),
          ...(l['currency'] === undefined ? {} : { currency: s.str(l, 'currency', `${at}${lAt}`, ANY) }),
        }),
      );
      let einvoice: EinvoiceProof | undefined;
      if (r['einvoice'] !== undefined) {
        const e = s.obj(r['einvoice'], `${at}einvoice.`, ['authorityCode', 'signedXmlHash', 'submissionReceiptId', 'submittedAtIso']);
        einvoice = {
          authorityCode: typeof e['authorityCode'] === 'string' ? e['authorityCode'] : '',
          signedXmlHash: typeof e['signedXmlHash'] === 'string' ? e['signedXmlHash'] : '',
          submissionReceiptId: typeof e['submissionReceiptId'] === 'string' ? e['submissionReceiptId'] : '',
          ...(e['submittedAtIso'] === undefined ? {} : { submittedAtIso: s.str(e, 'submittedAtIso', `${at}einvoice.`, ANY) }),
        };
      }
      return {
        id: s.str(r, 'id', at, ANY),
        kind: pick(s, r['kind'], `${at}kind`, DOC_KINDS, 'invoice'),
        status: pick(s, r['status'], `${at}status`, DOC_STATUSES, 'issued'),
        series: s.str(r, 'series', at, ANY),
        number: rawNum(r['number']),
        issuedDay: s.str(r, 'issuedDay', at, ANY),
        currency: s.str(r, 'currency', at, ANY),
        sellerTaxId: s.str(r, 'sellerTaxId', at, ANY),
        ...(r['buyerTaxId'] === undefined ? {} : { buyerTaxId: s.str(r, 'buyerTaxId', at, ANY) }),
        ...(r['buyerRegime'] === undefined ? {} : { buyerRegime: pick(s, r['buyerRegime'], `${at}buyerRegime`, REGIMES, regime) }),
        ...(r['regime'] === undefined ? {} : { regime: pick(s, r['regime'], `${at}regime`, REGIMES, regime) }),
        lines,
        subtotalMinor: rawNum(r['subtotalMinor']),
        taxTotalMinor: rawNum(r['taxTotalMinor']),
        grossTotalMinor: rawNum(r['grossTotalMinor']),
        ...(r['creditNoteOf'] === undefined ? {} : { creditNoteOf: s.str(r, 'creditNoteOf', at, ANY) }),
        ...(einvoice === undefined ? {} : { einvoice }),
        ...(r['contentHash'] === undefined ? {} : { contentHash: s.str(r, 'contentHash', at, ANY) }),
      };
    },
  );
  const priorIssued: IssuedInvoiceSnapshot[] =
    o['priorIssued'] === undefined
      ? []
      : rows(
          s,
          o,
          'priorIssued',
          [
            'id',
            'kind',
            'status',
            'series',
            'number',
            'issuedDay',
            'currency',
            'sellerTaxId',
            'buyerTaxId',
            'subtotalMinor',
            'taxTotalMinor',
            'grossTotalMinor',
            'contentHash',
          ],
          (r, at): IssuedInvoiceSnapshot => ({
            id: s.str(r, 'id', at, ANY),
            kind: pick(s, r['kind'], `${at}kind`, DOC_KINDS, 'invoice'),
            status: pick(s, r['status'], `${at}status`, DOC_STATUSES, 'issued'),
            series: s.str(r, 'series', at, ANY),
            number: rawNum(r['number']),
            issuedDay: s.str(r, 'issuedDay', at, ANY),
            currency: s.str(r, 'currency', at, ANY),
            sellerTaxId: s.str(r, 'sellerTaxId', at, ANY),
            ...(r['buyerTaxId'] === undefined ? {} : { buyerTaxId: s.str(r, 'buyerTaxId', at, ANY) }),
            subtotalMinor: rawNum(r['subtotalMinor']),
            taxTotalMinor: rawNum(r['taxTotalMinor']),
            grossTotalMinor: rawNum(r['grossTotalMinor']),
            ...(r['contentHash'] === undefined ? {} : { contentHash: s.str(r, 'contentHash', at, ANY) }),
          }),
        );
  const report = evaluateTaxEinvoiceBatch({
    policy: {
      regime,
      ...(roundingMode === undefined ? {} : { roundingMode }),
      ...(roundingLevel === undefined ? {} : { roundingLevel }),
      ...(p['mandatoryEinvoice'] === undefined ? {} : { mandatoryEinvoice: s.bool(p, 'mandatoryEinvoice', 'policy.') }),
      ...(p['requireBuyerTaxId'] === undefined ? {} : { requireBuyerTaxId: s.bool(p, 'requireBuyerTaxId', 'policy.') }),
      ...(allowedTaxRatesBps === undefined ? {} : { allowedTaxRatesBps }),
      seriesAfter,
      ...(p['customTaxIdPattern'] === undefined ? {} : { customTaxIdPattern: s.str(p, 'customTaxIdPattern', 'policy.', ANY) }),
    },
    invoices,
    priorIssued,
  });
  return {
    ok: report.ok,
    schema: TAX_EINVOICE_SCHEMA,
    body: report,
    lines: report.ok
      ? [`tax: clean, ${report.regime}, ${report.checkedInvoices} invoices, ${report.checkedCreditNotes} credit notes`]
      : listed(report.findings),
  };
}

function close(s: Shape, raw: unknown): Answer {
  const o = s.obj(raw, '', [
    'schema',
    'period',
    'policy',
    'trialBalance',
    'bankReconciliations',
    'lockedPeriods',
    'journalPostings',
    'revenueSchedules',
  ]);
  if (o['schema'] !== undefined) s.str(o, 'schema', '', /^siso\.revenue-close\/1$/);
  const pe = s.obj(o['period'], 'period.', ['id', 'startDay', 'endDay', 'status']);
  const period: AccountingPeriod = {
    id: s.str(pe, 'id', 'period.', ANY),
    startDay: s.str(pe, 'startDay', 'period.', ANY),
    endDay: s.str(pe, 'endDay', 'period.', ANY),
    status: pick(s, pe['status'], 'period.status', PERIOD_STATUSES, 'closing'),
  };
  const po = s.obj(o['policy'], 'policy.', ['maxUnreconciledAgeDays', 'allowDayProration']);
  const trialBalance =
    o['trialBalance'] === undefined
      ? []
      : rows(s, o, 'trialBalance', ['account', 'currency', 'debitMinor', 'creditMinor'], (r, at): TrialBalanceRow => ({
          account: s.str(r, 'account', at, ANY),
          currency: s.str(r, 'currency', at, ANY),
          debitMinor: rawNum(r['debitMinor']),
          creditMinor: rawNum(r['creditMinor']),
        }));
  const bankReconciliations =
    o['bankReconciliations'] === undefined
      ? []
      : rows(
          s,
          o,
          'bankReconciliations',
          ['accountId', 'currency', 'asOfDay', 'bankStatementBalanceMinor', 'cashLedgerBalanceMinor', 'reconcilingItems', 'maxUnreconciledAgeDays'],
          (r, at): CashReconciliation => ({
            accountId: s.str(r, 'accountId', at, ANY),
            currency: s.str(r, 'currency', at, ANY),
            asOfDay: s.str(r, 'asOfDay', at, ANY),
            bankStatementBalanceMinor: rawNum(r['bankStatementBalanceMinor']),
            cashLedgerBalanceMinor: rawNum(r['cashLedgerBalanceMinor']),
            reconcilingItems: rows(
              s,
              r,
              'reconcilingItems',
              ['id', 'kind', 'amountMinor', 'currency', 'originDay'],
              (it, itAt): ReconcilingItem => ({
                id: s.str(it, 'id', `${at}${itAt}`, ANY),
                kind: pick(s, it['kind'], `${at}${itAt}kind`, RECON_KINDS, 'timing_difference'),
                amountMinor: rawNum(it['amountMinor']),
                currency: s.str(it, 'currency', `${at}${itAt}`, ANY),
                originDay: s.str(it, 'originDay', `${at}${itAt}`, ANY),
              }),
            ),
            ...(r['maxUnreconciledAgeDays'] === undefined ? {} : { maxUnreconciledAgeDays: rawNum(r['maxUnreconciledAgeDays']) }),
          }),
        );
  const lockedPeriods =
    o['lockedPeriods'] === undefined
      ? []
      : rows(s, o, 'lockedPeriods', ['id', 'startDay', 'endDay', 'lockedAtDay'], (r, at): LockedPeriod => ({
          id: s.str(r, 'id', at, ANY),
          startDay: s.str(r, 'startDay', at, ANY),
          endDay: s.str(r, 'endDay', at, ANY),
          lockedAtDay: s.str(r, 'lockedAtDay', at, ANY),
        }));
  const journalPostings =
    o['journalPostings'] === undefined
      ? []
      : rows(
          s,
          o,
          'journalPostings',
          ['id', 'postingDay', 'recordedDay', 'periodId', 'currency', 'debitMinor', 'creditMinor', 'isAdjustment', 'adjustsPeriodId'],
          (r, at): PeriodJournalPosting => ({
            id: s.str(r, 'id', at, ANY),
            postingDay: s.str(r, 'postingDay', at, ANY),
            recordedDay: s.str(r, 'recordedDay', at, ANY),
            periodId: s.str(r, 'periodId', at, ANY),
            currency: s.str(r, 'currency', at, ANY),
            debitMinor: rawNum(r['debitMinor']),
            creditMinor: rawNum(r['creditMinor']),
            ...(r['isAdjustment'] === undefined ? {} : { isAdjustment: s.bool(r, 'isAdjustment', at) }),
            ...(r['adjustsPeriodId'] === undefined ? {} : { adjustsPeriodId: s.str(r, 'adjustsPeriodId', at, ANY) }),
          }),
        );
  const revenueSchedules =
    o['revenueSchedules'] === undefined
      ? []
      : rows(
          s,
          o,
          'revenueSchedules',
          ['contractId', 'currency', 'contractTotalMinor', 'startDay', 'endDay', 'servicePeriodCount', 'recognitionMethod', 'periods'],
          (r, at): RevenueSchedule => ({
            contractId: s.str(r, 'contractId', at, ANY),
            currency: s.str(r, 'currency', at, ANY),
            contractTotalMinor: rawNum(r['contractTotalMinor']),
            startDay: s.str(r, 'startDay', at, ANY),
            endDay: s.str(r, 'endDay', at, ANY),
            servicePeriodCount: rawNum(r['servicePeriodCount']),
            recognitionMethod: pick(s, r['recognitionMethod'], `${at}recognitionMethod`, RECOG_METHODS, 'ratable'),
            periods: rows(s, r, 'periods', ['periodId', 'recognizedMinor', 'deferredEndingMinor'], (sl, slAt): RecognitionSlice => ({
              periodId: s.str(sl, 'periodId', `${at}${slAt}`, ANY),
              recognizedMinor: rawNum(sl['recognizedMinor']),
              ...(sl['deferredEndingMinor'] === undefined ? {} : { deferredEndingMinor: rawNum(sl['deferredEndingMinor']) }),
            })),
          }),
        );
  const report = evaluateRevenueClose({
    period,
    policy: {
      maxUnreconciledAgeDays: rawNum(po['maxUnreconciledAgeDays']),
      ...(po['allowDayProration'] === undefined ? {} : { allowDayProration: s.bool(po, 'allowDayProration', 'policy.') }),
    },
    trialBalance,
    bankReconciliations,
    lockedPeriods,
    journalPostings,
    revenueSchedules,
  });
  return {
    ok: report.ok,
    schema: REVENUE_CLOSE_SCHEMA,
    body: report,
    lines: report.ok
      ? [`close: clean, period ${report.periodId}, ${report.checkedPostings} postings, ${report.checkedSchedules} schedules`]
      : listed(report.findings),
  };
}

/** Replays a metered provider's call log through dailyBudget in time order. Red when the ceiling would have refused a call:
 *  size the limit before it is set, or read back yesterday's log to see which calls a runaway would have been stopped at. */
function daily(s: Shape, raw: unknown): Answer {
  const o = s.obj(raw, '', ['limit', 'what', 'code', 'calls']);
  const limit = s.int(o, 'limit', '', 1, TOP),
    what = s.str(o, 'what', '', ANY),
    code = s.str(o, 'code', '', ANY);
  const calls = rows(s, o, 'calls', ['atMs', 'units', 'key'], (r, at) => ({
    atMs: s.int(r, 'atMs', at, 0, TOP),
    units: s.int(r, 'units', at, 0, TOP),
    key: r['key'] === undefined ? undefined : s.str(r, 'key', at, ANY),
  }));
  const empty: DailyReplay = { limit, days: [], refused: 0 };
  if (s.problems.length > 0) return { ok: false, body: empty, lines: [] };
  let now = 0;
  const guard = dailyBudget({ limit, what, code, nowMs: () => now }),
    days = new Map<string, { admitted: number; units: number; refused: number }>(),
    refusals: string[] = [];
  for (const call of calls.toSorted((a, b) => a.atMs - b.atMs)) {
    now = call.atMs;
    const day = new Date(call.atMs).toISOString().slice(0, 10),
      tally = days.get(day) ?? { admitted: 0, units: 0, refused: 0 },
      before = guard.used();
    days.set(day, tally);
    try {
      guard.admit(call.units, call.key);
      tally.admitted++;
      tally.units += guard.used() - before;
    } catch (e) {
      if (!(e instanceof BudgetExceeded)) throw e;
      tally.refused++;
      refusals.push(`  refused ${new Date(call.atMs).toISOString()} ${String(call.units)} units${call.key === undefined ? '' : ` (${call.key})`}: ${e.code}`);
    }
  }
  const list = [...days].map(([day, t]): DailyDay => ({ day, ...t }));
  return {
    ok: refusals.length === 0,
    body: { limit, days: list, refused: refusals.length },
    lines: [
      `daily: ${refusals.length === 0 ? 'clean' : `${String(refusals.length)} calls refused`}, ceiling ${String(limit)} units a UTC day`,
      ...list.map((d) => `  ${d.day}  admitted ${String(d.admitted)} calls, ${String(d.units)} units, refused ${String(d.refused)}`),
      ...refusals,
    ],
  };
}

export function main(
  argv: readonly string[],
  write: (text: string) => void = (t) => {
    process.stdout.write(t);
  },
): number {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: { config: { type: 'string' }, now: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' } },
    });
    if (values.help === true) {
      write(`${USAGE}\n`);
      return 0;
    }
    const [verb, ...extra] = positionals,
      nowMs = values.now === undefined ? Date.now() : Date.parse(values.now),
      read = shape();
    if (Number.isNaN(nowMs)) throw new Error('--now is not a time');
    if (
      (verb !== 'budget' && verb !== 'ledger' && verb !== 'reconcile' && verb !== 'harness' && verb !== 'tax' && verb !== 'close' &&
        verb !== 'daily') ||
      extra.length > 0 ||
      values.config === undefined
    ) {
      write(`${USAGE}\n`);
      return 2;
    }
    const raw = readJsonFile(values.config),
      answer =
        verb === 'budget'
          ? budget(read, raw, nowMs)
          : verb === 'ledger'
            ? ledger(read, raw)
            : verb === 'reconcile'
              ? reconcile(read, raw)
              : verb === 'harness'
                ? harness(read, raw)
                : verb === 'tax'
                  ? tax(read, raw)
                  : verb === 'daily'
                    ? daily(read, raw)
                    : close(read, raw);
    // A config with a problem is refused whole: an answer from half-read input would mislead.
    const ok = answer.ok && read.problems.length === 0;
    const body = read.problems.length > 0 ? { problems: read.problems } : answer.body,
      lines = read.problems.length > 0 ? read.problems.map((p) => `config: ${p}`) : answer.lines;
    write(
      values.json === true
        ? `${JSON.stringify({ schema: answer.schema ?? 'siso.finops/1', check: verb, ...body, ok }, null, 2)}\n`
        : `${lines.join('\n')}\n`,
    );
    return ok ? 0 : 1;
  } catch (e) {
    write(`siso-finops: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  process.exitCode = main(process.argv.slice(2));
