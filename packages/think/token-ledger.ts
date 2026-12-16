// Preserve monotonic daily usage, price by exact model ID and count only mature, unreverted changes on DEV.
import { isRecord, parseJson, unknownKeys } from '../contract/contract.api.ts';

export type LedgerErrorCode =
  | 'BAD_DAY'
  | 'BAD_FIELD'
  | 'FLOAT_MONEY'
  | 'DUPLICATE_ROW'
  | 'DAILY_REGRESSION'
  | 'FORCE_WITHOUT_REASON'
  | 'UNPRICED_MODEL'
  | 'RETIRED_MODEL'
  | 'STALE_PRICE_CARD'
  | 'BAD_PRICE_CARD'
  | 'BAD_CAP'
  | 'BAD_RECEIPT'
  | 'DUPLICATE_RECEIPT'
  | 'BAD_JSONL';

export class LedgerError extends Error {
  override readonly name = 'LedgerError';
  readonly code: LedgerErrorCode;
  constructor(code: LedgerErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

/** One day, machine, provider and model. `reasoning` is already inside `output` and is never added to `tokens`. */
export interface UsageRow {
  readonly day: string;
  readonly machine: string;
  readonly provider: string;
  readonly model: string;
  readonly input: number;
  readonly cachedInput: number;
  readonly cacheWrite: number;
  readonly output: number;
  readonly reasoning: number;
  /** Shadow cost as the telemetry source priced it, integer minor units (cents). Never a float. */
  readonly costMinor: number;
}

export interface LedgerRow extends UsageRow {
  readonly tokens: number;
}

/** Everything one machine reported for one day. Snapshots are cumulative: a later one covers the whole day again. */
export interface DaySnapshot {
  readonly day: string;
  readonly machine: string;
  readonly rows: readonly UsageRow[];
}

export interface Correction {
  readonly day: string;
  readonly machine: string;
  readonly fromTokens: number;
  readonly toTokens: number;
  readonly reason: string;
}

export interface TokenLedger {
  readonly rows: readonly LedgerRow[];
  readonly corrections: readonly Correction[];
}

export type AppendOutcome = 'new-day' | 'raised' | 'unchanged';

export interface AppendResult {
  readonly ledger: TokenLedger;
  readonly outcome: AppendOutcome;
}

export const EMPTY_LEDGER: TokenLedger = { rows: [], corrections: [] };

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const COUNT_FIELDS = ['input', 'cachedInput', 'cacheWrite', 'output', 'reasoning'] as const;
const ROW_KEYS: readonly string[] = ['day', 'machine', 'provider', 'model', ...COUNT_FIELDS, 'costMinor', 'tokens'];

export function isCalendarDay(day: string): boolean {
  const m = DAY_RE.exec(day);
  if (m === null) return false;
  const [, y = '', mo = '', d = ''] = m;
  const date = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  return date.getUTCFullYear() === Number(y) && date.getUTCMonth() === Number(mo) - 1 && date.getUTCDate() === Number(d);
}

function assertDay(day: string, where: string): void {
  if (!isCalendarDay(day)) throw new LedgerError('BAD_DAY', `${where}: ${JSON.stringify(day)} is not a YYYY-MM-DD calendar day`);
}

function assertCount(value: number, field: string, where: string): void {
  if (!Number.isFinite(value) || value < 0) throw new LedgerError('BAD_FIELD', `${where}: ${field} must be a non-negative number`);
  if (!Number.isSafeInteger(value)) throw new LedgerError('BAD_FIELD', `${where}: ${field} must be an integer count, got ${value}`);
}

function assertMinor(value: number, where: string): void {
  if (!Number.isFinite(value) || value < 0) throw new LedgerError('FLOAT_MONEY', `${where}: costMinor must be a non-negative integer`);
  if (!Number.isSafeInteger(value)) throw new LedgerError('FLOAT_MONEY', `${where}: costMinor ${value} is a float; money is integer minor units`);
}

function assertLabel(value: string, field: string, where: string): void {
  if (value.trim() === '') throw new LedgerError('BAD_FIELD', `${where}: ${field} must be a non-empty string`);
}

const rowKey = (r: { day: string; machine: string; provider: string; model: string }): string =>
  [r.day, r.machine, r.provider, r.model].join('\u0000');
const dayKey = (day: string, machine: string): string => `${machine}\u0000${day}`;
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function toLedgerRow(row: UsageRow, where: string): LedgerRow {
  assertDay(row.day, where);
  for (const label of ['machine', 'provider', 'model'] as const) assertLabel(row[label], label, where);
  for (const field of COUNT_FIELDS) assertCount(row[field], field, where);
  assertMinor(row.costMinor, where);
  if (row.reasoning > row.output) throw new LedgerError('BAD_FIELD', `${where}: reasoning ${row.reasoning} exceeds output ${row.output}`);
  const tokens = row.input + row.cachedInput + row.cacheWrite + row.output;
  assertCount(tokens, 'tokens', where);
  return { ...row, tokens };
}

const sumTokens = (rows: readonly LedgerRow[]): number => rows.reduce((sum, r) => sum + r.tokens, 0);
const sumCost = (rows: readonly LedgerRow[]): number => rows.reduce((sum, r) => sum + r.costMinor, 0);

/** Replace the whole machine-day only if tokens and cost are monotone, or record an explicit correction reason. */
export function appendDailyUsage(ledger: TokenLedger, snapshot: DaySnapshot, force?: { readonly reason: string }): AppendResult {
  assertDay(snapshot.day, 'snapshot');
  assertLabel(snapshot.machine, 'machine', 'snapshot');
  const fresh: LedgerRow[] = [];
  const seen = new Set<string>();
  for (const [index, row] of snapshot.rows.entries()) {
    const where = `snapshot row ${index}`;
    if (row.day !== snapshot.day || row.machine !== snapshot.machine) {
      throw new LedgerError('BAD_FIELD', `${where}: row belongs to ${row.machine} ${row.day}, not ${snapshot.machine} ${snapshot.day}`);
    }
    const checked = toLedgerRow(row, where);
    const key = rowKey(checked);
    if (seen.has(key)) throw new LedgerError('DUPLICATE_ROW', `${where}: ${checked.provider}/${checked.model} appears twice`);
    seen.add(key);
    fresh.push(checked);
  }
  const key = dayKey(snapshot.day, snapshot.machine);
  const kept = ledger.rows.filter((r) => dayKey(r.day, r.machine) === key);
  const others = ledger.rows.filter((r) => dayKey(r.day, r.machine) !== key);
  const [beforeTokens, afterTokens] = [sumTokens(kept), sumTokens(fresh)];
  const [beforeCost, afterCost] = [sumCost(kept), sumCost(fresh)];
  const lowered = kept.length > 0 && (afterTokens < beforeTokens || afterCost < beforeCost);
  let corrections = ledger.corrections;
  if (lowered) {
    if (force === undefined) {
      throw new LedgerError(
        'DAILY_REGRESSION',
        `${snapshot.machine} ${snapshot.day}: snapshot has ${afterTokens} tokens / ${afterCost} minor, recorded ${beforeTokens} / ${beforeCost}`,
      );
    }
    if (force.reason.trim() === '') throw new LedgerError('FORCE_WITHOUT_REASON', 'a forced lowering must say why the recorded day is wrong');
    const correction = { day: snapshot.day, machine: snapshot.machine, fromTokens: beforeTokens, toTokens: afterTokens, reason: force.reason };
    corrections = [...corrections, correction];
  }
  const outcome: AppendOutcome = kept.length === 0 ? 'new-day' : afterTokens === beforeTokens && afterCost === beforeCost ? 'unchanged' : 'raised';
  // Plain code-unit order, so every machine writes the same bytes and a mirror's diff shows only real changes.
  const rows = [...others, ...fresh].toSorted((a, b) => compareText(rowKey(a), rowKey(b)));
  return { ledger: { rows, corrections }, outcome };
}

// ---------- JSONL persistence: a line that cannot be read stops everything ----------

function readField(record: Record<string, unknown>, name: string, where: string): unknown {
  if (!(name in record)) throw new LedgerError('BAD_JSONL', `${where}: missing ${name}`);
  return record[name];
}

function text(record: Record<string, unknown>, name: string, where: string): string {
  const value = readField(record, name, where);
  if (typeof value !== 'string') throw new LedgerError('BAD_JSONL', `${where}: ${name} must be a string`);
  return value;
}

function num(record: Record<string, unknown>, name: string, where: string): number {
  const value = readField(record, name, where);
  if (typeof value !== 'number') throw new LedgerError('BAD_JSONL', `${where}: ${name} must be a number`);
  return value;
}

/** Parse a ledger file. Unknown keys (a float `costUsd` from an older writer) and a stored `tokens` that disagrees refuse. */
export function parseLedgerJsonl(body: string): TokenLedger {
  let ledger = EMPTY_LEDGER;
  const days = new Map<string, UsageRow[]>();
  for (const [index, line] of body.split('\n').entries()) {
    if (line.trim() === '') continue;
    const where = `line ${index + 1}`;
    let value: unknown;
    try {
      value = parseJson(line);
    } catch {
      throw new LedgerError('BAD_JSONL', `${where}: not JSON; repair the file or restore it from a mirror`);
    }
    if (!isRecord(value)) throw new LedgerError('BAD_JSONL', `${where}: not an object`);
    const extra = Object.keys(value).filter((k) => !ROW_KEYS.includes(k));
    if (extra.length > 0) throw new LedgerError(extra.includes('costUsd') ? 'FLOAT_MONEY' : 'BAD_JSONL', `${where}: unknown keys ${extra.join(',')}`);
    const row: UsageRow = {
      day: text(value, 'day', where),
      machine: text(value, 'machine', where),
      provider: text(value, 'provider', where),
      model: text(value, 'model', where),
      input: num(value, 'input', where),
      cachedInput: num(value, 'cachedInput', where),
      cacheWrite: num(value, 'cacheWrite', where),
      output: num(value, 'output', where),
      reasoning: num(value, 'reasoning', where),
      costMinor: num(value, 'costMinor', where),
    };
    const stored = num(value, 'tokens', where);
    const derived = toLedgerRow(row, where).tokens;
    if (stored !== derived) throw new LedgerError('BAD_JSONL', `${where}: tokens ${stored} disagrees with its parts ${derived}`);
    const key = dayKey(row.day, row.machine);
    days.set(key, [...(days.get(key) ?? []), row]);
  }
  for (const rows of days.values()) {
    const [first] = rows;
    if (first === undefined) continue;
    ledger = appendDailyUsage(ledger, { day: first.day, machine: first.machine, rows }).ledger;
  }
  return ledger;
}

export function renderLedgerJsonl(ledger: TokenLedger): string {
  const lines: string[] = [];
  for (const row of ledger.rows) {
    const ordered: Record<string, string | number> = {};
    for (const key of ROW_KEYS) ordered[key] = row[key as keyof LedgerRow];
    lines.push(JSON.stringify(ordered));
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

// ---------- Shadow pricing ----------

/** Integer minor units per one BILLION tokens, so list prices down to a thousandth of a cent per million stay integers. */
export interface ModelRate {
  readonly status: 'current' | 'retired';
  readonly input: number;
  readonly cachedInput: number;
  readonly cacheWrite: number;
  readonly output: number;
}

export interface PriceCard {
  readonly asOf: string;
  readonly currency: string;
  /** Exact model ids only. A model is never priced by substring or by falling back to another model's rate. */
  readonly models: Readonly<Record<string, ModelRate>>;
}

const PER_BILLION = 1_000_000_000n;

function assertCard(card: PriceCard, today: string, maxCardAgeDays: number): void {
  assertDay(today, 'today');
  if (!isCalendarDay(card.asOf)) throw new LedgerError('BAD_PRICE_CARD', `asOf ${JSON.stringify(card.asOf)} is not a calendar day`);
  if (card.currency.trim() === '') throw new LedgerError('BAD_PRICE_CARD', 'currency is empty');
  const ageDays = (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${card.asOf}T00:00:00Z`)) / 86_400_000;
  if (ageDays < 0) throw new LedgerError('BAD_PRICE_CARD', `asOf ${card.asOf} is after today ${today}`);
  if (ageDays > maxCardAgeDays) {
    throw new LedgerError('STALE_PRICE_CARD', `price card is ${ageDays} days old (max ${maxCardAgeDays}); re-read the list prices`);
  }
  for (const [model, rate] of Object.entries(card.models)) {
    for (const part of ['input', 'cachedInput', 'cacheWrite', 'output'] as const) {
      if (!Number.isSafeInteger(rate[part]) || rate[part] < 0) {
        throw new LedgerError('FLOAT_MONEY', `price card ${model}.${part} must be integer minor units per billion tokens`);
      }
    }
  }
}

function rateFor(card: PriceCard, model: string): ModelRate {
  const rate = Object.hasOwn(card.models, model) ? card.models[model] : undefined;
  if (rate === undefined) throw new LedgerError('UNPRICED_MODEL', `${JSON.stringify(model)} is not on the price card (exact id match only)`);
  if (rate.status === 'retired') throw new LedgerError('RETIRED_MODEL', `${JSON.stringify(model)} is retired; route to a current model or reprice`);
  return rate;
}

/** Shadow cost of one row at list rates, rounded half-up once per row, in integer minor units. */
export function shadowCostMinor(row: LedgerRow, card: PriceCard): number {
  const rate = rateFor(card, row.model);
  const scaled =
    BigInt(row.input) * BigInt(rate.input) +
    BigInt(row.cachedInput) * BigInt(rate.cachedInput) +
    BigInt(row.cacheWrite) * BigInt(rate.cacheWrite) +
    BigInt(row.output) * BigInt(rate.output);
  const minor = (scaled + PER_BILLION / 2n) / PER_BILLION;
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) throw new LedgerError('BAD_FIELD', `shadow cost of ${row.model} overflows a safe integer`);
  return Number(minor);
}

export interface Window {
  readonly from: string;
  readonly to: string;
}

const inWindow = (day: string, w: Window): boolean => day >= w.from && day <= w.to;

export interface UtilisationOptions {
  readonly card: PriceCard;
  readonly today: string;
  readonly window: Window;
  /** What the subscription actually costs for the window, integer minor units. */
  readonly subscriptionMinor: number;
  readonly maxCardAgeDays?: number;
  /** Below this share of the seat's cap the seat is WASTE. Basis points; default 1000 (10%). */
  readonly wasteFloorBps?: number;
}

export interface UtilisationReport {
  readonly schema: 'siso.token-utilisation/1';
  readonly window: Window;
  readonly usedTokens: number;
  readonly capTokens: number;
  /** used / cap in basis points, rounded down: 0.4% is 40. */
  readonly utilisationBps: number;
  readonly shadowCostMinor: number;
  readonly sourceCostMinor: number;
  /** Shadow cost minus what the telemetry source priced: non-zero means the source runs on a different rate card. */
  readonly priceDriftMinor: number;
  readonly subscriptionMinor: number;
  /** Shadow cost / subscription in basis points: 10000 means the seat paid for itself at list rates. */
  readonly leverageBps: number | null;
  readonly verdict: 'WASTE' | 'HEALTHY' | 'OVER_CAP';
  readonly byModel: Readonly<Record<string, { readonly tokens: number; readonly shadowCostMinor: number }>>;
}

function windowRows(ledger: TokenLedger, w: Window): LedgerRow[] {
  assertDay(w.from, 'window.from');
  assertDay(w.to, 'window.to');
  if (w.from > w.to) throw new LedgerError('BAD_DAY', `window ${w.from}..${w.to} is backwards`);
  return ledger.rows.filter((r) => inWindow(r.day, w));
}

/** Compare observed usage with seat capacity and calculate shadow cost at current exact-ID rates. */
export function computeUtilisation(ledger: TokenLedger, seatCapTokens: number, options: UtilisationOptions): UtilisationReport {
  if (!Number.isSafeInteger(seatCapTokens) || seatCapTokens <= 0) throw new LedgerError('BAD_CAP', 'seatCapTokens must be a positive integer');
  assertMinor(options.subscriptionMinor, 'subscriptionMinor');
  const floor = options.wasteFloorBps ?? 1000;
  if (!Number.isSafeInteger(floor) || floor < 0 || floor > 10_000) throw new LedgerError('BAD_CAP', 'wasteFloorBps must be 0..10000');
  assertCard(options.card, options.today, options.maxCardAgeDays ?? 45);
  const rows = windowRows(ledger, options.window);
  let usedTokens = 0;
  let shadow = 0;
  let source = 0;
  const byModel = new Map<string, { tokens: number; shadowCostMinor: number }>();
  for (const row of rows) {
    const cost = shadowCostMinor(row, options.card);
    usedTokens += row.tokens;
    shadow += cost;
    source += row.costMinor;
    const slot = byModel.get(row.model) ?? { tokens: 0, shadowCostMinor: 0 };
    byModel.set(row.model, { tokens: slot.tokens + row.tokens, shadowCostMinor: slot.shadowCostMinor + cost });
  }
  const utilisationBps = Number((BigInt(usedTokens) * 10_000n) / BigInt(seatCapTokens));
  const leverageBps = options.subscriptionMinor > 0 ? Number((BigInt(shadow) * 10_000n) / BigInt(options.subscriptionMinor)) : null;
  const verdict = usedTokens > seatCapTokens ? 'OVER_CAP' : utilisationBps < floor ? 'WASTE' : 'HEALTHY';
  return {
    schema: 'siso.token-utilisation/1',
    window: options.window,
    usedTokens,
    capTokens: seatCapTokens,
    utilisationBps,
    shadowCostMinor: shadow,
    sourceCostMinor: source,
    priceDriftMinor: shadow - source,
    subscriptionMinor: options.subscriptionMinor,
    leverageBps,
    verdict,
    byModel: Object.fromEntries([...byModel].toSorted((a, b) => compareText(a[0], b[0]))),
  };
}

// ---------- GQ-023 bridge: shadow cost per accepted change ----------

export interface ChangeReceipt {
  readonly id: string;
  readonly mergedDay: string;
  readonly merged: boolean;
  readonly reverted14d: boolean;
  readonly reachedDev: boolean;
}

export interface CostPerChangeOptions {
  readonly card: PriceCard;
  readonly today: string;
  readonly window: Window;
  readonly maxCardAgeDays?: number;
}

export interface CostPerChangeReport {
  readonly schema: 'siso.gq023-cost-bridge/1';
  readonly window: Window;
  readonly receipts: number;
  readonly acceptedChanges: number;
  readonly pendingChanges: number;
  readonly rejected: { readonly notMerged: number; readonly reverted: number; readonly notOnDev: number; readonly outsideWindow: number };
  readonly tokens: number;
  readonly shadowCostMinor: number;
  readonly costPerAcceptedChangeMinor: number | null;
  readonly tokensPerAcceptedChange: number | null;
  readonly exit: 0 | 2;
  readonly verdict: 'MEASURED' | 'UNMEASURABLE';
  readonly reasons: readonly string[];
}

/** An earlier observation cannot certify survival just because the file has aged. */
function changeState(r: ChangeReceipt, asOf: string) {
  if (r.merged !== true) return 'notMerged';
  if (r.reverted14d !== false) return 'reverted';
  if (r.reachedDev !== true) return 'notOnDev';
  return Date.parse(asOf) - Date.parse(r.mergedDay) >= 14 * 86_400_000 ? 'accepted' : 'pending';
}

const validId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id === id.trim();
export const isAccepted = (r: ChangeReceipt, asOf: string): boolean =>
  validId(r.id) && isCalendarDay(asOf) && isCalendarDay(r.mergedDay) && changeState(r, asOf) === 'accepted';

const receiptFields = ['id', 'mergedDay', 'merged', 'reverted14d', 'reachedDev'];
function readReceipts(value: unknown): ChangeReceipt[] {
  if (!Array.isArray(value)) throw new LedgerError('BAD_RECEIPT', 'receipts must be an array');
  const ids = new Set<string>();
  return value.map((item: unknown, index) => {
    if (!isRecord(item) || unknownKeys(item, receiptFields).length) throw new LedgerError('BAD_RECEIPT', `receipt ${index}: invalid shape`);
    const { id, mergedDay, merged, reverted14d, reachedDev } = item;
    if (!validId(id) || typeof mergedDay !== 'string' ||
        typeof merged !== 'boolean' || typeof reverted14d !== 'boolean' || typeof reachedDev !== 'boolean') {
      throw new LedgerError('BAD_RECEIPT', `receipt ${index}: expected a unique id, merge day and three boolean flags`);
    }
    assertDay(mergedDay, `receipt ${index}`);
    if (ids.has(id)) throw new LedgerError('DUPLICATE_RECEIPT', `receipt ${index}: duplicate change id`);
    ids.add(id);
    return { id, mergedDay, merged, reverted14d, reachedDev };
  });
}

export const parseChangeReceipts = (body: string): ChangeReceipt[] => readReceipts(parseJson(body));

export function tallyChanges(value: unknown, window: Window, asOf: string) {
  const receipts = readReceipts(value);
  const rejected = { notMerged: 0, reverted: 0, notOnDev: 0, outsideWindow: 0 };
  let acceptedChanges = 0, pendingChanges = 0;
  for (const r of receipts) {
    const state = inWindow(r.mergedDay, window) ? changeState(r, asOf) : 'outsideWindow';
    if (state === 'accepted') acceptedChanges += 1;
    else if (state === 'pending') pendingChanges += 1;
    else rejected[state] += 1;
  }
  return { receipts: receipts.length, acceptedChanges, pendingChanges, rejected };
}

export const divideHalfUp = (a: number, b: number): number => Number((BigInt(a) * 2n + BigInt(b)) / (BigInt(b) * 2n));

/** Missing priced usage or accepted receipts leaves cost unmeasurable. */
export function costPerAcceptedChange(
  ledger: TokenLedger,
  receipts: readonly ChangeReceipt[],
  options: CostPerChangeOptions,
): CostPerChangeReport {
  assertCard(options.card, options.today, options.maxCardAgeDays ?? 45);
  const rows = windowRows(ledger, options.window);
  if (options.window.to > options.today) throw new LedgerError('BAD_DAY', 'window ends after the observation day');
  const changes = tallyChanges(receipts, options.window, options.today);
  const accepted = changes.acceptedChanges;
  let tokens = 0;
  let shadow = 0;
  for (const row of rows) {
    tokens += row.tokens;
    shadow += shadowCostMinor(row, options.card);
  }
  const reasons: string[] = [];
  if (accepted === 0) reasons.push('zero mature changes (merged 14+ days ago, unreverted, on DEV) in the window: cost per change is undefined');
  if (tokens === 0) reasons.push('zero tokens in the window: usage telemetry is missing, not free');
  const measured = reasons.length === 0;
  return {
    schema: 'siso.gq023-cost-bridge/1',
    window: options.window,
    ...changes,
    tokens,
    shadowCostMinor: shadow,
    costPerAcceptedChangeMinor: measured ? divideHalfUp(shadow, accepted) : null,
    tokensPerAcceptedChange: measured ? divideHalfUp(tokens, accepted) : null,
    exit: measured ? 0 : 2,
    verdict: measured ? 'MEASURED' : 'UNMEASURABLE',
    reasons,
  };
}
