#!/usr/bin/env node
// siso-finops: CLI door for packages/finops-os. Exit 0 clean, 1 findings (or a budget at THROTTLE or HARD_STOP), 2 bad usage.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isRecord, readJsonFile, shape } from '../../contract/contract.api.ts';
import type { Obj, Shape } from '../../contract/contract.api.ts';
import {
  MONEY_HARNESS_SCHEMA,
  checkInvoiceSequence,
  checkLedger,
  createReferenceMoneyLedger,
  evaluateBudget,
  evaluateIdiotIndex,
  reconcileDay,
  runAdversarialMoneyHarness,
} from '../index.ts';
import type {
  BudgetLevel,
  BudgetReport,
  CostLine,
  Finding,
  FxQuote,
  HarnessReport,
  IdiotIndexReport,
  LedgerEntry,
  Money,
  ReconcileReport,
  SpendReading,
} from '../index.ts';

const USAGE = [
  'usage: siso-finops budget    --config FILE [--now ISO-TIME] [--json]',
  '     | siso-finops ledger    --config FILE [--json]',
  '     | siso-finops reconcile --config FILE [--json]',
  '     | siso-finops harness   --config FILE [--json]',
  '  budget     OK, WARN, THROTTLE or HARD_STOP for the spend so far',
  '  ledger     whole minor units, a currency on every amount, fresh exact exchange rates',
  '  reconcile  one bank day against the ledger, and invoice numbers without gaps',
  '  harness    adversarial money ledger invariant suite and Idiot-Index margin-floor gate',
].join('\n');
const ANY = /^[^\0]{0,500}$/,
  TOP = Number.MAX_SAFE_INTEGER;
const LEVELS: readonly BudgetLevel[] = ['OK', 'WARN', 'THROTTLE', 'HARD_STOP'],
  KINDS: readonly SpendReading['kind'][] = ['compute', 'egress', 'storage', 'model', 'other'];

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
    | { readonly findings: readonly Finding[] }
    | { readonly ledger?: HarnessReport; readonly idiotIndex?: readonly IdiotIndexReport[]; readonly findings: readonly Finding[] };
  readonly lines: readonly string[];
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
      (verb !== 'budget' && verb !== 'ledger' && verb !== 'reconcile' && verb !== 'harness') ||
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
              : harness(read, raw);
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
