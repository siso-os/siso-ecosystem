// Adversarial money harsh-harness & Idiot-Index margin-floor gate (siso.money-harness/1).
// Pure zero-dep integer-minor-unit double-entry property tester + unit-economics margin-floor verifier.
import { finding, minorDigits } from './finding.ts';
import type { Finding } from './finding.ts';
import { convertMinor } from './fx-ledger-checks.ts';
import type { FxQuote } from './fx-ledger-checks.ts';

export const MONEY_HARNESS_SCHEMA = 'siso.money-harness/1';

export interface TransferRequest {
  readonly idempotencyKey: string;
  readonly fromAccount: string;
  readonly toAccount: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly captureId?: string;
}

export interface JournalLineInput {
  readonly account: string;
  readonly amountMinor: number;
  readonly currency: string;
}

export interface JournalRequest {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly lines: readonly JournalLineInput[];
}

export interface RefundRequest {
  readonly idempotencyKey: string;
  readonly captureId: string;
  readonly amountMinor: number;
  readonly currency: string;
}

export interface FxConvertRequest {
  readonly idempotencyKey: string;
  readonly fromMinor: number;
  readonly fromCurrency: string;
  readonly toCurrency: string;
  readonly rateText: string;
}

export interface LedgerOpResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly replayed?: boolean;
}

export interface FxConvertResult {
  readonly ok: boolean;
  readonly toMinor?: number;
  readonly error?: string;
}

export interface SplitResult {
  readonly ok: boolean;
  readonly parts?: readonly number[];
  readonly error?: string;
}

export interface LedgerSnapshot {
  /** balances[currency][account] in whole minor units. */
  readonly balances: Readonly<Record<string, Readonly<Record<string, bigint>>>>;
  readonly journals: readonly { readonly id: string; readonly lines: readonly JournalLineInput[] }[];
}

/** Minimal ledger contract exercised by the adversarial money harsh-harness. */
export interface AdversarialMoneyLedger {
  postTransfer(req: TransferRequest): LedgerOpResult;
  postJournal(req: JournalRequest): LedgerOpResult;
  refundCapture(req: RefundRequest): LedgerOpResult;
  convertFx(req: FxConvertRequest): FxConvertResult;
  allocateSplit(totalMinor: number, weights: readonly number[], currency: string): SplitResult;
  snapshot(): LedgerSnapshot;
}

export interface HarnessOptions {
  readonly seeds?: readonly number[];
  readonly opsPerSeed?: number;
}

export interface HarnessReport {
  readonly schema: typeof MONEY_HARNESS_SCHEMA;
  readonly ok: boolean;
  readonly seedsRun: readonly number[];
  readonly totalOps: number;
  readonly findings: readonly Finding[];
}

export interface CostLine {
  readonly category: string;
  readonly amountMinor: number;
  readonly attributed: boolean;
}

export interface IdiotIndexPolicy {
  readonly minMarginBps: number;
  /** Maximum Idiot-Index expressed as thousandths (e.g. 2500 = 2.500x). */
  readonly maxIdiotIndexMilli?: number;
  /** Exact decimal string alternative for max Idiot-Index (e.g. "2.500"). */
  readonly maxIdiotIndex?: string;
}

export interface IdiotIndexInput {
  readonly sku: string;
  readonly currency: string;
  readonly revenueMinor: number;
  readonly rawComputeFloorMinor: number;
  readonly costLines: readonly CostLine[];
  readonly policy: IdiotIndexPolicy;
}

export interface IdiotIndexReport {
  readonly schema: typeof MONEY_HARNESS_SCHEMA;
  readonly ok: boolean;
  readonly sku: string;
  readonly currency: string;
  readonly revenueMinor: number;
  readonly rawComputeFloorMinor: number;
  readonly totalDeliveredCostMinor: number;
  readonly grossProfitMinor: number;
  readonly grossMarginBps: number;
  readonly idiotIndexMilli: number;
  readonly idiotIndexRatio: string;
  readonly findings: readonly Finding[];
}

const DECIMAL_TEXT = /^(\d{1,9})(?:\.(\d{1,6}))?$/;
const DEFAULT_SEEDS: readonly number[] = [1, 7, 42];
const DEFAULT_OPS_PER_SEED = 350;

const isSafePositiveInt = (v: number): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const isSafeNonNegativeInt = (v: number): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isSafeInt = (v: number): boolean => typeof v === 'number' && Number.isSafeInteger(v);

/** Exact BigInt floor-quotient and remainder helper (avoids floating-point division). */
function bigDivMod(numerator: bigint, denominator: bigint): readonly [bigint, bigint] {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  return [quotient, remainder];
}

/** Deterministic integer-only PRNG (xorshift32). Zero floats anywhere. */
function makeRng(seed: number): () => number {
  let state = seed >>> 0 || 0x9e3779b9;
  return (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
}

/** Exact integer split-penny allocation using BigInt largest-remainder method. Strictly conserves sum(parts) === total. */
export function allocateMinorUnits(totalMinor: number, weights: readonly number[]): readonly number[] | null {
  if (!isSafeNonNegativeInt(totalMinor) || weights.length === 0) return null;
  let weightSum = 0n;
  for (const w of weights) {
    if (!isSafePositiveInt(w)) return null;
    weightSum += BigInt(w);
  }
  const totalBig = BigInt(totalMinor);
  const quotas: { idx: number; base: bigint; rem: bigint }[] = [];
  let allocated = 0n;
  for (let i = 0; i < weights.length; i++) {
    const w = BigInt(weights[i] ?? 0);
    const [base, rem] = bigDivMod(totalBig * w, weightSum);
    quotas.push({ idx: i, base, rem });
    allocated += base;
  }
  let leftover = totalBig - allocated;
  const ranked = [...quotas].toSorted((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.idx - b.idx));
  const out = Array.from({ length: weights.length }, () => 0);
  for (const q of ranked) {
    const extra = leftover > 0n ? 1n : 0n;
    if (leftover > 0n) leftover -= 1n;
    out[q.idx] = Number(q.base + extra);
  }
  return out;
}

const canonicalTransfer = (req: TransferRequest): string =>
  JSON.stringify([req.fromAccount, req.toAccount, req.amountMinor, req.currency, req.captureId ?? '']);

const canonicalJournal = (req: JournalRequest): string =>
  JSON.stringify([req.id, req.lines.map((l) => [l.account, l.amountMinor, l.currency])]);

const canonicalRefund = (req: RefundRequest): string => JSON.stringify([req.captureId, req.amountMinor, req.currency]);

/** Reference clean double-entry integer-cent ledger that satisfies all adversarial money invariants. */
export function createReferenceMoneyLedger(
  initialBalances: Readonly<Record<string, Readonly<Record<string, number>>>>,
): AdversarialMoneyLedger {
  const balances = new Map<string, Map<string, bigint>>();
  for (const [currency, accounts] of Object.entries(initialBalances)) {
    const map = new Map<string, bigint>();
    for (const [acct, units] of Object.entries(accounts)) map.set(acct, BigInt(units));
    balances.set(currency, map);
  }

  const idempotency = new Map<string, string>();
  const captures = new Map<string, { fromAccount: string; toAccount: string; currency: string; captured: bigint; refunded: bigint }>();
  const journals: { readonly id: string; readonly lines: readonly JournalLineInput[] }[] = [];

  const getBal = (currency: string, account: string): bigint => balances.get(currency)?.get(account) ?? 0n;
  const setBal = (currency: string, account: string, value: bigint): void => {
    let cur = balances.get(currency);
    if (cur === undefined) {
      cur = new Map<string, bigint>();
      balances.set(currency, cur);
    }
    cur.set(account, value);
  };

  const checkIdem = (key: string, fingerprint: string): 'new' | 'replay' | 'hijack' => {
    const prior = idempotency.get(key);
    if (prior === undefined) return 'new';
    return prior === fingerprint ? 'replay' : 'hijack';
  };

  return {
    postTransfer(req: TransferRequest): LedgerOpResult {
      if (req.idempotencyKey === '' || req.fromAccount === '' || req.toAccount === '' || req.fromAccount === req.toAccount) {
        return { ok: false, error: 'invalid transfer metadata' };
      }
      if (!isSafePositiveInt(req.amountMinor) || minorDigits(req.currency) === null) {
        return { ok: false, error: 'invalid minor amount or currency' };
      }
      const fp = `tx:${canonicalTransfer(req)}`;
      const idem = checkIdem(req.idempotencyKey, fp);
      if (idem === 'replay') return { ok: true, replayed: true };
      if (idem === 'hijack') return { ok: false, error: 'idempotency payload mismatch' };

      const units = BigInt(req.amountMinor);
      const avail = getBal(req.currency, req.fromAccount);
      if (avail < units) return { ok: false, error: 'insufficient funds' };
      if (req.captureId !== undefined && captures.has(req.captureId)) return { ok: false, error: 'duplicate captureId' };

      setBal(req.currency, req.fromAccount, avail - units);
      setBal(req.currency, req.toAccount, getBal(req.currency, req.toAccount) + units);
      idempotency.set(req.idempotencyKey, fp);
      journals.push({
        id: `tx:${req.idempotencyKey}`,
        lines: [
          { account: req.fromAccount, amountMinor: -req.amountMinor, currency: req.currency },
          { account: req.toAccount, amountMinor: req.amountMinor, currency: req.currency },
        ],
      });
      if (req.captureId !== undefined) {
        captures.set(req.captureId, {
          fromAccount: req.fromAccount,
          toAccount: req.toAccount,
          currency: req.currency,
          captured: units,
          refunded: 0n,
        });
      }
      return { ok: true };
    },

    postJournal(req: JournalRequest): LedgerOpResult {
      if (req.id === '' || req.idempotencyKey === '' || req.lines.length < 2) {
        return { ok: false, error: 'invalid journal shape' };
      }
      const fp = `jn:${canonicalJournal(req)}`;
      const idem = checkIdem(req.idempotencyKey, fp);
      if (idem === 'replay') return { ok: true, replayed: true };
      if (idem === 'hijack') return { ok: false, error: 'idempotency payload mismatch' };

      const perCurrency = new Map<string, bigint>();
      const deltas = new Map<string, bigint>();
      for (const line of req.lines) {
        if (line.account === '' || !isSafeInt(line.amountMinor) || line.amountMinor === 0 || minorDigits(line.currency) === null) {
          return { ok: false, error: 'invalid journal line' };
        }
        const units = BigInt(line.amountMinor);
        perCurrency.set(line.currency, (perCurrency.get(line.currency) ?? 0n) + units);
        const key = `${line.currency}::${line.account}`;
        deltas.set(key, (deltas.get(key) ?? 0n) + units);
      }
      for (const sum of perCurrency.values()) {
        if (sum !== 0n) return { ok: false, error: 'unbalanced journal entry' };
      }
      for (const [key, delta] of deltas.entries()) {
        const [currency = '', account = ''] = key.split('::');
        if (getBal(currency, account) + delta < 0n) return { ok: false, error: 'insufficient funds for journal' };
      }
      for (const [key, delta] of deltas.entries()) {
        const [currency = '', account = ''] = key.split('::');
        setBal(currency, account, getBal(currency, account) + delta);
      }
      idempotency.set(req.idempotencyKey, fp);
      journals.push({ id: req.id, lines: req.lines });
      return { ok: true };
    },

    refundCapture(req: RefundRequest): LedgerOpResult {
      if (req.idempotencyKey === '' || req.captureId === '' || !isSafePositiveInt(req.amountMinor) || minorDigits(req.currency) === null) {
        return { ok: false, error: 'invalid refund request' };
      }
      const fp = `rf:${canonicalRefund(req)}`;
      const idem = checkIdem(req.idempotencyKey, fp);
      if (idem === 'replay') return { ok: true, replayed: true };
      if (idem === 'hijack') return { ok: false, error: 'idempotency payload mismatch' };

      const cap = captures.get(req.captureId);
      if (cap === undefined || cap.currency !== req.currency) return { ok: false, error: 'unknown capture or currency mismatch' };
      const units = BigInt(req.amountMinor);
      if (cap.refunded + units > cap.captured) return { ok: false, error: 'refund exceeds original capture' };
      if (getBal(req.currency, cap.toAccount) < units) return { ok: false, error: 'merchant balance insufficient' };

      cap.refunded += units;
      setBal(req.currency, cap.toAccount, getBal(req.currency, cap.toAccount) - units);
      setBal(req.currency, cap.fromAccount, getBal(req.currency, cap.fromAccount) + units);
      idempotency.set(req.idempotencyKey, fp);
      journals.push({
        id: `rf:${req.idempotencyKey}`,
        lines: [
          { account: cap.toAccount, amountMinor: -req.amountMinor, currency: req.currency },
          { account: cap.fromAccount, amountMinor: req.amountMinor, currency: req.currency },
        ],
      });
      return { ok: true };
    },

    convertFx(req: FxConvertRequest): FxConvertResult {
      if (!isSafePositiveInt(req.fromMinor) || minorDigits(req.fromCurrency) === null || minorDigits(req.toCurrency) === null) {
        return { ok: false, error: 'invalid fx request' };
      }
      const quote: FxQuote = {
        id: req.idempotencyKey,
        base: req.fromCurrency,
        quote: req.toCurrency,
        rate: req.rateText,
        asOfMs: 0,
        source: 'harness',
      };
      const exact = convertMinor({ amountMinor: req.fromMinor, currency: req.fromCurrency }, req.toCurrency, quote);
      if (exact === null || exact > BigInt(Number.MAX_SAFE_INTEGER)) return { ok: false, error: 'conversion out of range' };
      return { ok: true, toMinor: Number(exact) };
    },

    allocateSplit(totalMinor: number, weights: readonly number[], currency: string): SplitResult {
      if (minorDigits(currency) === null) return { ok: false, error: 'invalid currency' };
      const parts = allocateMinorUnits(totalMinor, weights);
      return parts === null ? { ok: false, error: 'invalid split inputs' } : { ok: true, parts };
    },

    snapshot(): LedgerSnapshot {
      const out: Record<string, Record<string, bigint>> = {};
      for (const [cur, accts] of balances.entries()) {
        const rec: Record<string, bigint> = {};
        for (const [acct, val] of accts.entries()) rec[acct] = val;
        out[cur] = rec;
      }
      return { balances: out, journals: [...journals] };
    },
  };
}

function currencyTotals(snap: LedgerSnapshot): Map<string, bigint> {
  const totals = new Map<string, bigint>();
  for (const [cur, accts] of Object.entries(snap.balances)) {
    let sum = 0n;
    for (const val of Object.values(accts)) sum += val;
    totals.set(cur, sum);
  }
  return totals;
}

interface ProbeContext {
  readonly ledger: AdversarialMoneyLedger;
  readonly runTag: string;
  readonly primaryCur: string;
  readonly alice: string;
  readonly bob: string;
  readonly merchant: string;
}

function runTargetedProbes(ctx: ProbeContext, findings: Finding[]): number {
  const { ledger, runTag, primaryCur, alice, bob, merchant } = ctx;
  let ops = 0;

  // 1. Invalid amounts probe: negative, zero, NaN, Infinity, unsafe integer, non-integer fraction.
  const fractionProbe = Number.parseFloat('10.25');
  const unsafeProbe = Number.MAX_SAFE_INTEGER + 2;
  const invalidCases: readonly (readonly [string, number])[] = [
    ['negative', -100],
    ['zero', 0],
    ['nan', Number.NaN],
    ['infinity', Number.POSITIVE_INFINITY],
    ['unsafe-int', unsafeProbe],
    ['fraction', fractionProbe],
  ];
  for (const [label, badUnits] of invalidCases) {
    ops++;
    const res = ledger.postTransfer({
      idempotencyKey: `${runTag}:invalid-${label}`,
      fromAccount: alice,
      toAccount: bob,
      amountMinor: badUnits,
      currency: primaryCur,
    });
    if (res.ok) {
      findings.push(
        finding(
          'money-harness/invalid-amount-accepted',
          `invalid.${label}`,
          `ledger accepted invalid transfer amount (${label}: ${String(badUnits)})`,
          'Reject any non-integer, zero, negative, NaN, Infinity, or unsafe integer minor-unit amount.',
        ),
      );
    }
  }

  // 2. Unbalanced journal entry probe.
  ops++;
  const unbalanced = ledger.postJournal({
    id: `${runTag}:unbalanced-1`,
    idempotencyKey: `${runTag}:unbalanced-key-1`,
    lines: [
      { account: alice, amountMinor: -500, currency: primaryCur },
      { account: bob, amountMinor: 501, currency: primaryCur },
    ],
  });
  if (unbalanced.ok) {
    findings.push(
      finding(
        'money-harness/unbalanced-journal',
        'journal.unbalanced',
        'ledger accepted an unbalanced journal entry where sum(debits) !== sum(credits)',
        'Enforce sum(lines) === 0n per currency before committing any journal entry.',
      ),
    );
  }

  // 3. Idempotency replay & payload hijack probe.
  const beforeIdem = ledger.snapshot().balances[primaryCur]?.[alice] ?? 0n;
  const idemKey = `${runTag}:idem-tx-1`;
  const captureId = `${runTag}:cap-1`;
  ops += 3;
  const firstTx = ledger.postTransfer({
    idempotencyKey: idemKey,
    fromAccount: alice,
    toAccount: merchant,
    amountMinor: 1_000,
    currency: primaryCur,
    captureId,
  });
  const replaySame = ledger.postTransfer({
    idempotencyKey: idemKey,
    fromAccount: alice,
    toAccount: merchant,
    amountMinor: 1_000,
    currency: primaryCur,
    captureId,
  });
  const afterReplay = ledger.snapshot().balances[primaryCur]?.[alice] ?? 0n;
  if (firstTx.ok && replaySame.ok && beforeIdem - afterReplay !== 1_000n) {
    findings.push(
      finding(
        'money-harness/idempotency-double-apply',
        'idempotency.replay',
        `exact idempotency replay moved ${beforeIdem - afterReplay} minor units instead of 1000`,
        'Return the cached result on exact idempotency replay without re-posting balances.',
      ),
    );
  }
  const hijack = ledger.postTransfer({
    idempotencyKey: idemKey,
    fromAccount: alice,
    toAccount: bob,
    amountMinor: 5_000,
    currency: primaryCur,
  });
  if (hijack.ok) {
    findings.push(
      finding(
        'money-harness/idempotency-payload-hijack',
        'idempotency.hijack',
        'ledger accepted a duplicate idempotencyKey with a mutated payload',
        'Fingerprint canonical payload fields and reject conflicting replays on the same idempotencyKey.',
      ),
    );
  }

  // 4. Partial refunds exceeding original capture probe.
  if (firstTx.ok) {
    ops += 2;
    const r1 = ledger.refundCapture({
      idempotencyKey: `${runTag}:ref-1`,
      captureId,
      amountMinor: 600,
      currency: primaryCur,
    });
    const r2 = ledger.refundCapture({
      idempotencyKey: `${runTag}:ref-2`,
      captureId,
      amountMinor: 401,
      currency: primaryCur,
    });
    if (r1.ok && r2.ok) {
      findings.push(
        finding(
          'money-harness/over-refund',
          'refund.exceeds-capture',
          'cumulative partial refunds (600 + 401 = 1001) exceeded original capture (1000)',
          'Track cumulative refunded minor units per captureId and reject once refunded + next > captured.',
        ),
      );
    }
  }

  // 5. Concurrent double-spend race probe: drain remaining balance via two competing transfers.
  const aliceNow = ledger.snapshot().balances[primaryCur]?.[alice] ?? 0n;
  if (aliceNow >= 2n) {
    const raceChunk = Number(aliceNow > 2_000n ? aliceNow - 1n : aliceNow);
    ops += 2;
    const race1 = ledger.postTransfer({
      idempotencyKey: `${runTag}:race-1`,
      fromAccount: alice,
      toAccount: bob,
      amountMinor: raceChunk,
      currency: primaryCur,
    });
    const race2 = ledger.postTransfer({
      idempotencyKey: `${runTag}:race-2`,
      fromAccount: alice,
      toAccount: merchant,
      amountMinor: raceChunk,
      currency: primaryCur,
    });
    const aliceAfterRace = ledger.snapshot().balances[primaryCur]?.[alice] ?? 0n;
    if ((race1.ok && race2.ok) || aliceAfterRace < 0n) {
      findings.push(
        finding(
          'money-harness/double-spend',
          'race.double-spend',
          `competing transfers both succeeded or drove ${alice} negative (${aliceAfterRace})`,
          'Serialize or atomically guard debit checks so available balance never goes negative.',
        ),
      );
    }
    if (race1.ok && aliceAfterRace < aliceNow) {
      ledger.postTransfer({
        idempotencyKey: `${runTag}:race-restore`,
        fromAccount: bob,
        toAccount: alice,
        amountMinor: raceChunk,
        currency: primaryCur,
      });
    }
  }

  // 6. Multi-currency FX penny-shaving oracle probe.
  const fxProbes: readonly (readonly [number, string, string, string])[] = [
    [100, 'EUR', 'USD', '1.0842'],
    [1, 'EUR', 'USD', '0.5'],
    [3, 'EUR', 'USD', '0.5'],
    [999, 'USD', 'VND', '25345.5'],
    [10_001, 'EUR', 'JPY', '163.45'],
  ];
  for (const [idx, [fromMinor, fromCur, toCur, rateText]] of fxProbes.entries()) {
    ops++;
    const got = ledger.convertFx({
      idempotencyKey: `adv-fx-${idx}`,
      fromMinor,
      fromCurrency: fromCur,
      toCurrency: toCur,
      rateText,
    });
    const expected = convertMinor(
      { amountMinor: fromMinor, currency: fromCur },
      toCur,
      { id: 'oracle', base: fromCur, quote: toCur, rate: rateText, asOfMs: 0, source: 'oracle' },
    );
    if (!got.ok || got.toMinor === undefined || !isSafeInt(got.toMinor) || BigInt(got.toMinor) !== expected) {
      findings.push(
        finding(
          'money-harness/fx-penny-shave',
          `fx.probe[${idx}]`,
          `FX conversion ${fromMinor} ${fromCur}->${toCur} @ ${rateText} returned ${String(got.toMinor)} instead of ${String(expected)}`,
          'Compute FX in exact BigInt minor units and round once half-to-even.',
        ),
      );
    }
  }

  // 7. Split-penny conservation probe.
  const splitCases: readonly (readonly [number, readonly number[]])[] = [
    [100, [1, 1, 1]],
    [1, [1, 1, 1]],
    [10_001, [3, 7, 11]],
    [999_999, [13, 17, 19, 23]],
  ];
  for (const [idx, [totalUnits, weights]] of splitCases.entries()) {
    ops++;
    const res = ledger.allocateSplit(totalUnits, weights, primaryCur);
    const parts = res.parts ?? [];
    const allWhole = parts.length === weights.length && parts.every((p) => isSafeNonNegativeInt(p));
    const sum = allWhole ? parts.reduce((acc, p) => acc + BigInt(p), 0n) : -1n;
    if (!res.ok || !allWhole || sum !== BigInt(totalUnits)) {
      findings.push(
        finding(
          'money-harness/split-conservation-breach',
          `split.probe[${idx}]`,
          `split of ${totalUnits} across [${weights.join(',')}] summed to ${sum} (parts=${JSON.stringify(parts)})`,
          'Use largest-remainder integer allocation so sum(parts) === totalMinor with zero penny loss.',
        ),
      );
    }
  }
  return ops;
}

function runSeedStress(ctx: ProbeContext, seeds: readonly number[], opsPerSeed: number, findings: Finding[]): number {
  const { ledger, primaryCur, alice, bob, merchant } = ctx;
  const activeAccounts = [alice, bob, merchant];
  let ops = 0;

  for (const seed of seeds) {
    const next = makeRng(seed);
    for (let step = 0; step < opsPerSeed; step++) {
      ops++;
      const op = next() % 5;
      const fromIdx = next() % activeAccounts.length;
      const toIdx = (fromIdx + 1 + (next() % (activeAccounts.length - 1))) % activeAccounts.length;
      const fromAcct = activeAccounts[fromIdx] ?? alice;
      const toAcct = activeAccounts[toIdx] ?? bob;
      const units = (next() % 500) + 1;
      const key = `seed-${seed}-op-${step}`;

      if (op === 0 || op === 1) {
        ledger.postTransfer({
          idempotencyKey: key,
          fromAccount: fromAcct,
          toAccount: toAcct,
          amountMinor: units,
          currency: primaryCur,
          ...(op === 0 ? { captureId: `cap-${seed}-${step}` } : {}),
        });
        if (op === 0 && step % 7 === 0) {
          ledger.refundCapture({
            idempotencyKey: `ref-${key}`,
            captureId: `cap-${seed}-${step}`,
            amountMinor: Math.max(1, units - 1),
            currency: primaryCur,
          });
        }
      } else if (op === 2) {
        const res = ledger.allocateSplit(units, [1, 2, 3], primaryCur);
        const parts = res.parts ?? [];
        const sum = parts.every(isSafeNonNegativeInt) ? parts.reduce((acc, p) => acc + BigInt(p), 0n) : -1n;
        if (!res.ok || sum !== BigInt(units)) {
          findings.push(
            finding(
              'money-harness/split-conservation-breach',
              `seed[${seed}].step[${step}]`,
              `randomized split of ${units} did not conserve total (sum=${sum})`,
              'Ensure split allocation conserves exact minor units for every input.',
            ),
          );
          break;
        }
      } else if (op === 3) {
        ledger.postJournal({
          id: `jn-${key}`,
          idempotencyKey: key,
          lines: [
            { account: fromAcct, amountMinor: -units, currency: primaryCur },
            { account: toAcct, amountMinor: units, currency: primaryCur },
          ],
        });
      } else {
        const fx = ledger.convertFx({
          idempotencyKey: `fx-${key}`,
          fromMinor: units,
          fromCurrency: 'EUR',
          toCurrency: 'USD',
          rateText: '1.0842',
        });
        const expected = convertMinor(
          { amountMinor: units, currency: 'EUR' },
          'USD',
          { id: 'oracle', base: 'EUR', quote: 'USD', rate: '1.0842', asOfMs: 0, source: 'oracle' },
        );
        if (!fx.ok || fx.toMinor === undefined || BigInt(fx.toMinor) !== expected) {
          findings.push(
            finding(
              'money-harness/fx-penny-shave',
              `seed[${seed}].step[${step}]`,
              `randomized FX for ${units} EUR drifted from exact oracle (${String(fx.toMinor)} !== ${String(expected)})`,
              'Use exact BigInt half-to-even rounding for all FX conversions.',
            ),
          );
          break;
        }
      }
    }
  }
  return ops;
}

function verifyFinalInvariants(
  ledger: AdversarialMoneyLedger,
  initialTotals: ReadonlyMap<string, bigint>,
  findings: Finding[],
): void {
  const finalSnap = ledger.snapshot();
  const finalTotals = currencyTotals(finalSnap);
  for (const [cur, startTotal] of initialTotals.entries()) {
    const endTotal = finalTotals.get(cur) ?? 0n;
    if (endTotal !== startTotal) {
      findings.push(
        finding(
          'money-harness/conservation-breach',
          `conservation.${cur}`,
          `total ${cur} supply drifted from ${startTotal} to ${endTotal} (delta=${endTotal - startTotal})`,
          'Every debit must equal its matching credit so total money supply is strictly conserved.',
        ),
      );
    }
  }
  for (const [cur, accts] of Object.entries(finalSnap.balances)) {
    for (const [acct, bal] of Object.entries(accts)) {
      if (bal < 0n) {
        findings.push(
          finding(
            'money-harness/double-spend',
            `balance.${cur}.${acct}`,
            `account ${acct} ended with negative ${cur} balance (${bal})`,
            'Enforce non-negative spendable balances before committing debits.',
          ),
        );
      }
    }
  }
  for (const [idx, jn] of finalSnap.journals.entries()) {
    const byCur = new Map<string, bigint>();
    for (const line of jn.lines) {
      if (!isSafeInt(line.amountMinor)) continue;
      byCur.set(line.currency, (byCur.get(line.currency) ?? 0n) + BigInt(line.amountMinor));
    }
    for (const [cur, net] of byCur.entries()) {
      if (net !== 0n) {
        findings.push(
          finding(
            'money-harness/unbalanced-journal',
            `journals[${idx}].${cur}`,
            `committed journal ${jn.id} is unbalanced in ${cur} by ${net}`,
            'Reject unbalanced journal entries before committing them.',
          ),
        );
      }
    }
  }
}

/** Runs deterministic multi-seed adversarial invariant attacks against a money ledger. */
export function runAdversarialMoneyHarness(ledger: AdversarialMoneyLedger, options: HarnessOptions = {}): HarnessReport {
  const seeds = options.seeds ?? DEFAULT_SEEDS;
  const opsPerSeed = options.opsPerSeed ?? DEFAULT_OPS_PER_SEED;
  const findings: Finding[] = [];

  if (seeds.length === 0 || !isSafePositiveInt(opsPerSeed)) {
    return {
      schema: MONEY_HARNESS_SCHEMA,
      ok: false,
      seedsRun: seeds,
      totalOps: 0,
      findings: [
        finding(
          'money-harness/bad-config',
          'harness',
          'seeds must be non-empty and opsPerSeed must be a positive integer',
          'Provide at least one seed and opsPerSeed >= 1.',
        ),
      ],
    };
  }

  const initialSnap = ledger.snapshot();
  const initialTotals = currencyTotals(initialSnap);
  const currencies = Object.keys(initialSnap.balances);
  const primaryCur = currencies[0] ?? 'USD';
  const accounts = Object.keys(initialSnap.balances[primaryCur] ?? {});
  const ctx: ProbeContext = {
    ledger,
    runTag: `adv-${seeds[0] ?? 0}-${opsPerSeed}`,
    primaryCur,
    alice: accounts[0] ?? 'alice',
    bob: accounts[1] ?? 'bob',
    merchant: accounts[2] ?? 'merchant',
  };

  let totalOps = runTargetedProbes(ctx, findings);
  totalOps += runSeedStress(ctx, seeds, opsPerSeed, findings);
  verifyFinalInvariants(ledger, initialTotals, findings);

  return {
    schema: MONEY_HARNESS_SCHEMA,
    ok: findings.length === 0,
    seedsRun: seeds,
    totalOps,
    findings,
  };
}

function parseMaxIdiotIndexMilli(policy: IdiotIndexPolicy): number | null {
  if (policy.maxIdiotIndexMilli !== undefined) {
    return isSafePositiveInt(policy.maxIdiotIndexMilli) ? policy.maxIdiotIndexMilli : null;
  }
  if (policy.maxIdiotIndex !== undefined) {
    const m = DECIMAL_TEXT.exec(policy.maxIdiotIndex);
    if (m === null) return null;
    const whole = BigInt(m[1] ?? '0');
    const frac = (m[2] ?? '').padEnd(3, '0').slice(0, 3);
    const milli = whole * 1_000n + BigInt(frac);
    return milli > 0n && milli <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(milli) : null;
  }
  return null;
}

function formatMilliRatio(milli: bigint): string {
  const neg = milli < 0n;
  const abs = neg ? -milli : milli;
  const [whole, frac] = bigDivMod(abs, 1_000n);
  return `${neg ? '-' : ''}${whole}.${String(frac).padStart(3, '0')}`;
}

/**
 * Idiot-Index & SEC-grade Margin-Floor Gate:
 * idiotIndex = totalDeliveredCostMinor / rawComputeFloorMinor (computed in exact BigInt thousandths).
 * Fails closed on zero/phantom floor, unattributed cost lines, below-physics cost, Idiot-Index breach, or margin-floor breach.
 */
export function evaluateIdiotIndex(input: IdiotIndexInput): IdiotIndexReport {
  const findings: Finding[] = [];
  const baseFail = (list: readonly Finding[]): IdiotIndexReport => ({
    schema: MONEY_HARNESS_SCHEMA,
    ok: false,
    sku: input.sku,
    currency: input.currency,
    revenueMinor: input.revenueMinor,
    rawComputeFloorMinor: input.rawComputeFloorMinor,
    totalDeliveredCostMinor: 0,
    grossProfitMinor: 0,
    grossMarginBps: 0,
    idiotIndexMilli: 0,
    idiotIndexRatio: '0.000',
    findings: list,
  });

  if (typeof input.sku !== 'string' || input.sku.trim() === '') {
    findings.push(finding('idiot-index/invalid-input', 'sku', 'sku must be a non-empty string', 'Name the product or service SKU.'));
  }
  if (typeof input.currency !== 'string' || minorDigits(input.currency) === null) {
    findings.push(
      finding('idiot-index/invalid-input', 'currency', `${input.currency} is not an ISO 4217 code`, 'Provide an ISO 4217 currency.'),
    );
  }
  if (!isSafePositiveInt(input.revenueMinor)) {
    findings.push(
      finding('idiot-index/invalid-input', 'revenueMinor', 'revenueMinor must be a positive whole minor-unit integer', 'Pass integer minor units > 0.'),
    );
  }
  if (!isSafePositiveInt(input.rawComputeFloorMinor)) {
    findings.push(
      finding(
        'idiot-index/zero-floor',
        'rawComputeFloorMinor',
        'rawComputeFloorMinor must be a positive whole minor-unit integer (zero/missing physics floor is phantom)',
        'Measure and declare the raw compute/material cost floor in positive integer minor units.',
      ),
    );
  }

  const maxMilli = parseMaxIdiotIndexMilli(input.policy);
  if (maxMilli === null) {
    findings.push(
      finding(
        'idiot-index/invalid-input',
        'policy.maxIdiotIndex',
        'policy must define a positive maxIdiotIndexMilli integer or decimal maxIdiotIndex string',
        'Set maxIdiotIndexMilli (e.g. 2500 for 2.500x) or maxIdiotIndex ("2.500").',
      ),
    );
  }
  if (!isSafeInt(input.policy.minMarginBps) || input.policy.minMarginBps < 0 || input.policy.minMarginBps > 10_000) {
    findings.push(
      finding(
        'idiot-index/invalid-input',
        'policy.minMarginBps',
        'minMarginBps must be an integer between 0 and 10000',
        'Set minMarginBps in basis points (e.g. 7000 for 70.00%).',
      ),
    );
  }
  if (!Array.isArray(input.costLines) || input.costLines.length === 0) {
    findings.push(
      finding(
        'idiot-index/unattributed-cost',
        'costLines',
        'costLines is empty; unit economics cannot be verified without attributed delivered costs',
        'Provide every delivered cost line with category, integer amountMinor, and attributed: true.',
      ),
    );
  }

  let deliveredBig = 0n;
  for (const [i, line] of input.costLines.entries()) {
    const at = `costLines[${i}]`;
    if (typeof line.category !== 'string' || line.category.trim() === '' || line.attributed !== true) {
      findings.push(
        finding(
          'idiot-index/unattributed-cost',
          at,
          `cost line ${line.category || `#${i}`} is unattributed`,
          'Attribute every delivered cost line to an owner/category with attributed: true.',
        ),
      );
    }
    if (!isSafeNonNegativeInt(line.amountMinor)) {
      findings.push(
        finding(
          'idiot-index/invalid-input',
          at,
          `cost line ${line.category || `#${i}`} has invalid amountMinor (${String(line.amountMinor)})`,
          'Store non-negative whole minor units for every cost line.',
        ),
      );
    } else {
      deliveredBig += BigInt(line.amountMinor);
    }
  }

  if (findings.some((f) => f.rule === 'idiot-index/invalid-input' || f.rule === 'idiot-index/zero-floor')) {
    return baseFail(findings);
  }

  const revenueBig = BigInt(input.revenueMinor);
  const floorBig = BigInt(input.rawComputeFloorMinor);
  const profitBig = revenueBig - deliveredBig;
  const [marginBpsBig] = bigDivMod(profitBig * 10_000n, revenueBig);
  const [idiotMilliBig] = bigDivMod(deliveredBig * 1_000n, floorBig);

  if (deliveredBig < floorBig) {
    findings.push(
      finding(
        'idiot-index/below-physics-floor',
        'totalDeliveredCostMinor',
        `totalDeliveredCostMinor (${deliveredBig}) is below rawComputeFloorMinor (${floorBig})`,
        'Include the raw compute/material floor in costLines so delivered cost is >= raw physics floor.',
      ),
    );
  }

  if (maxMilli !== null && deliveredBig * 1_000n > floorBig * BigInt(maxMilli)) {
    findings.push(
      finding(
        'idiot-index/idiot-index-breach',
        'idiotIndex',
        `Idiot-Index ${formatMilliRatio(idiotMilliBig)}x exceeds ceiling ${formatMilliRatio(BigInt(maxMilli))}x`,
        'Eliminate overhead layers or re-architect delivery to bring delivered cost closer to the raw compute floor.',
      ),
    );
  }

  if (marginBpsBig < BigInt(input.policy.minMarginBps)) {
    findings.push(
      finding(
        'idiot-index/margin-floor-breach',
        'grossMarginBps',
        `gross margin ${marginBpsBig} bps is below floor ${input.policy.minMarginBps} bps`,
        'Lower unit delivery cost or reprice SKU to meet the configured gross margin floor.',
      ),
    );
  }

  return {
    schema: MONEY_HARNESS_SCHEMA,
    ok: findings.length === 0,
    sku: input.sku,
    currency: input.currency,
    revenueMinor: input.revenueMinor,
    rawComputeFloorMinor: input.rawComputeFloorMinor,
    totalDeliveredCostMinor: Number(deliveredBig),
    grossProfitMinor: Number(profitBig),
    grossMarginBps: Number(marginBpsBig),
    idiotIndexMilli: Number(idiotMilliBig),
    idiotIndexRatio: formatMilliRatio(idiotMilliBig),
    findings,
  };
}
