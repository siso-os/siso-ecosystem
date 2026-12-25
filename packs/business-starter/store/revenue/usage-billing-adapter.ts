// Reference OSS Adapter: `usage-billing` (getlago/lago AGPL-3.0 unmodified container service) with twin -> live switch.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findSecrets, isRecord, parseJson, redact } from '../../../../packages/contract/contract.api.ts';
import type { ActorContext, AdapterMode } from '../index.ts';

export type UsageBillingCapability = 'subscriptions.read' | 'subscriptions.write' | 'usage.ingest';
export type UsageBillingErrorCode =
  | 'DENIED'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'BAD_INPUT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'UNBALANCED_JOURNAL'
  | 'MISCONFIGURED'
  | 'UPSTREAM';
export type UsageBillingOutboxTopic = 'billing.invoice.finalized';
export type PlanInterval = 'monthly' | 'yearly';
export type SubscriptionStatus = 'active' | 'paused' | 'canceled';
export type InvoiceStatus = 'draft' | 'finalized';

export interface MinorMoney {
  readonly amountMinor: string;
  readonly currency: string;
}

export interface BillingPlan {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly interval: PlanInterval;
  readonly baseFee: MinorMoney;
  readonly billableMetricCode: string;
  readonly unitPrice: MinorMoney;
}

export interface CreatePlanInput {
  readonly code: string;
  readonly name: string;
  readonly interval: PlanInterval;
  readonly baseFee: MinorMoney;
  readonly billableMetricCode: string;
  readonly unitPrice: MinorMoney;
}

export interface CustomerBinding {
  readonly externalCustomerId: string;
  readonly contactRef: string;
  readonly name: string;
  readonly email: string;
  readonly currency: string;
}

export interface CrmContactCreatedEvent {
  readonly topic: 'crm.contact.created';
  readonly idempotencyKey: string;
  readonly payload: {
    readonly externalCustomerId: string;
    readonly contactRef: string;
    readonly name: string;
    readonly email: string;
    readonly currency: string;
  };
}

export interface Subscription {
  readonly id: string;
  readonly externalSubscriptionId: string;
  readonly externalCustomerId: string;
  readonly planCode: string;
  readonly currency: string;
  readonly status: SubscriptionStatus;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly canceledAt: string | null;
  readonly idempotencyKey: string;
}

export interface CreateSubscriptionInput {
  readonly externalSubscriptionId: string;
  readonly externalCustomerId: string;
  readonly planCode: string;
  readonly startedAt?: string;
  readonly idempotencyKey: string;
}

export interface UsageEvent {
  readonly transactionId: string;
  readonly externalSubscriptionId: string;
  readonly metricCode: string;
  readonly units: string;
  readonly timestamp: string;
}

export interface IngestUsageResult {
  readonly event: UsageEvent;
  readonly deduplicated: boolean;
}

export interface InvoiceLineItem {
  readonly kind: 'base_fee' | 'metered_usage';
  readonly description: string;
  readonly quantity: string;
  readonly unitPriceMinor: string;
  readonly amountMinor: string;
  readonly currency: string;
}

export interface LedgerJournalLine {
  readonly account: string;
  readonly debitMinor: string;
  readonly creditMinor: string;
}

export interface LedgerJournalEntry {
  readonly entryId: string;
  readonly currency: string;
  readonly wire: 'int-string+iso4217';
  readonly ledgerSync: 'post-journal';
  readonly referenceType: 'usage_billing.invoice';
  readonly referenceId: string;
  readonly totalDebitMinor: string;
  readonly totalCreditMinor: string;
  readonly lines: readonly LedgerJournalLine[];
}

export interface BillingInvoice {
  readonly id: string;
  readonly number: string;
  readonly externalSubscriptionId: string;
  readonly externalCustomerId: string;
  readonly planCode: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly status: InvoiceStatus;
  readonly currency: string;
  readonly baseAmountMinor: string;
  readonly meteredUnits: string;
  readonly meteredAmountMinor: string;
  readonly totalAmountMinor: string;
  readonly wire: 'int-string+iso4217';
  readonly ledgerSync: 'post-journal';
  readonly lineItems: readonly InvoiceLineItem[];
  readonly journal: LedgerJournalEntry | null;
  readonly finalizedAt: string | null;
  readonly idempotencyKey: string;
}

export interface GenerateInvoiceInput {
  readonly externalSubscriptionId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly idempotencyKey: string;
}

export interface UsageBillingOutboxEvent {
  readonly topic: UsageBillingOutboxTopic;
  readonly idempotencyKey: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface UsageBillingTwinFixture {
  readonly schema: 'siso.twin-fixture/1';
  readonly block: 'usage-billing';
  readonly version: string;
  readonly syntheticOnly: true;
  readonly upstream: string;
  readonly plans: readonly BillingPlan[];
  readonly customers: readonly CustomerBinding[];
  readonly subscriptions: readonly Subscription[];
  readonly usageEvents: readonly UsageEvent[];
  readonly invoices: readonly BillingInvoice[];
}

export interface UsageBillingAdapterConfig {
  readonly mode: AdapterMode;
  readonly liveBaseUrl?: string;
  readonly apiTokenEnv?: string;
  readonly fixturePath?: string;
  readonly requestTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => string;
  readonly onOutboxEvent?: (ev: UsageBillingOutboxEvent) => void;
}

export interface UsageBillingPort {
  listPlans(actor: ActorContext): Promise<readonly BillingPlan[]>;
  createPlan(actor: ActorContext, input: CreatePlanInput): Promise<BillingPlan>;
  registerCustomerFromEvent(actor: ActorContext, event: CrmContactCreatedEvent): Promise<CustomerBinding>;
  listSubscriptions(actor: ActorContext, externalCustomerId?: string): Promise<readonly Subscription[]>;
  createSubscription(actor: ActorContext, input: CreateSubscriptionInput): Promise<Subscription>;
  transitionSubscription(
    actor: ActorContext,
    externalSubscriptionId: string,
    nextStatus: SubscriptionStatus,
  ): Promise<Subscription>;
  listUsageEvents(actor: ActorContext, externalSubscriptionId?: string): Promise<readonly UsageEvent[]>;
  ingestUsageEvent(actor: ActorContext, input: UsageEvent): Promise<IngestUsageResult>;
  listInvoices(actor: ActorContext, externalSubscriptionId?: string): Promise<readonly BillingInvoice[]>;
  generateInvoice(actor: ActorContext, input: GenerateInvoiceInput): Promise<BillingInvoice>;
  finalizeInvoice(actor: ActorContext, invoiceId: string, idempotencyKey: string): Promise<BillingInvoice>;
}

export class UsageBillingError extends Error {
  readonly code: UsageBillingErrorCode;
  constructor(code: UsageBillingErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'UsageBillingError';
    this.code = code;
  }
}

export const DEFAULT_USAGE_BILLING_FIXTURE_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'twins', 'usage-billing', 'fixture.json',
);

export const KNOWN_ISO4217_CURRENCIES: ReadonlySet<string> = new Set([
  'USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'CHF', 'SGD', 'VND', 'BRL', 'MXN', 'INR',
  'NZD', 'SEK', 'NOK', 'DKK', 'PLN', 'HKD', 'KRW', 'CNY', 'ZAR', 'AED', 'SAR', 'TRY',
]);

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_TWIN_NOW = '2026-12-25T09:00:00Z';
const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const INT_STR_RE = /^[0-9]+$/;
const ISO4217_RE = /^[A-Z]{3}$/;
const ACCOUNT_RE = /^[a-z][a-z0-9:_-]{0,63}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UTC_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/;

const ALLOWED_TRANSITIONS: Readonly<Record<SubscriptionStatus, readonly SubscriptionStatus[]>> = {
  active: ['paused', 'canceled'],
  paused: ['active', 'canceled'],
  canceled: [],
};

function requireCap(actor: ActorContext, cap: UsageBillingCapability): void {
  if (!actor.capabilities.includes(cap)) {
    throw new UsageBillingError('DENIED', `seat "${actor.seatId}" lacks required capability "${cap}".`);
  }
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new UsageBillingError('BAD_INPUT', `${label} must be a non-empty string.`);
  }
  return value.trim();
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    throw new UsageBillingError('BAD_INPUT', `${label} must be 1..128 chars of [A-Za-z0-9._:-].`);
  }
  return value;
}

function requireUnsignedInt(value: unknown, label: string, positive: boolean): string {
  if (typeof value !== 'string' || !INT_STR_RE.test(value)) {
    throw new UsageBillingError('BAD_INPUT', `${label} must be an unsigned integer string (no floats).`);
  }
  const parsed = BigInt(value);
  if (positive && parsed <= 0n) {
    throw new UsageBillingError('BAD_INPUT', `${label} must be strictly greater than zero.`);
  }
  return parsed.toString();
}

function requireCurrency(value: unknown, label: string): string {
  if (typeof value !== 'string' || !ISO4217_RE.test(value)) {
    throw new UsageBillingError('BAD_INPUT', `${label} must be a 3-letter uppercase ISO-4217 code.`);
  }
  if (!KNOWN_ISO4217_CURRENCIES.has(value)) {
    throw new UsageBillingError('BAD_INPUT', `${label} "${value}" is not a supported ISO-4217 currency.`);
  }
  return value;
}

function requireEmail(value: unknown, label: string): string {
  const text = requireText(value, label);
  if (!EMAIL_RE.test(text)) {
    throw new UsageBillingError('BAD_INPUT', `${label} must be a valid email address.`);
  }
  return text;
}

function parseUtcMs(value: unknown, label: string): { readonly iso: string; readonly ms: number } {
  if (typeof value !== 'string') {
    throw new UsageBillingError('BAD_INPUT', `${label} must be a UTC ISO-8601 string.`);
  }
  const match = UTC_ISO_RE.exec(value);
  if (match === null) {
    throw new UsageBillingError('BAD_INPUT', `${label} must match YYYY-MM-DDTHH:MM:SS(.sss)?Z.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const milli = match[7] === undefined ? 0 : Number(match[7]);
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, milli);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() + 1 !== month
    || check.getUTCDate() !== day
    || check.getUTCHours() !== hour
    || check.getUTCMinutes() !== minute
    || check.getUTCSeconds() !== second
    || check.getUTCMilliseconds() !== milli
  ) {
    throw new UsageBillingError('BAD_INPUT', `${label} is not a valid calendar UTC timestamp.`);
  }
  return { iso: value, ms };
}

function parsePeriod(
  periodStart: unknown,
  periodEnd: unknown,
): { readonly periodStart: string; readonly periodEnd: string; readonly startMs: number; readonly endMs: number } {
  const start = parseUtcMs(periodStart, 'periodStart');
  const end = parseUtcMs(periodEnd, 'periodEnd');
  if (end.ms <= start.ms) {
    throw new UsageBillingError('BAD_INPUT', 'periodEnd must be strictly after periodStart.');
  }
  return { periodStart: start.iso, periodEnd: end.iso, startMs: start.ms, endMs: end.ms };
}

/** Validates integer minor-unit money (`int-string+iso4217`); rejects floats, decimals, negatives, and unknown currencies. */
export function parseMinorMoney(value: unknown, opts: { readonly positive?: boolean } = {}): MinorMoney {
  if (!isRecord(value)) {
    throw new UsageBillingError('BAD_INPUT', 'money must be an object with amountMinor and currency.');
  }
  const amountMinor = requireUnsignedInt(value['amountMinor'], 'amountMinor', opts.positive === true);
  const currency = requireCurrency(value['currency'], 'currency');
  return { amountMinor, currency };
}

/** Enforces that two ISO-4217 currency codes match before combining integer minor-unit amounts. */
export function assertSameCurrency(a: string, b: string, label: string): string {
  const left = requireCurrency(a, `${label}.currency`);
  const right = requireCurrency(b, `${label}.expectedCurrency`);
  if (left !== right) {
    throw new UsageBillingError('BAD_INPUT', `${label} currency mismatch: "${left}" !== "${right}".`);
  }
  return left;
}

/** Verifies double-entry balance (sum debits === sum credits in BigInt) and single-sided positive journal lines. */
export function validateBalancedJournal(entry: LedgerJournalEntry): void {
  requireId(entry.entryId, 'journal.entryId');
  requireCurrency(entry.currency, 'journal.currency');
  if (entry.wire !== 'int-string+iso4217' || entry.ledgerSync !== 'post-journal') {
    throw new UsageBillingError('UNBALANCED_JOURNAL', 'journal must declare int-string+iso4217 and post-journal.');
  }
  if (entry.referenceType !== 'usage_billing.invoice') {
    throw new UsageBillingError('UNBALANCED_JOURNAL', 'journal referenceType must be usage_billing.invoice.');
  }
  requireId(entry.referenceId, 'journal.referenceId');
  const declaredDebit = BigInt(requireUnsignedInt(entry.totalDebitMinor, 'journal.totalDebitMinor', false));
  const declaredCredit = BigInt(requireUnsignedInt(entry.totalCreditMinor, 'journal.totalCreditMinor', false));
  let debitSum = 0n;
  let creditSum = 0n;
  for (const [i, line] of entry.lines.entries()) {
    if (!ACCOUNT_RE.test(line.account)) {
      throw new UsageBillingError('UNBALANCED_JOURNAL', `journal line ${i} has invalid account "${line.account}".`);
    }
    const d = BigInt(requireUnsignedInt(line.debitMinor, `journal.lines[${i}].debitMinor`, false));
    const c = BigInt(requireUnsignedInt(line.creditMinor, `journal.lines[${i}].creditMinor`, false));
    if ((d === 0n) === (c === 0n)) {
      throw new UsageBillingError('UNBALANCED_JOURNAL', `journal line ${i} must have exactly one positive debit or credit.`);
    }
    debitSum += d;
    creditSum += c;
  }
  if (debitSum !== creditSum || debitSum !== declaredDebit || creditSum !== declaredCredit) {
    throw new UsageBillingError(
      'UNBALANCED_JOURNAL',
      `journal "${entry.entryId}" unbalanced: debits=${debitSum} credits=${creditSum}.`,
    );
  }
}

/** Builds a balanced double-entry ledger journal payload for a finalized subscription invoice. */
export function buildBalancedInvoiceJournal(
  invoiceId: string,
  currency: string,
  baseMinor: bigint,
  meteredMinor: bigint,
): LedgerJournalEntry {
  const iso = requireCurrency(currency, 'journal.currency');
  if (baseMinor < 0n || meteredMinor < 0n) {
    throw new UsageBillingError('BAD_INPUT', 'invoice journal components must be non-negative.');
  }
  const total = baseMinor + meteredMinor;
  const lines: LedgerJournalLine[] = [];
  if (total > 0n) {
    lines.push({ account: 'ar:customer', debitMinor: total.toString(), creditMinor: '0' });
  }
  if (baseMinor > 0n) {
    lines.push({ account: 'revenue:subscription', debitMinor: '0', creditMinor: baseMinor.toString() });
  }
  if (meteredMinor > 0n) {
    lines.push({ account: 'revenue:metered', debitMinor: '0', creditMinor: meteredMinor.toString() });
  }
  const entry: LedgerJournalEntry = {
    entryId: `jrn-${invoiceId}`,
    currency: iso,
    wire: 'int-string+iso4217',
    ledgerSync: 'post-journal',
    referenceType: 'usage_billing.invoice',
    referenceId: invoiceId,
    totalDebitMinor: total.toString(),
    totalCreditMinor: total.toString(),
    lines,
  };
  validateBalancedJournal(entry);
  return entry;
}

function decodePlan(v: unknown, label: string): BillingPlan {
  if (!isRecord(v)) throw new UsageBillingError('UPSTREAM', `${label} must be an object.`);
  const interval = v['interval'];
  if (interval !== 'monthly' && interval !== 'yearly') {
    throw new UsageBillingError('BAD_INPUT', `${label}.interval must be "monthly" or "yearly".`);
  }
  const baseFee = parseMinorMoney(v['baseFee'], { positive: false });
  const unitPrice = parseMinorMoney(v['unitPrice'], { positive: false });
  assertSameCurrency(baseFee.currency, unitPrice.currency, `${label}.unitPrice`);
  return {
    id: requireId(v['id'], `${label}.id`),
    code: requireId(v['code'], `${label}.code`),
    name: requireText(v['name'], `${label}.name`),
    interval,
    baseFee,
    billableMetricCode: requireId(v['billableMetricCode'], `${label}.billableMetricCode`),
    unitPrice,
  };
}

function decodeCustomer(v: unknown, label: string): CustomerBinding {
  if (!isRecord(v)) throw new UsageBillingError('UPSTREAM', `${label} must be an object.`);
  return {
    externalCustomerId: requireId(v['externalCustomerId'], `${label}.externalCustomerId`),
    contactRef: requireId(v['contactRef'], `${label}.contactRef`),
    name: requireText(v['name'], `${label}.name`),
    email: requireEmail(v['email'], `${label}.email`),
    currency: requireCurrency(v['currency'], `${label}.currency`),
  };
}

function decodeSubscription(v: unknown, label: string): Subscription {
  if (!isRecord(v)) throw new UsageBillingError('UPSTREAM', `${label} must be an object.`);
  const status = v['status'];
  if (status !== 'active' && status !== 'paused' && status !== 'canceled') {
    throw new UsageBillingError('BAD_INPUT', `${label}.status must be "active", "paused", or "canceled".`);
  }
  const rawCanceledAt = v['canceledAt'];
  const canceledAt = rawCanceledAt === null || rawCanceledAt === undefined
    ? null
    : parseUtcMs(rawCanceledAt, `${label}.canceledAt`).iso;
  return {
    id: requireId(v['id'], `${label}.id`),
    externalSubscriptionId: requireId(v['externalSubscriptionId'], `${label}.externalSubscriptionId`),
    externalCustomerId: requireId(v['externalCustomerId'], `${label}.externalCustomerId`),
    planCode: requireId(v['planCode'], `${label}.planCode`),
    currency: requireCurrency(v['currency'], `${label}.currency`),
    status,
    startedAt: parseUtcMs(v['startedAt'], `${label}.startedAt`).iso,
    updatedAt: parseUtcMs(v['updatedAt'], `${label}.updatedAt`).iso,
    canceledAt,
    idempotencyKey: requireId(v['idempotencyKey'], `${label}.idempotencyKey`),
  };
}

function decodeUsageEvent(v: unknown, label: string): UsageEvent {
  if (!isRecord(v)) throw new UsageBillingError('UPSTREAM', `${label} must be an object.`);
  return {
    transactionId: requireId(v['transactionId'], `${label}.transactionId`),
    externalSubscriptionId: requireId(v['externalSubscriptionId'], `${label}.externalSubscriptionId`),
    metricCode: requireId(v['metricCode'], `${label}.metricCode`),
    units: requireUnsignedInt(v['units'], `${label}.units`, true),
    timestamp: parseUtcMs(v['timestamp'], `${label}.timestamp`).iso,
  };
}

function decodeLineItem(v: unknown, label: string): InvoiceLineItem {
  if (!isRecord(v)) throw new UsageBillingError('UPSTREAM', `${label} must be an object.`);
  const kind = v['kind'];
  if (kind !== 'base_fee' && kind !== 'metered_usage') {
    throw new UsageBillingError('BAD_INPUT', `${label}.kind must be "base_fee" or "metered_usage".`);
  }
  return {
    kind,
    description: requireText(v['description'], `${label}.description`),
    quantity: requireUnsignedInt(v['quantity'], `${label}.quantity`, false),
    unitPriceMinor: requireUnsignedInt(v['unitPriceMinor'], `${label}.unitPriceMinor`, false),
    amountMinor: requireUnsignedInt(v['amountMinor'], `${label}.amountMinor`, false),
    currency: requireCurrency(v['currency'], `${label}.currency`),
  };
}

function decodeJournal(v: unknown, label: string): LedgerJournalEntry {
  if (!isRecord(v)) throw new UsageBillingError('UPSTREAM', `${label} must be an object.`);
  if (!Array.isArray(v['lines'])) {
    throw new UsageBillingError('UNBALANCED_JOURNAL', `${label}.lines must be an array.`);
  }
  const lines = v['lines'].map((item, i): LedgerJournalLine => {
    if (!isRecord(item)) throw new UsageBillingError('UNBALANCED_JOURNAL', `${label}.lines[${i}] must be an object.`);
    return {
      account: requireText(item['account'], `${label}.lines[${i}].account`),
      debitMinor: requireUnsignedInt(item['debitMinor'], `${label}.lines[${i}].debitMinor`, false),
      creditMinor: requireUnsignedInt(item['creditMinor'], `${label}.lines[${i}].creditMinor`, false),
    };
  });
  const wire = v['wire'];
  if (wire !== 'int-string+iso4217') {
    throw new UsageBillingError('UNBALANCED_JOURNAL', `${label}.wire must be "int-string+iso4217".`);
  }
  const ledgerSync = v['ledgerSync'];
  if (ledgerSync !== 'post-journal') {
    throw new UsageBillingError('UNBALANCED_JOURNAL', `${label}.ledgerSync must be "post-journal".`);
  }
  const referenceType = v['referenceType'];
  if (referenceType !== 'usage_billing.invoice') {
    throw new UsageBillingError('UNBALANCED_JOURNAL', `${label}.referenceType must be "usage_billing.invoice".`);
  }
  const entry: LedgerJournalEntry = {
    entryId: requireId(v['entryId'], `${label}.entryId`),
    currency: requireCurrency(v['currency'], `${label}.currency`),
    wire,
    ledgerSync,
    referenceType,
    referenceId: requireId(v['referenceId'], `${label}.referenceId`),
    totalDebitMinor: requireUnsignedInt(v['totalDebitMinor'], `${label}.totalDebitMinor`, false),
    totalCreditMinor: requireUnsignedInt(v['totalCreditMinor'], `${label}.totalCreditMinor`, false),
    lines,
  };
  validateBalancedJournal(entry);
  return entry;
}

function decodeInvoice(v: unknown, label: string): BillingInvoice {
  if (!isRecord(v)) throw new UsageBillingError('UPSTREAM', `${label} must be an object.`);
  const status = v['status'];
  if (status !== 'draft' && status !== 'finalized') {
    throw new UsageBillingError('BAD_INPUT', `${label}.status must be "draft" or "finalized".`);
  }
  if (v['wire'] !== 'int-string+iso4217' || v['ledgerSync'] !== 'post-journal') {
    throw new UsageBillingError('BAD_INPUT', `${label} must declare int-string+iso4217 and post-journal.`);
  }
  if (!Array.isArray(v['lineItems'])) {
    throw new UsageBillingError('BAD_INPUT', `${label}.lineItems must be an array.`);
  }
  const currency = requireCurrency(v['currency'], `${label}.currency`);
  const baseAmountMinor = requireUnsignedInt(v['baseAmountMinor'], `${label}.baseAmountMinor`, false);
  const meteredUnits = requireUnsignedInt(v['meteredUnits'], `${label}.meteredUnits`, false);
  const meteredAmountMinor = requireUnsignedInt(v['meteredAmountMinor'], `${label}.meteredAmountMinor`, false);
  const totalAmountMinor = requireUnsignedInt(v['totalAmountMinor'], `${label}.totalAmountMinor`, false);
  if (BigInt(baseAmountMinor) + BigInt(meteredAmountMinor) !== BigInt(totalAmountMinor)) {
    throw new UsageBillingError('BAD_INPUT', `${label}.totalAmountMinor must equal base plus metered amount.`);
  }
  const period = parsePeriod(v['periodStart'], v['periodEnd']);
  const lineItems = v['lineItems'].map((item, i) => {
    const decoded = decodeLineItem(item, `${label}.lineItems[${i}]`);
    assertSameCurrency(decoded.currency, currency, `${label}.lineItems[${i}]`);
    return decoded;
  });
  const rawJournal = v['journal'];
  const journal = rawJournal === null || rawJournal === undefined ? null : decodeJournal(rawJournal, `${label}.journal`);
  if (journal !== null) {
    assertSameCurrency(journal.currency, currency, `${label}.journal`);
  }
  const rawFinalizedAt = v['finalizedAt'];
  const finalizedAt = rawFinalizedAt === null || rawFinalizedAt === undefined
    ? null
    : parseUtcMs(rawFinalizedAt, `${label}.finalizedAt`).iso;
  if (status === 'finalized' && (journal === null || finalizedAt === null)) {
    throw new UsageBillingError('BAD_INPUT', `${label} finalized invoice requires journal and finalizedAt.`);
  }
  return {
    id: requireId(v['id'], `${label}.id`),
    number: requireId(v['number'], `${label}.number`),
    externalSubscriptionId: requireId(v['externalSubscriptionId'], `${label}.externalSubscriptionId`),
    externalCustomerId: requireId(v['externalCustomerId'], `${label}.externalCustomerId`),
    planCode: requireId(v['planCode'], `${label}.planCode`),
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    status,
    currency,
    baseAmountMinor,
    meteredUnits,
    meteredAmountMinor,
    totalAmountMinor,
    wire: 'int-string+iso4217',
    ledgerSync: 'post-journal',
    lineItems,
    journal,
    finalizedAt,
    idempotencyKey: requireId(v['idempotencyKey'], `${label}.idempotencyKey`),
  };
}

/** Loads and strictly validates a synthetic-only usage-billing twin fixture from disk. */
export function loadUsageBillingTwinFixture(fixturePath = DEFAULT_USAGE_BILLING_FIXTURE_PATH): UsageBillingTwinFixture {
  const raw = parseJson(readFileSync(fixturePath, 'utf8'));
  if (!isRecord(raw)) throw new UsageBillingError('BAD_INPUT', 'usage-billing fixture must be a JSON object.');
  if (raw['schema'] !== 'siso.twin-fixture/1' || raw['block'] !== 'usage-billing') {
    throw new UsageBillingError('BAD_INPUT', 'unexpected usage-billing twin fixture schema or block id.');
  }
  if (raw['syntheticOnly'] !== true) {
    throw new UsageBillingError('BAD_INPUT', 'usage-billing twin fixture must declare syntheticOnly=true.');
  }
  if (
    !Array.isArray(raw['plans'])
    || !Array.isArray(raw['customers'])
    || !Array.isArray(raw['subscriptions'])
    || !Array.isArray(raw['usageEvents'])
    || !Array.isArray(raw['invoices'])
  ) {
    throw new UsageBillingError(
      'BAD_INPUT',
      'usage-billing fixture requires plans, customers, subscriptions, usageEvents, and invoices arrays.',
    );
  }
  return {
    schema: 'siso.twin-fixture/1',
    block: 'usage-billing',
    version: requireText(raw['version'], 'fixture.version'),
    syntheticOnly: true,
    upstream: requireText(raw['upstream'], 'fixture.upstream'),
    plans: raw['plans'].map((item, i) => decodePlan(item, `plans[${i}]`)),
    customers: raw['customers'].map((item, i) => decodeCustomer(item, `customers[${i}]`)),
    subscriptions: raw['subscriptions'].map((item, i) => decodeSubscription(item, `subscriptions[${i}]`)),
    usageEvents: raw['usageEvents'].map((item, i) => decodeUsageEvent(item, `usageEvents[${i}]`)),
    invoices: raw['invoices'].map((item, i) => decodeInvoice(item, `invoices[${i}]`)),
  };
}

function validateCustomerEvent(event: CrmContactCreatedEvent): { readonly idempotencyKey: string; readonly customer: CustomerBinding } {
  if (event.topic !== 'crm.contact.created') {
    throw new UsageBillingError('BAD_INPUT', 'customer event topic must be "crm.contact.created".');
  }
  const idempotencyKey = requireId(event.idempotencyKey, 'event.idempotencyKey');
  const customer = decodeCustomer(event.payload, 'event.payload');
  return { idempotencyKey, customer };
}

function invoiceFinalizedPayload(invoice: BillingInvoice): Readonly<Record<string, unknown>> {
  return {
    invoiceId: invoice.id,
    number: invoice.number,
    externalSubscriptionId: invoice.externalSubscriptionId,
    externalCustomerId: invoice.externalCustomerId,
    planCode: invoice.planCode,
    currency: invoice.currency,
    baseAmountMinor: invoice.baseAmountMinor,
    meteredUnits: invoice.meteredUnits,
    meteredAmountMinor: invoice.meteredAmountMinor,
    totalAmountMinor: invoice.totalAmountMinor,
    wire: invoice.wire,
    ledgerSync: invoice.ledgerSync,
    finalizedAt: invoice.finalizedAt,
    journal: invoice.journal,
  };
}

/** Deterministic offline twin (100% synthetic, zero PII or network). */
export function createUsageBillingTwin(
  opts: Pick<UsageBillingAdapterConfig, 'fixturePath' | 'now' | 'onOutboxEvent'> = {},
): UsageBillingPort {
  const fixture = loadUsageBillingTwinFixture(opts.fixturePath);
  const now = opts.now ?? ((): string => DEFAULT_TWIN_NOW);
  const plans = new Map<string, BillingPlan>(fixture.plans.map((p) => [p.code, p]));
  const customers = new Map<string, CustomerBinding>(fixture.customers.map((c) => [c.externalCustomerId, c]));
  const subscriptions = new Map<string, Subscription>(
    fixture.subscriptions.map((s) => [s.externalSubscriptionId, s]),
  );
  const usageByTx = new Map<string, { readonly fp: string; readonly event: UsageEvent }>();
  const invoices = new Map<string, BillingInvoice>(fixture.invoices.map((inv) => [inv.id, inv]));
  const customerByKey = new Map<string, { readonly fp: string; readonly value: CustomerBinding }>();
  const subByKey = new Map<string, { readonly fp: string; readonly value: Subscription }>();
  const invoiceByKey = new Map<string, { readonly fp: string; readonly value: BillingInvoice }>();
  const finalizedKeys = new Map<string, string>();
  let nextPlanSeq = plans.size + 1;
  let nextSubSeq = subscriptions.size + 101;
  let nextInvSeq = invoices.size + 100;

  for (const ev of fixture.usageEvents) {
    usageByTx.set(ev.transactionId, {
      fp: JSON.stringify([ev.externalSubscriptionId, ev.metricCode, ev.units, ev.timestamp]),
      event: ev,
    });
  }
  for (const sub of subscriptions.values()) {
    subByKey.set(sub.idempotencyKey, {
      fp: JSON.stringify([sub.externalSubscriptionId, sub.externalCustomerId, sub.planCode, sub.startedAt]),
      value: sub,
    });
  }
  for (const inv of invoices.values()) {
    invoiceByKey.set(inv.idempotencyKey, {
      fp: JSON.stringify([inv.externalSubscriptionId, inv.periodStart, inv.periodEnd]),
      value: inv,
    });
  }

  return {
    async listPlans(actor) {
      requireCap(actor, 'subscriptions.read');
      return [...plans.values()].toSorted((a, b) => a.code.localeCompare(b.code));
    },

    async createPlan(actor, input) {
      requireCap(actor, 'subscriptions.write');
      const code = requireId(input.code, 'code');
      if (plans.has(code)) {
        throw new UsageBillingError('CONFLICT', `plan "${code}" already exists.`);
      }
      const interval = input.interval;
      if (interval !== 'monthly' && interval !== 'yearly') {
        throw new UsageBillingError('BAD_INPUT', 'interval must be "monthly" or "yearly".');
      }
      const baseFee = parseMinorMoney(input.baseFee, { positive: false });
      const unitPrice = parseMinorMoney(input.unitPrice, { positive: false });
      assertSameCurrency(baseFee.currency, unitPrice.currency, 'unitPrice');
      const plan: BillingPlan = {
        id: `plan-${nextPlanSeq++}`,
        code,
        name: requireText(input.name, 'name'),
        interval,
        baseFee,
        billableMetricCode: requireId(input.billableMetricCode, 'billableMetricCode'),
        unitPrice,
      };
      plans.set(code, plan);
      return plan;
    },

    async registerCustomerFromEvent(actor, event) {
      requireCap(actor, 'subscriptions.write');
      const { idempotencyKey, customer } = validateCustomerEvent(event);
      const fp = JSON.stringify([
        customer.externalCustomerId, customer.contactRef, customer.name, customer.email, customer.currency,
      ]);
      const prior = customerByKey.get(idempotencyKey);
      if (prior !== undefined) {
        if (prior.fp !== fp) {
          throw new UsageBillingError('IDEMPOTENCY_CONFLICT', `key "${idempotencyKey}" reused for another customer.`);
        }
        return prior.value;
      }
      const existing = customers.get(customer.externalCustomerId);
      if (existing !== undefined) {
        throw new UsageBillingError('CONFLICT', `customer "${customer.externalCustomerId}" already exists.`);
      }
      customers.set(customer.externalCustomerId, customer);
      customerByKey.set(idempotencyKey, { fp, value: customer });
      return customer;
    },

    async listSubscriptions(actor, externalCustomerId) {
      requireCap(actor, 'subscriptions.read');
      const filter = externalCustomerId === undefined ? null : requireId(externalCustomerId, 'externalCustomerId');
      return [...subscriptions.values()]
        .filter((s) => filter === null || s.externalCustomerId === filter)
        .toSorted((a, b) => a.externalSubscriptionId.localeCompare(b.externalSubscriptionId));
    },

    async createSubscription(actor, input) {
      requireCap(actor, 'subscriptions.write');
      const externalSubscriptionId = requireId(input.externalSubscriptionId, 'externalSubscriptionId');
      const externalCustomerId = requireId(input.externalCustomerId, 'externalCustomerId');
      const planCode = requireId(input.planCode, 'planCode');
      const idempotencyKey = requireId(input.idempotencyKey, 'idempotencyKey');
      const startedAt = parseUtcMs(input.startedAt ?? now(), 'startedAt').iso;
      const fp = JSON.stringify([externalSubscriptionId, externalCustomerId, planCode, startedAt]);
      const prior = subByKey.get(idempotencyKey);
      if (prior !== undefined) {
        if (prior.fp !== fp) {
          throw new UsageBillingError('IDEMPOTENCY_CONFLICT', `key "${idempotencyKey}" reused for another subscription.`);
        }
        return subscriptions.get(prior.value.externalSubscriptionId) ?? prior.value;
      }
      if (subscriptions.has(externalSubscriptionId)) {
        throw new UsageBillingError('CONFLICT', `subscription "${externalSubscriptionId}" already exists.`);
      }
      const customer = customers.get(externalCustomerId);
      if (customer === undefined) {
        throw new UsageBillingError('NOT_FOUND', `customer "${externalCustomerId}" does not exist.`);
      }
      const plan = plans.get(planCode);
      if (plan === undefined) {
        throw new UsageBillingError('NOT_FOUND', `plan "${planCode}" does not exist.`);
      }
      assertSameCurrency(plan.baseFee.currency, customer.currency, 'subscription.plan');
      const sub: Subscription = {
        id: `sub-${nextSubSeq++}`,
        externalSubscriptionId,
        externalCustomerId,
        planCode,
        currency: customer.currency,
        status: 'active',
        startedAt,
        updatedAt: startedAt,
        canceledAt: null,
        idempotencyKey,
      };
      subscriptions.set(externalSubscriptionId, sub);
      subByKey.set(idempotencyKey, { fp, value: sub });
      return sub;
    },

    async transitionSubscription(actor, externalSubscriptionId, nextStatus) {
      requireCap(actor, 'subscriptions.write');
      const id = requireId(externalSubscriptionId, 'externalSubscriptionId');
      if (nextStatus !== 'active' && nextStatus !== 'paused' && nextStatus !== 'canceled') {
        throw new UsageBillingError('BAD_INPUT', 'nextStatus must be "active", "paused", or "canceled".');
      }
      const existing = subscriptions.get(id);
      if (existing === undefined) {
        throw new UsageBillingError('NOT_FOUND', `subscription "${id}" does not exist.`);
      }
      if (!ALLOWED_TRANSITIONS[existing.status].includes(nextStatus)) {
        throw new UsageBillingError('CONFLICT', `cannot transition subscription "${id}" from "${existing.status}" to "${nextStatus}".`);
      }
      const updatedAt = parseUtcMs(now(), 'clock').iso;
      const next: Subscription = {
        ...existing,
        status: nextStatus,
        updatedAt,
        canceledAt: nextStatus === 'canceled' ? updatedAt : null,
      };
      subscriptions.set(id, next);
      return next;
    },

    async listUsageEvents(actor, externalSubscriptionId) {
      requireCap(actor, 'subscriptions.read');
      const filter = externalSubscriptionId === undefined ? null : requireId(externalSubscriptionId, 'externalSubscriptionId');
      return [...usageByTx.values()]
        .map((entry) => entry.event)
        .filter((ev) => filter === null || ev.externalSubscriptionId === filter)
        .toSorted((a, b) => a.timestamp.localeCompare(b.timestamp) || a.transactionId.localeCompare(b.transactionId));
    },

    async ingestUsageEvent(actor, input) {
      requireCap(actor, 'usage.ingest');
      const event = decodeUsageEvent(input, 'usageEvent');
      const fp = JSON.stringify([event.externalSubscriptionId, event.metricCode, event.units, event.timestamp]);
      const prior = usageByTx.get(event.transactionId);
      if (prior !== undefined) {
        if (prior.fp !== fp) {
          throw new UsageBillingError('IDEMPOTENCY_CONFLICT', `transactionId "${event.transactionId}" reused with different payload.`);
        }
        return { event: prior.event, deduplicated: true };
      }
      const sub = subscriptions.get(event.externalSubscriptionId);
      if (sub === undefined) {
        throw new UsageBillingError('NOT_FOUND', `subscription "${event.externalSubscriptionId}" does not exist.`);
      }
      if (sub.status === 'canceled') {
        throw new UsageBillingError('CONFLICT', `cannot ingest usage for canceled subscription "${sub.externalSubscriptionId}".`);
      }
      const plan = plans.get(sub.planCode);
      if (plan === undefined || plan.billableMetricCode !== event.metricCode) {
        throw new UsageBillingError('BAD_INPUT', `metricCode "${event.metricCode}" does not match plan "${sub.planCode}".`);
      }
      usageByTx.set(event.transactionId, { fp, event });
      return { event, deduplicated: false };
    },

    async listInvoices(actor, externalSubscriptionId) {
      requireCap(actor, 'subscriptions.read');
      const filter = externalSubscriptionId === undefined ? null : requireId(externalSubscriptionId, 'externalSubscriptionId');
      return [...invoices.values()]
        .filter((inv) => filter === null || inv.externalSubscriptionId === filter)
        .toSorted((a, b) => a.periodStart.localeCompare(b.periodStart) || a.id.localeCompare(b.id));
    },

    async generateInvoice(actor, input) {
      requireCap(actor, 'subscriptions.write');
      const externalSubscriptionId = requireId(input.externalSubscriptionId, 'externalSubscriptionId');
      const period = parsePeriod(input.periodStart, input.periodEnd);
      const idempotencyKey = requireId(input.idempotencyKey, 'idempotencyKey');
      const fp = JSON.stringify([externalSubscriptionId, period.periodStart, period.periodEnd]);
      const prior = invoiceByKey.get(idempotencyKey);
      if (prior !== undefined) {
        if (prior.fp !== fp) {
          throw new UsageBillingError('IDEMPOTENCY_CONFLICT', `key "${idempotencyKey}" reused for another invoice.`);
        }
        return invoices.get(prior.value.id) ?? prior.value;
      }
      const sub = subscriptions.get(externalSubscriptionId);
      if (sub === undefined) {
        throw new UsageBillingError('NOT_FOUND', `subscription "${externalSubscriptionId}" does not exist.`);
      }
      const plan = plans.get(sub.planCode);
      if (plan === undefined) {
        throw new UsageBillingError('NOT_FOUND', `plan "${sub.planCode}" does not exist.`);
      }
      const currency = assertSameCurrency(sub.currency, plan.baseFee.currency, 'invoice.plan');
      let meteredUnits = 0n;
      for (const entry of usageByTx.values()) {
        const ev = entry.event;
        if (ev.externalSubscriptionId !== externalSubscriptionId || ev.metricCode !== plan.billableMetricCode) continue;
        const ts = parseUtcMs(ev.timestamp, 'usageEvent.timestamp').ms;
        if (ts >= period.startMs && ts < period.endMs) {
          meteredUnits += BigInt(ev.units);
        }
      }
      const baseMinor = BigInt(plan.baseFee.amountMinor);
      const unitPriceMinor = BigInt(plan.unitPrice.amountMinor);
      const meteredMinor = meteredUnits * unitPriceMinor;
      const totalMinor = baseMinor + meteredMinor;
      const lineItems: InvoiceLineItem[] = [
        {
          kind: 'base_fee',
          description: `${plan.name} recurring base fee`,
          quantity: '1',
          unitPriceMinor: baseMinor.toString(),
          amountMinor: baseMinor.toString(),
          currency,
        },
        {
          kind: 'metered_usage',
          description: `${plan.billableMetricCode} metered usage`,
          quantity: meteredUnits.toString(),
          unitPriceMinor: unitPriceMinor.toString(),
          amountMinor: meteredMinor.toString(),
          currency,
        },
      ];
      const seq = nextInvSeq++;
      const invoice: BillingInvoice = {
        id: `inv-${seq}`,
        number: `INV-2026-${String(seq).padStart(4, '0')}`,
        externalSubscriptionId,
        externalCustomerId: sub.externalCustomerId,
        planCode: plan.code,
        periodStart: period.periodStart,
        periodEnd: period.periodEnd,
        status: 'draft',
        currency,
        baseAmountMinor: baseMinor.toString(),
        meteredUnits: meteredUnits.toString(),
        meteredAmountMinor: meteredMinor.toString(),
        totalAmountMinor: totalMinor.toString(),
        wire: 'int-string+iso4217',
        ledgerSync: 'post-journal',
        lineItems,
        journal: null,
        finalizedAt: null,
        idempotencyKey,
      };
      invoices.set(invoice.id, invoice);
      invoiceByKey.set(idempotencyKey, { fp, value: invoice });
      return invoice;
    },

    async finalizeInvoice(actor, invoiceId, idempotencyKey) {
      requireCap(actor, 'subscriptions.write');
      const id = requireId(invoiceId, 'invoiceId');
      const key = requireId(idempotencyKey, 'idempotencyKey');
      const existing = invoices.get(id);
      if (existing === undefined) {
        throw new UsageBillingError('NOT_FOUND', `invoice "${id}" does not exist.`);
      }
      if (existing.status === 'finalized') {
        if (finalizedKeys.get(id) === key) return existing;
        throw new UsageBillingError('CONFLICT', `invoice "${id}" is already finalized.`);
      }
      const journal = buildBalancedInvoiceJournal(
        existing.id,
        existing.currency,
        BigInt(existing.baseAmountMinor),
        BigInt(existing.meteredAmountMinor),
      );
      const finalizedAt = parseUtcMs(now(), 'clock').iso;
      const finalized: BillingInvoice = {
        ...existing,
        status: 'finalized',
        journal,
        finalizedAt,
      };
      invoices.set(id, finalized);
      finalizedKeys.set(id, key);
      opts.onOutboxEvent?.({
        topic: 'billing.invoice.finalized',
        idempotencyKey: key,
        payload: invoiceFinalizedPayload(finalized),
      });
      return finalized;
    },
  };
}

function validateLiveBaseUrl(raw: string | undefined): URL {
  if (raw === undefined || raw.trim().length === 0) {
    throw new UsageBillingError('MISCONFIGURED', 'live mode requires liveBaseUrl pointing to Lago service.');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new UsageBillingError('MISCONFIGURED', 'liveBaseUrl must be a valid URL.');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new UsageBillingError('MISCONFIGURED', 'liveBaseUrl must not contain embedded credentials.');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new UsageBillingError('MISCONFIGURED', 'liveBaseUrl must not contain query or hash components.');
  }
  const isLoopbackHttp = parsed.protocol === 'http:'
    && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]');
  if (parsed.protocol !== 'https:' && !isLoopbackHttp) {
    throw new UsageBillingError('MISCONFIGURED', 'liveBaseUrl must use https: (http: allowed only for loopback hosts).');
  }
  return parsed;
}

function buildEndpointUrl(baseUrl: URL, pathAndQuery: string): string {
  const basePath = baseUrl.pathname.replace(/\/+$/, '');
  const endpoint = new URL(`${basePath}${pathAndQuery}`, baseUrl.origin);
  if (endpoint.origin !== baseUrl.origin) {
    throw new UsageBillingError('BAD_INPUT', 'endpoint resolved outside configured liveBaseUrl origin.');
  }
  return endpoint.href;
}

function sanitizeSecretText(text: string, token: string): string {
  let out = token.length > 0 ? text.split(token).join(redact(token)) : text;
  const hits = findSecrets(out);
  for (const hit of hits) {
    out = out.split(hit.match).join(redact(hit.match));
  }
  return out.slice(0, 200);
}

async function failFor(res: Response, what: string, token: string): Promise<never> {
  let detail = '';
  try {
    const rawText = await res.text();
    const parsed = parseJson(rawText);
    if (isRecord(parsed) && typeof parsed['error'] === 'string') {
      detail = sanitizeSecretText(parsed['error'], token);
    }
  } catch {
    detail = '';
  }
  const msg = `${what} (HTTP ${res.status}${detail === '' ? '' : `: ${detail}`})`;
  if (res.status === 401 || res.status === 403) throw new UsageBillingError('DENIED', msg);
  if (res.status === 404) throw new UsageBillingError('NOT_FOUND', msg);
  if (res.status === 409) throw new UsageBillingError('CONFLICT', msg);
  if (res.status === 400 || res.status === 422) throw new UsageBillingError('BAD_INPUT', msg);
  throw new UsageBillingError('UPSTREAM', msg);
}

/** Unified adapter factory: flips seamlessly from twin -> live Lago-shaped HTTP service. */
export function createUsageBillingAdapter(cfg: UsageBillingAdapterConfig): UsageBillingPort {
  if (cfg.mode === 'twin') return createUsageBillingTwin(cfg);
  const baseUrl = validateLiveBaseUrl(cfg.liveBaseUrl);
  const timeoutMs = cfg.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new UsageBillingError('MISCONFIGURED', 'requestTimeoutMs must be a positive integer.');
  }
  const token = cfg.apiTokenEnv === undefined ? '' : (process.env[cfg.apiTokenEnv] ?? '');
  const headers = (extra: Readonly<Record<string, string>> = {}): Record<string, string> => ({
    'content-type': 'application/json',
    ...(token === '' ? {} : { authorization: `Bearer ${token}` }),
    ...extra,
  });

  const requestJson = async (
    pathAndQuery: string,
    init: { readonly method: string; readonly headers: Record<string, string>; readonly body?: string },
    what: string,
  ): Promise<unknown> => {
    const url = buildEndpointUrl(baseUrl, pathAndQuery);
    const res = await (cfg.fetchImpl
      ? cfg.fetchImpl(url, {
        method: init.method,
        headers: init.headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      })
      : fetch(url, {
        method: init.method,
        headers: init.headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      }));
    if (!res.ok) return failFor(res, what, token);
    return parseJson(await res.text());
  };

  return {
    async listPlans(actor) {
      requireCap(actor, 'subscriptions.read');
      const data = await requestJson('/api/v1/plans', { method: 'GET', headers: headers() }, 'failed listing plans');
      if (!isRecord(data) || !Array.isArray(data['plans'])) {
        throw new UsageBillingError('UPSTREAM', 'plans response missing array.');
      }
      return data['plans'].map((item, i) => decodePlan(item, `plans[${i}]`));
    },

    async createPlan(actor, input) {
      requireCap(actor, 'subscriptions.write');
      const baseFee = parseMinorMoney(input.baseFee, { positive: false });
      const unitPrice = parseMinorMoney(input.unitPrice, { positive: false });
      assertSameCurrency(baseFee.currency, unitPrice.currency, 'unitPrice');
      const body = {
        code: requireId(input.code, 'code'),
        name: requireText(input.name, 'name'),
        interval: input.interval,
        baseFee,
        billableMetricCode: requireId(input.billableMetricCode, 'billableMetricCode'),
        unitPrice,
      };
      const data = await requestJson(
        '/api/v1/plans',
        { method: 'POST', headers: headers(), body: JSON.stringify(body) },
        'failed creating plan',
      );
      return decodePlan(data, 'plan');
    },

    async registerCustomerFromEvent(actor, event) {
      requireCap(actor, 'subscriptions.write');
      const { idempotencyKey, customer } = validateCustomerEvent(event);
      const data = await requestJson(
        '/api/v1/customers',
        {
          method: 'POST',
          headers: headers({ 'idempotency-key': idempotencyKey }),
          body: JSON.stringify(customer),
        },
        'failed registering customer',
      );
      return decodeCustomer(data, 'customer');
    },

    async listSubscriptions(actor, externalCustomerId) {
      requireCap(actor, 'subscriptions.read');
      const query = externalCustomerId === undefined
        ? ''
        : `?external_customer_id=${encodeURIComponent(requireId(externalCustomerId, 'externalCustomerId'))}`;
      const data = await requestJson(
        `/api/v1/subscriptions${query}`,
        { method: 'GET', headers: headers() },
        'failed listing subscriptions',
      );
      if (!isRecord(data) || !Array.isArray(data['subscriptions'])) {
        throw new UsageBillingError('UPSTREAM', 'subscriptions response missing array.');
      }
      return data['subscriptions'].map((item, i) => decodeSubscription(item, `subscriptions[${i}]`));
    },

    async createSubscription(actor, input) {
      requireCap(actor, 'subscriptions.write');
      const idempotencyKey = requireId(input.idempotencyKey, 'idempotencyKey');
      const body = {
        externalSubscriptionId: requireId(input.externalSubscriptionId, 'externalSubscriptionId'),
        externalCustomerId: requireId(input.externalCustomerId, 'externalCustomerId'),
        planCode: requireId(input.planCode, 'planCode'),
        ...(input.startedAt !== undefined ? { startedAt: parseUtcMs(input.startedAt, 'startedAt').iso } : {}),
        idempotencyKey,
      };
      const data = await requestJson(
        '/api/v1/subscriptions',
        { method: 'POST', headers: headers({ 'idempotency-key': idempotencyKey }), body: JSON.stringify(body) },
        'failed creating subscription',
      );
      return decodeSubscription(data, 'subscription');
    },

    async transitionSubscription(actor, externalSubscriptionId, nextStatus) {
      requireCap(actor, 'subscriptions.write');
      const id = requireId(externalSubscriptionId, 'externalSubscriptionId');
      if (nextStatus !== 'active' && nextStatus !== 'paused' && nextStatus !== 'canceled') {
        throw new UsageBillingError('BAD_INPUT', 'nextStatus must be "active", "paused", or "canceled".');
      }
      const data = await requestJson(
        `/api/v1/subscriptions/${encodeURIComponent(id)}/status`,
        { method: 'POST', headers: headers(), body: JSON.stringify({ status: nextStatus }) },
        'failed transitioning subscription',
      );
      return decodeSubscription(data, 'subscription');
    },

    async listUsageEvents(actor, externalSubscriptionId) {
      requireCap(actor, 'subscriptions.read');
      const query = externalSubscriptionId === undefined
        ? ''
        : `?external_subscription_id=${encodeURIComponent(requireId(externalSubscriptionId, 'externalSubscriptionId'))}`;
      const data = await requestJson(
        `/api/v1/events${query}`,
        { method: 'GET', headers: headers() },
        'failed listing usage events',
      );
      if (!isRecord(data) || !Array.isArray(data['events'])) {
        throw new UsageBillingError('UPSTREAM', 'events response missing array.');
      }
      return data['events'].map((item, i) => decodeUsageEvent(item, `events[${i}]`));
    },

    async ingestUsageEvent(actor, input) {
      requireCap(actor, 'usage.ingest');
      const event = decodeUsageEvent(input, 'usageEvent');
      const data = await requestJson(
        '/api/v1/events',
        {
          method: 'POST',
          headers: headers({ 'idempotency-key': event.transactionId }),
          body: JSON.stringify(event),
        },
        'failed ingesting usage event',
      );
      if (!isRecord(data) || typeof data['deduplicated'] !== 'boolean') {
        throw new UsageBillingError('UPSTREAM', 'event ingest response missing deduplicated boolean.');
      }
      return {
        event: decodeUsageEvent(data['event'], 'event'),
        deduplicated: data['deduplicated'],
      };
    },

    async listInvoices(actor, externalSubscriptionId) {
      requireCap(actor, 'subscriptions.read');
      const query = externalSubscriptionId === undefined
        ? ''
        : `?external_subscription_id=${encodeURIComponent(requireId(externalSubscriptionId, 'externalSubscriptionId'))}`;
      const data = await requestJson(
        `/api/v1/invoices${query}`,
        { method: 'GET', headers: headers() },
        'failed listing invoices',
      );
      if (!isRecord(data) || !Array.isArray(data['invoices'])) {
        throw new UsageBillingError('UPSTREAM', 'invoices response missing array.');
      }
      return data['invoices'].map((item, i) => decodeInvoice(item, `invoices[${i}]`));
    },

    async generateInvoice(actor, input) {
      requireCap(actor, 'subscriptions.write');
      const idempotencyKey = requireId(input.idempotencyKey, 'idempotencyKey');
      const period = parsePeriod(input.periodStart, input.periodEnd);
      const body = {
        externalSubscriptionId: requireId(input.externalSubscriptionId, 'externalSubscriptionId'),
        periodStart: period.periodStart,
        periodEnd: period.periodEnd,
        idempotencyKey,
      };
      const data = await requestJson(
        '/api/v1/invoices',
        { method: 'POST', headers: headers({ 'idempotency-key': idempotencyKey }), body: JSON.stringify(body) },
        'failed generating invoice',
      );
      return decodeInvoice(data, 'invoice');
    },

    async finalizeInvoice(actor, invoiceId, idempotencyKey) {
      requireCap(actor, 'subscriptions.write');
      const id = requireId(invoiceId, 'invoiceId');
      const key = requireId(idempotencyKey, 'idempotencyKey');
      const data = await requestJson(
        `/api/v1/invoices/${encodeURIComponent(id)}/finalize`,
        { method: 'POST', headers: headers({ 'idempotency-key': key }), body: JSON.stringify({ idempotencyKey: key }) },
        'failed finalizing invoice',
      );
      const invoice = decodeInvoice(data, 'invoice');
      if (invoice.status !== 'finalized' || invoice.journal === null) {
        throw new UsageBillingError('UNBALANCED_JOURNAL', 'finalized invoice response missing finalized status or journal.');
      }
      validateBalancedJournal(invoice.journal);
      cfg.onOutboxEvent?.({
        topic: 'billing.invoice.finalized',
        idempotencyKey: key,
        payload: invoiceFinalizedPayload(invoice),
      });
      return invoice;
    },
  };
}
