// Native Software Store Block: `invoicing` (integer-minor BigInt money, balanced ledger journals, twin -> live).
// Zero external dependencies; matches corpus/store/starter-25-blocks.json `invoicing` contract:
//   - capabilities: invoices.read, invoices.issue, invoices.void
//   - edgBindings.emits: invoice.issued, invoice.payment.received
//   - moneyContract: unit=integer-minor, wire=int-string+iso4217, floatsAllowed=false, ledgerSync=post-journal
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson, sha256 } from '../../../../packages/contract/contract.api.ts';

export type AdapterMode = 'twin' | 'live';
export type InvoicingCapability = 'invoices.read' | 'invoices.issue' | 'invoices.void';
export type InvoiceStatus = 'draft' | 'issued' | 'paid' | 'void';
export type InvoicingOutboxTopic = 'invoice.issued' | 'invoice.payment.received';
export type InvoicingErrorCode =
  | 'DENIED' | 'NOT_FOUND' | 'BAD_INPUT' | 'CURRENCY_MISMATCH' | 'INVALID_STATE' | 'OVERPAYMENT'
  | 'CREDIT_EXCEEDS_PAID' | 'IDEMPOTENCY_CONFLICT' | 'UNBALANCED_JOURNAL' | 'MISCONFIGURED'
  | 'UPSTREAM_TIMEOUT' | 'UPSTREAM';

export const INVOICING_LIMITS = {
  maxLines: 200,
  maxTaxRateBps: 10_000,
  maxIdempotencyKeyChars: 128,
  defaultTimeoutMs: 5_000,
  maxMemoChars: 500,
  maxDescriptionChars: 240,
} as const;

export const DEFAULT_INVOICING_FIXTURE_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'twins', 'invoicing', 'fixture.json',
);

export class InvoicingAdapterError extends Error {
  readonly code: InvoicingErrorCode;
  constructor(code: InvoicingErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'InvoicingAdapterError';
    this.code = code;
  }
}

export interface MinorMoney {
  readonly amountMinor: string;
  readonly currency: string;
}

export interface JournalLine {
  readonly account: string;
  readonly debitMinor?: string;
  readonly creditMinor?: string;
}

export interface BalancedJournalEntry {
  readonly id: string;
  readonly currency: string;
  readonly lines: readonly JournalLine[];
  readonly memo: string;
}

export interface InvoiceLineInput {
  readonly description: string;
  readonly quantity: number;
  readonly unitPrice: MinorMoney;
  readonly taxRateBps: number;
}

export interface InvoiceLine {
  readonly id: string;
  readonly description: string;
  readonly quantity: number;
  readonly unitPrice: MinorMoney;
  readonly taxRateBps: number;
  readonly subtotalMinor: string;
  readonly taxMinor: string;
  readonly totalMinor: string;
}

export interface InvoicePayment {
  readonly id: string;
  readonly invoiceId: string;
  readonly amount: MinorMoney;
  readonly method: string;
  readonly idempotencyKey: string;
  readonly receivedAt: string;
}

export interface CreditNote {
  readonly id: string;
  readonly invoiceId: string;
  readonly amount: MinorMoney;
  readonly reason: string;
  readonly idempotencyKey: string;
  readonly issuedAt: string;
  readonly journal: BalancedJournalEntry;
}

export interface Invoice {
  readonly id: string;
  readonly invoiceNumber: string | null;
  readonly customerRef: string;
  readonly status: InvoiceStatus;
  readonly currency: string;
  readonly lines: readonly InvoiceLine[];
  readonly subtotalMinor: string;
  readonly taxMinor: string;
  readonly totalMinor: string;
  readonly paidMinor: string;
  readonly creditedMinor: string;
  readonly balanceDueMinor: string;
  readonly payments: readonly InvoicePayment[];
  readonly creditNotes: readonly CreditNote[];
  readonly createdAt: string;
  readonly issuedAt: string | null;
  readonly dueDate: string | null;
  readonly voidedAt: string | null;
  readonly voidReason: string | null;
  readonly memo: string;
}

export interface CreateInvoiceInput {
  readonly customerRef: string;
  readonly currency: string;
  readonly lines: readonly InvoiceLineInput[];
  readonly dueDate?: string;
  readonly memo?: string;
}

export interface RecordPaymentInput {
  readonly invoiceId: string;
  readonly amount: MinorMoney;
  readonly method: string;
  readonly idempotencyKey: string;
}

export interface IssueCreditNoteInput {
  readonly invoiceId: string;
  readonly amount: MinorMoney;
  readonly reason: string;
  readonly idempotencyKey: string;
}

export interface InvoiceListFilter {
  readonly status?: InvoiceStatus;
  readonly customerRef?: string;
}

export interface InvoicingOutboxEvent {
  readonly topic: InvoicingOutboxTopic;
  readonly idempotencyKey: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface ActorContext {
  readonly seatId: string;
  readonly capabilities: readonly string[];
}

export interface InvoicingAdapterConfig {
  readonly mode: AdapterMode;
  readonly fixturePath?: string;
  readonly fixture?: InvoicingTwinFixture;
  readonly liveBaseUrl?: string;
  readonly apiTokenEnv?: string;
  readonly timeoutMs?: number;
  readonly now?: () => string;
  readonly onOutboxEvent?: (ev: InvoicingOutboxEvent) => void;
}

export interface InvoicingTwinFixture {
  readonly schema: 'siso.twin-fixture/1';
  readonly block: 'invoicing';
  readonly version: string;
  readonly syntheticOnly: true;
  readonly currency: string;
  readonly nextSequence: number;
  readonly invoices: readonly Invoice[];
}

export interface InvoicingPort {
  createInvoice(actor: ActorContext, input: CreateInvoiceInput): Promise<Invoice>;
  issueInvoice(actor: ActorContext, invoiceId: string, idempotencyKey?: string): Promise<Invoice>;
  recordPayment(actor: ActorContext, input: RecordPaymentInput): Promise<Invoice>;
  voidInvoice(actor: ActorContext, invoiceId: string, reason: string): Promise<Invoice>;
  issueCreditNote(actor: ActorContext, input: IssueCreditNoteInput): Promise<CreditNote>;
  getInvoice(actor: ActorContext, invoiceId: string): Promise<Invoice>;
  listInvoices(actor: ActorContext, filter?: InvoiceListFilter): Promise<readonly Invoice[]>;
}

const INT_MINOR_RE = /^(?:0|[1-9][0-9]*)$/;
const ISO_4217_RE = /^[A-Z]{3}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ACCOUNT_RE = /^[a-z][a-z0-9:_-]{0,63}$/;
const BPS_DENOM = 10_000n;
const BPS_HALF = 5_000n;

function requireCap(actor: ActorContext, cap: InvoicingCapability): void {
  if (!actor.capabilities.includes(cap)) {
    throw new InvoicingAdapterError('DENIED', `seat "${actor.seatId}" lacks required capability "${cap}".`);
  }
}

function requireNonEmpty(value: unknown, what: string, maxChars: number): string {
  if (typeof value !== 'string') throw new InvoicingAdapterError('BAD_INPUT', `${what} must be a string.`);
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxChars) {
    throw new InvoicingAdapterError('BAD_INPUT', `${what} must be 1..${maxChars} characters.`);
  }
  return trimmed;
}

function parseIsoCurrency(value: unknown, what: string): string {
  if (typeof value !== 'string' || !ISO_4217_RE.test(value)) {
    throw new InvoicingAdapterError('BAD_INPUT', `${what} must be an ISO 4217 uppercase 3-letter code.`);
  }
  return value;
}

function parseIntMinorString(value: unknown, what: string): bigint {
  if (typeof value !== 'string' || !INT_MINOR_RE.test(value)) {
    throw new InvoicingAdapterError('BAD_INPUT', `${what} must be a canonical non-negative integer string.`);
  }
  return BigInt(value);
}

/** Strict `int-string+iso4217` parser rejecting JS numbers, floats, signs, whitespace, and invalid currency codes. */
export function parseMinorMoney(input: unknown, opts?: { readonly positive?: boolean }): MinorMoney {
  if (!isRecord(input)) {
    throw new InvoicingAdapterError('BAD_INPUT', 'money must be an object with amountMinor and currency.');
  }
  const amount = parseIntMinorString(input['amountMinor'], 'amountMinor');
  if (opts?.positive === true && amount <= 0n) {
    throw new InvoicingAdapterError('BAD_INPUT', 'amountMinor must be greater than 0.');
  }
  const currency = parseIsoCurrency(input['currency'], 'currency');
  return Object.freeze({ amountMinor: amount.toString(), currency });
}

function validateIdempotencyKey(key: string): string {
  return requireNonEmpty(key, 'idempotencyKey', INVOICING_LIMITS.maxIdempotencyKeyChars);
}

function roundTaxHalfUp(subtotal: bigint, taxRateBps: number): bigint {
  return (subtotal * BigInt(taxRateBps) + BPS_HALF) / BPS_DENOM;
}

/** Exact BigInt calculation of invoice line items, subtotal, tax (half-up bps), and total. */
export function calculateInvoiceTotals(
  currencyInput: string,
  lineInputs: readonly InvoiceLineInput[],
): {
  readonly currency: string;
  readonly lines: readonly InvoiceLine[];
  readonly subtotalMinor: string;
  readonly taxMinor: string;
  readonly totalMinor: string;
} {
  const currency = parseIsoCurrency(currencyInput, 'currency');
  if (lineInputs.length === 0 || lineInputs.length > INVOICING_LIMITS.maxLines) {
    throw new InvoicingAdapterError('BAD_INPUT', `lines must contain 1..${INVOICING_LIMITS.maxLines} items.`);
  }
  let subtotal = 0n;
  let tax = 0n;
  const lines: InvoiceLine[] = [];
  for (let i = 0; i < lineInputs.length; i++) {
    const raw = lineInputs[i];
    if (!raw) throw new InvoicingAdapterError('BAD_INPUT', `line ${i + 1} is missing.`);
    const description = requireNonEmpty(raw.description, `line ${i + 1} description`, INVOICING_LIMITS.maxDescriptionChars);
    if (typeof raw.quantity !== 'number' || !Number.isSafeInteger(raw.quantity) || raw.quantity <= 0) {
      throw new InvoicingAdapterError('BAD_INPUT', `line ${i + 1} quantity must be a positive safe integer.`);
    }
    const unitPrice = parseMinorMoney(raw.unitPrice);
    if (unitPrice.currency !== currency) {
      throw new InvoicingAdapterError('CURRENCY_MISMATCH', `line ${i + 1} currency ${unitPrice.currency} != ${currency}.`);
    }
    if (
      typeof raw.taxRateBps !== 'number' || !Number.isSafeInteger(raw.taxRateBps)
      || raw.taxRateBps < 0 || raw.taxRateBps > INVOICING_LIMITS.maxTaxRateBps
    ) {
      throw new InvoicingAdapterError('BAD_INPUT', `line ${i + 1} taxRateBps must be integer 0..${INVOICING_LIMITS.maxTaxRateBps}.`);
    }
    const lineSub = BigInt(raw.quantity) * BigInt(unitPrice.amountMinor);
    const lineTax = roundTaxHalfUp(lineSub, raw.taxRateBps);
    const lineTotal = lineSub + lineTax;
    subtotal += lineSub;
    tax += lineTax;
    lines.push(Object.freeze({
      id: `line-${i + 1}`,
      description,
      quantity: raw.quantity,
      unitPrice,
      taxRateBps: raw.taxRateBps,
      subtotalMinor: lineSub.toString(),
      taxMinor: lineTax.toString(),
      totalMinor: lineTotal.toString(),
    }));
  }
  return Object.freeze({
    currency,
    lines: Object.freeze(lines),
    subtotalMinor: subtotal.toString(),
    taxMinor: tax.toString(),
    totalMinor: (subtotal + tax).toString(),
  });
}

/** Validates that a double-entry journal has >= 2 valid lines, ISO currency, and debits === credits in BigInt. */
export function assertBalancedJournal(entry: BalancedJournalEntry): BalancedJournalEntry {
  const id = requireNonEmpty(entry.id, 'journal.id', 160);
  const currency = parseIsoCurrency(entry.currency, 'journal.currency');
  const memo = requireNonEmpty(entry.memo, 'journal.memo', INVOICING_LIMITS.maxMemoChars);
  if (entry.lines.length < 2) {
    throw new InvoicingAdapterError('UNBALANCED_JOURNAL', `journal ${id} requires at least two lines.`);
  }
  let debits = 0n;
  let credits = 0n;
  const normalized: JournalLine[] = [];
  for (let i = 0; i < entry.lines.length; i++) {
    const line = entry.lines[i];
    if (!line || !ACCOUNT_RE.test(line.account)) {
      throw new InvoicingAdapterError('UNBALANCED_JOURNAL', `journal ${id} line ${i + 1} has invalid account.`);
    }
    const hasDebit = line.debitMinor !== undefined;
    const hasCredit = line.creditMinor !== undefined;
    if (hasDebit === hasCredit) {
      throw new InvoicingAdapterError('UNBALANCED_JOURNAL', `journal ${id} line ${i + 1} needs exactly one debit or credit.`);
    }
    const d = hasDebit ? parseIntMinorString(line.debitMinor, `journal ${id} debitMinor`) : 0n;
    const c = hasCredit ? parseIntMinorString(line.creditMinor, `journal ${id} creditMinor`) : 0n;
    if (d === 0n && c === 0n) {
      throw new InvoicingAdapterError('UNBALANCED_JOURNAL', `journal ${id} line ${i + 1} amount must be positive.`);
    }
    debits += d;
    credits += c;
    normalized.push(Object.freeze(
      hasDebit ? { account: line.account, debitMinor: d.toString() } : { account: line.account, creditMinor: c.toString() },
    ));
  }
  if (debits !== credits) {
    throw new InvoicingAdapterError('UNBALANCED_JOURNAL', `journal ${id} debits ${debits.toString()} !== credits ${credits.toString()}.`);
  }
  return Object.freeze({ id, currency, memo, lines: Object.freeze(normalized) });
}

function buildIssueJournal(inv: Invoice): BalancedJournalEntry | null {
  const total = BigInt(inv.totalMinor);
  if (total === 0n) return null;
  const subtotal = BigInt(inv.subtotalMinor);
  const tax = BigInt(inv.taxMinor);
  const lines: JournalLine[] = [{ account: 'accounts_receivable', debitMinor: total.toString() }];
  if (subtotal > 0n) lines.push({ account: 'revenue:invoicing', creditMinor: subtotal.toString() });
  if (tax > 0n) lines.push({ account: 'tax:payable', creditMinor: tax.toString() });
  return assertBalancedJournal({
    id: `jrn-issue-${inv.invoiceNumber ?? inv.id}`,
    currency: inv.currency,
    memo: `Issue invoice ${inv.invoiceNumber ?? inv.id}`,
    lines,
  });
}

function buildPaymentJournal(inv: Invoice, pay: InvoicePayment): BalancedJournalEntry {
  return assertBalancedJournal({
    id: `jrn-pay-${pay.id}`,
    currency: inv.currency,
    memo: `Payment ${pay.id} for invoice ${inv.invoiceNumber ?? inv.id}`,
    lines: [
      { account: 'cash:operating', debitMinor: pay.amount.amountMinor },
      { account: 'accounts_receivable', creditMinor: pay.amount.amountMinor },
    ],
  });
}

function buildCreditNoteJournal(inv: Invoice, cnId: string, amountMinor: string): BalancedJournalEntry {
  return assertBalancedJournal({
    id: `jrn-cn-${cnId}`,
    currency: inv.currency,
    memo: `Credit note ${cnId} for invoice ${inv.invoiceNumber ?? inv.id}`,
    lines: [
      { account: 'revenue:credit_notes', debitMinor: amountMinor },
      { account: 'cash:operating', creditMinor: amountMinor },
    ],
  });
}

function cloneInvoice(inv: Invoice): Invoice {
  return Object.freeze({
    ...inv,
    lines: Object.freeze(inv.lines.map((l) => Object.freeze({ ...l, unitPrice: Object.freeze({ ...l.unitPrice }) }))),
    payments: Object.freeze(inv.payments.map((p) => Object.freeze({ ...p, amount: Object.freeze({ ...p.amount }) }))),
    creditNotes: Object.freeze(inv.creditNotes.map((cn) => Object.freeze({
      ...cn,
      amount: Object.freeze({ ...cn.amount }),
      journal: Object.freeze({ ...cn.journal, lines: Object.freeze(cn.journal.lines.map((j) => Object.freeze({ ...j }))) }),
    }))),
  });
}

function parseStatus(v: unknown): InvoiceStatus {
  const s = asString(v, 'invoice.status');
  switch (s) {
    case 'draft':
    case 'issued':
    case 'paid':
    case 'void':
      return s;
    default:
      throw new InvoicingAdapterError('BAD_INPUT', `invalid invoice status "${s}".`);
  }
}

function asString(v: unknown, what: string): string {
  if (typeof v !== 'string') throw new InvoicingAdapterError('BAD_INPUT', `${what} must be a string.`);
  return v;
}

function asNullableString(v: unknown, what: string): string | null {
  if (v === null) return null;
  return asString(v, what);
}

function decodeJournal(raw: unknown): BalancedJournalEntry {
  if (!isRecord(raw)) throw new InvoicingAdapterError('BAD_INPUT', 'journal must be an object.');
  const rawLines = raw['lines'];
  if (!Array.isArray(rawLines)) throw new InvoicingAdapterError('BAD_INPUT', 'journal.lines must be an array.');
  const lines: JournalLine[] = rawLines.map((item, idx) => {
    if (!isRecord(item)) throw new InvoicingAdapterError('BAD_INPUT', `journal line ${idx + 1} must be an object.`);
    const account = asString(item['account'], `journal.lines[${idx}].account`);
    const d = item['debitMinor'];
    const c = item['creditMinor'];
    return {
      account,
      ...(d !== undefined ? { debitMinor: asString(d, `journal.lines[${idx}].debitMinor`) } : {}),
      ...(c !== undefined ? { creditMinor: asString(c, `journal.lines[${idx}].creditMinor`) } : {}),
    };
  });
  return assertBalancedJournal({
    id: asString(raw['id'], 'journal.id'),
    currency: asString(raw['currency'], 'journal.currency'),
    memo: asString(raw['memo'], 'journal.memo'),
    lines,
  });
}

function decodeLine(raw: unknown, idx: number, invoiceCurrency: string): InvoiceLine {
  if (!isRecord(raw)) throw new InvoicingAdapterError('BAD_INPUT', `line ${idx + 1} must be an object.`);
  const id = requireNonEmpty(raw['id'], `lines[${idx}].id`, 80);
  const description = requireNonEmpty(raw['description'], `lines[${idx}].description`, INVOICING_LIMITS.maxDescriptionChars);
  const quantity = raw['quantity'];
  if (typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity <= 0) {
    throw new InvoicingAdapterError('BAD_INPUT', `lines[${idx}].quantity must be a positive safe integer.`);
  }
  const unitPrice = parseMinorMoney(raw['unitPrice']);
  if (unitPrice.currency !== invoiceCurrency) {
    throw new InvoicingAdapterError('CURRENCY_MISMATCH', `lines[${idx}] currency mismatch.`);
  }
  const taxRateBps = raw['taxRateBps'];
  if (typeof taxRateBps !== 'number' || !Number.isSafeInteger(taxRateBps) || taxRateBps < 0 || taxRateBps > INVOICING_LIMITS.maxTaxRateBps) {
    throw new InvoicingAdapterError('BAD_INPUT', `lines[${idx}].taxRateBps must be integer 0..${INVOICING_LIMITS.maxTaxRateBps}.`);
  }
  const expectedSub = BigInt(quantity) * BigInt(unitPrice.amountMinor);
  const expectedTax = roundTaxHalfUp(expectedSub, taxRateBps);
  const expectedTot = expectedSub + expectedTax;
  const sub = parseIntMinorString(raw['subtotalMinor'], `lines[${idx}].subtotalMinor`);
  const tax = parseIntMinorString(raw['taxMinor'], `lines[${idx}].taxMinor`);
  const tot = parseIntMinorString(raw['totalMinor'], `lines[${idx}].totalMinor`);
  if (sub !== expectedSub || tax !== expectedTax || tot !== expectedTot) {
    throw new InvoicingAdapterError('BAD_INPUT', `lines[${idx}] totals do not match integer arithmetic.`);
  }
  return Object.freeze({
    id, description, quantity, unitPrice, taxRateBps,
    subtotalMinor: sub.toString(), taxMinor: tax.toString(), totalMinor: tot.toString(),
  });
}

function decodePayment(raw: unknown, idx: number, invoiceId: string, invoiceCurrency: string): InvoicePayment {
  if (!isRecord(raw)) throw new InvoicingAdapterError('BAD_INPUT', `payments[${idx}] must be an object.`);
  const amount = parseMinorMoney(raw['amount'], { positive: true });
  if (amount.currency !== invoiceCurrency) {
    throw new InvoicingAdapterError('CURRENCY_MISMATCH', `payments[${idx}] currency mismatch.`);
  }
  const pInvoiceId = asString(raw['invoiceId'], `payments[${idx}].invoiceId`);
  if (pInvoiceId !== invoiceId) {
    throw new InvoicingAdapterError('BAD_INPUT', `payments[${idx}].invoiceId mismatch.`);
  }
  return Object.freeze({
    id: requireNonEmpty(raw['id'], `payments[${idx}].id`, 80),
    invoiceId: pInvoiceId,
    amount,
    method: requireNonEmpty(raw['method'], `payments[${idx}].method`, 64),
    idempotencyKey: validateIdempotencyKey(asString(raw['idempotencyKey'], `payments[${idx}].idempotencyKey`)),
    receivedAt: requireNonEmpty(raw['receivedAt'], `payments[${idx}].receivedAt`, 64),
  });
}

function decodeCreditNote(raw: unknown, invoiceId?: string, invoiceCurrency?: string): CreditNote {
  if (!isRecord(raw)) throw new InvoicingAdapterError('BAD_INPUT', 'creditNote must be an object.');
  const cnInvoiceId = requireNonEmpty(raw['invoiceId'], 'creditNote.invoiceId', 80);
  if (invoiceId !== undefined && cnInvoiceId !== invoiceId) {
    throw new InvoicingAdapterError('BAD_INPUT', 'creditNote.invoiceId mismatch.');
  }
  const amount = parseMinorMoney(raw['amount'], { positive: true });
  if (invoiceCurrency !== undefined && amount.currency !== invoiceCurrency) {
    throw new InvoicingAdapterError('CURRENCY_MISMATCH', 'creditNote currency mismatch.');
  }
  const journal = decodeJournal(raw['journal']);
  if (journal.currency !== amount.currency) {
    throw new InvoicingAdapterError('CURRENCY_MISMATCH', 'creditNote journal currency mismatch.');
  }
  return Object.freeze({
    id: requireNonEmpty(raw['id'], 'creditNote.id', 80),
    invoiceId: cnInvoiceId,
    amount,
    reason: requireNonEmpty(raw['reason'], 'creditNote.reason', INVOICING_LIMITS.maxMemoChars),
    idempotencyKey: validateIdempotencyKey(asString(raw['idempotencyKey'], 'creditNote.idempotencyKey')),
    issuedAt: requireNonEmpty(raw['issuedAt'], 'creditNote.issuedAt', 64),
    journal,
  });
}

function decodeInvoice(raw: unknown): Invoice {
  if (!isRecord(raw)) throw new InvoicingAdapterError('BAD_INPUT', 'invoice must be an object.');
  const id = requireNonEmpty(raw['id'], 'invoice.id', 80);
  const currency = parseIsoCurrency(raw['currency'], 'invoice.currency');
  const status = parseStatus(raw['status']);
  const rawLines = raw['lines'];
  if (!Array.isArray(rawLines) || rawLines.length === 0) {
    throw new InvoicingAdapterError('BAD_INPUT', 'invoice.lines must be a non-empty array.');
  }
  const lines = rawLines.map((l, i) => decodeLine(l, i, currency));
  const sumSub = lines.reduce((acc, l) => acc + BigInt(l.subtotalMinor), 0n);
  const sumTax = lines.reduce((acc, l) => acc + BigInt(l.taxMinor), 0n);
  const subtotal = parseIntMinorString(raw['subtotalMinor'], 'invoice.subtotalMinor');
  const tax = parseIntMinorString(raw['taxMinor'], 'invoice.taxMinor');
  const total = parseIntMinorString(raw['totalMinor'], 'invoice.totalMinor');
  if (subtotal !== sumSub || tax !== sumTax || total !== sumSub + sumTax) {
    throw new InvoicingAdapterError('BAD_INPUT', `invoice ${id} totals do not match line sums.`);
  }
  const rawPayments = raw['payments'];
  if (!Array.isArray(rawPayments)) throw new InvoicingAdapterError('BAD_INPUT', 'invoice.payments must be an array.');
  const payments = rawPayments.map((p, i) => decodePayment(p, i, id, currency));
  const sumPaid = payments.reduce((acc, p) => acc + BigInt(p.amount.amountMinor), 0n);
  const paid = parseIntMinorString(raw['paidMinor'], 'invoice.paidMinor');
  if (paid !== sumPaid || paid > total) {
    throw new InvoicingAdapterError('BAD_INPUT', `invoice ${id} paidMinor violates payment sum or total.`);
  }
  const rawCredits = raw['creditNotes'];
  if (!Array.isArray(rawCredits)) throw new InvoicingAdapterError('BAD_INPUT', 'invoice.creditNotes must be an array.');
  const creditNotes = rawCredits.map((c) => decodeCreditNote(c, id, currency));
  const sumCredited = creditNotes.reduce((acc, c) => acc + BigInt(c.amount.amountMinor), 0n);
  const credited = parseIntMinorString(raw['creditedMinor'], 'invoice.creditedMinor');
  if (credited !== sumCredited || credited > paid) {
    throw new InvoicingAdapterError('BAD_INPUT', `invoice ${id} creditedMinor violates credit notes or paidMinor.`);
  }
  const balanceDue = parseIntMinorString(raw['balanceDueMinor'], 'invoice.balanceDueMinor');
  const expectedBalance = status === 'void' ? 0n : total - paid;
  if (balanceDue !== expectedBalance) {
    throw new InvoicingAdapterError('BAD_INPUT', `invoice ${id} balanceDueMinor does not match expected balance.`);
  }
  const invoiceNumber = asNullableString(raw['invoiceNumber'], 'invoice.invoiceNumber');
  if (status === 'paid' && (paid !== total || balanceDue !== 0n)) {
    throw new InvoicingAdapterError('BAD_INPUT', `invoice ${id} paid status requires paid === total and zero balance.`);
  }
  if (status === 'draft' && (invoiceNumber !== null || paid !== 0n)) {
    throw new InvoicingAdapterError('BAD_INPUT', `invoice ${id} draft cannot have invoiceNumber or payments.`);
  }
  if (status === 'void' && paid !== 0n) {
    throw new InvoicingAdapterError('BAD_INPUT', `invoice ${id} void cannot have payments.`);
  }
  return cloneInvoice({
    id,
    invoiceNumber,
    customerRef: requireNonEmpty(raw['customerRef'], 'invoice.customerRef', 120),
    status,
    currency,
    lines,
    subtotalMinor: subtotal.toString(),
    taxMinor: tax.toString(),
    totalMinor: total.toString(),
    paidMinor: paid.toString(),
    creditedMinor: credited.toString(),
    balanceDueMinor: balanceDue.toString(),
    payments,
    creditNotes,
    createdAt: requireNonEmpty(raw['createdAt'], 'invoice.createdAt', 64),
    issuedAt: asNullableString(raw['issuedAt'], 'invoice.issuedAt'),
    dueDate: asNullableString(raw['dueDate'], 'invoice.dueDate'),
    voidedAt: asNullableString(raw['voidedAt'], 'invoice.voidedAt'),
    voidReason: asNullableString(raw['voidReason'], 'invoice.voidReason'),
    memo: asString(raw['memo'], 'invoice.memo'),
  });
}

function validateFixture(raw: unknown): InvoicingTwinFixture {
  if (!isRecord(raw)) throw new InvoicingAdapterError('BAD_INPUT', 'invoicing twin fixture must be a JSON object.');
  if (raw['schema'] !== 'siso.twin-fixture/1' || raw['block'] !== 'invoicing' || raw['syntheticOnly'] !== true) {
    throw new InvoicingAdapterError('BAD_INPUT', 'fixture must declare siso.twin-fixture/1, block=invoicing, syntheticOnly=true.');
  }
  const currency = parseIsoCurrency(raw['currency'], 'fixture.currency');
  const nextSequence = raw['nextSequence'];
  if (typeof nextSequence !== 'number' || !Number.isSafeInteger(nextSequence) || nextSequence < 1) {
    throw new InvoicingAdapterError('BAD_INPUT', 'fixture.nextSequence must be a positive safe integer.');
  }
  const rawInvoices = raw['invoices'];
  if (!Array.isArray(rawInvoices)) throw new InvoicingAdapterError('BAD_INPUT', 'fixture.invoices must be an array.');
  const invoices = rawInvoices.map(decodeInvoice);
  const seenIds = new Set<string>();
  const seenNumbers = new Set<string>();
  for (const inv of invoices) {
    if (seenIds.has(inv.id)) throw new InvoicingAdapterError('BAD_INPUT', `duplicate fixture invoice id "${inv.id}".`);
    seenIds.add(inv.id);
    if (inv.invoiceNumber !== null) {
      if (seenNumbers.has(inv.invoiceNumber)) {
        throw new InvoicingAdapterError('BAD_INPUT', `duplicate fixture invoiceNumber "${inv.invoiceNumber}".`);
      }
      seenNumbers.add(inv.invoiceNumber);
    }
  }
  return Object.freeze({
    schema: 'siso.twin-fixture/1',
    block: 'invoicing',
    version: requireNonEmpty(raw['version'], 'fixture.version', 32),
    syntheticOnly: true,
    currency,
    nextSequence,
    invoices: Object.freeze(invoices),
  });
}

/** Loads and validates a synthetic invoicing twin fixture from disk. */
export function loadInvoicingTwinFixture(fixturePath: string = DEFAULT_INVOICING_FIXTURE_PATH): InvoicingTwinFixture {
  return validateFixture(parseJson(readFileSync(fixturePath, 'utf8')));
}

function validateDueDate(dueDate: string | undefined): string | null {
  if (dueDate === undefined) return null;
  if (!ISO_DATE_RE.test(dueDate)) throw new InvoicingAdapterError('BAD_INPUT', 'dueDate must be YYYY-MM-DD.');
  return dueDate;
}

function validateMemo(memo: string | undefined): string {
  if (memo === undefined) return '';
  if (memo.length > INVOICING_LIMITS.maxMemoChars) {
    throw new InvoicingAdapterError('BAD_INPUT', `memo must be <= ${INVOICING_LIMITS.maxMemoChars} characters.`);
  }
  return memo.trim();
}

function hashRequest(parts: Readonly<Record<string, string>>): string {
  return sha256(JSON.stringify(parts));
}

function formatInvoiceNumber(seq: number): string {
  return `INV-${String(seq).padStart(4, '0')}`;
}

function maxSequenceFromInvoices(invoices: readonly Invoice[]): number {
  let maxSeq = 0;
  for (const inv of invoices) {
    const match = inv.invoiceNumber !== null ? /^INV-(\d+)$/.exec(inv.invoiceNumber) : null;
    if (match?.[1] !== undefined) maxSeq = Math.max(maxSeq, Number(match[1]));
  }
  return maxSeq;
}

/** Deterministic offline invoicing twin (100% synthetic, BigInt minor units, balanced journal outbox events). */
export function createInvoicingTwin(
  opts?: Omit<InvoicingAdapterConfig, 'mode' | 'liveBaseUrl' | 'apiTokenEnv' | 'timeoutMs'>,
): InvoicingPort {
  const fixture = opts?.fixture ?? loadInvoicingTwinFixture(opts?.fixturePath ?? DEFAULT_INVOICING_FIXTURE_PATH);
  const now = opts?.now ?? (() => new Date().toISOString());
  const store = new Map<string, Invoice>(fixture.invoices.map((inv) => [inv.id, cloneInvoice(inv)]));
  const issueKeys = new Map<string, { readonly hash: string; readonly invoiceId: string }>();
  const paymentKeys = new Map<string, { readonly hash: string; readonly invoiceId: string; readonly invoice: Invoice }>();
  const creditKeys = new Map<string, { readonly hash: string; readonly creditNote: CreditNote }>();

  let nextInvSeq = Math.max(fixture.nextSequence, maxSequenceFromInvoices(fixture.invoices) + 1);
  let nextInvId = 2000;
  let nextPayId = 2000;
  let nextCnId = 2000;

  for (const inv of fixture.invoices) {
    for (const p of inv.payments) {
      const hash = hashRequest({
        op: 'payment', invoiceId: inv.id, amountMinor: p.amount.amountMinor, currency: p.amount.currency, method: p.method,
      });
      paymentKeys.set(p.idempotencyKey, { hash, invoiceId: inv.id, invoice: cloneInvoice(inv) });
    }
    for (const cn of inv.creditNotes) {
      const hash = hashRequest({
        op: 'credit', invoiceId: inv.id, amountMinor: cn.amount.amountMinor, currency: cn.amount.currency, reason: cn.reason,
      });
      creditKeys.set(cn.idempotencyKey, { hash, creditNote: cn });
    }
  }

  const getOrThrow = (invoiceId: string): Invoice => {
    const id = requireNonEmpty(invoiceId, 'invoiceId', 80);
    const inv = store.get(id);
    if (!inv) throw new InvoicingAdapterError('NOT_FOUND', `invoice "${id}" not found.`);
    return inv;
  };

  return {
    async createInvoice(actor, input) {
      requireCap(actor, 'invoices.issue');
      const customerRef = requireNonEmpty(input.customerRef, 'customerRef', 120);
      const totals = calculateInvoiceTotals(input.currency, input.lines);
      const dueDate = validateDueDate(input.dueDate);
      const memo = validateMemo(input.memo);
      const id = `inv-${nextInvId++}`;
      const inv = cloneInvoice({
        id,
        invoiceNumber: null,
        customerRef,
        status: 'draft',
        currency: totals.currency,
        lines: totals.lines,
        subtotalMinor: totals.subtotalMinor,
        taxMinor: totals.taxMinor,
        totalMinor: totals.totalMinor,
        paidMinor: '0',
        creditedMinor: '0',
        balanceDueMinor: totals.totalMinor,
        payments: [],
        creditNotes: [],
        createdAt: now(),
        issuedAt: null,
        dueDate,
        voidedAt: null,
        voidReason: null,
        memo,
      });
      store.set(id, inv);
      return cloneInvoice(inv);
    },

    async issueInvoice(actor, invoiceId, idempotencyKey) {
      requireCap(actor, 'invoices.issue');
      const key = idempotencyKey !== undefined ? validateIdempotencyKey(idempotencyKey) : null;
      const cleanId = requireNonEmpty(invoiceId, 'invoiceId', 80);
      if (key !== null) {
        const reqHash = hashRequest({ op: 'issue', invoiceId: cleanId });
        const prior = issueKeys.get(key);
        if (prior !== undefined) {
          if (prior.hash !== reqHash) throw new InvoicingAdapterError('IDEMPOTENCY_CONFLICT', `key "${key}" reused.`);
          return cloneInvoice(getOrThrow(prior.invoiceId));
        }
      }
      const inv = getOrThrow(cleanId);
      if (inv.status !== 'draft') {
        throw new InvoicingAdapterError('INVALID_STATE', `invoice "${inv.id}" is "${inv.status}" and cannot be issued.`);
      }
      const invoiceNumber = formatInvoiceNumber(nextInvSeq++);
      const issuedAt = now();
      const next = cloneInvoice({ ...inv, invoiceNumber, status: 'issued', issuedAt });
      const journal = buildIssueJournal(next);
      const eventKey = key ?? `issue:${next.id}`;
      store.set(next.id, next);
      if (key !== null) issueKeys.set(key, { hash: hashRequest({ op: 'issue', invoiceId: next.id }), invoiceId: next.id });
      opts?.onOutboxEvent?.({
        topic: 'invoice.issued',
        idempotencyKey: eventKey,
        payload: {
          invoiceId: next.id,
          invoiceNumber,
          customerRef: next.customerRef,
          currency: next.currency,
          totalMinor: next.totalMinor,
          issuedAt,
          journal,
        },
      });
      return cloneInvoice(next);
    },

    async recordPayment(actor, input) {
      requireCap(actor, 'invoices.issue');
      const invoiceId = requireNonEmpty(input.invoiceId, 'invoiceId', 80);
      const amount = parseMinorMoney(input.amount, { positive: true });
      const method = requireNonEmpty(input.method, 'method', 64);
      const key = validateIdempotencyKey(input.idempotencyKey);
      const reqHash = hashRequest({
        op: 'payment', invoiceId, amountMinor: amount.amountMinor, currency: amount.currency, method,
      });
      const prior = paymentKeys.get(key);
      if (prior !== undefined) {
        if (prior.hash !== reqHash) throw new InvoicingAdapterError('IDEMPOTENCY_CONFLICT', `key "${key}" reused.`);
        return cloneInvoice(prior.invoice);
      }
      const inv = getOrThrow(invoiceId);
      if (inv.status !== 'issued') {
        throw new InvoicingAdapterError('INVALID_STATE', `invoice "${inv.id}" is "${inv.status}" and cannot accept payments.`);
      }
      if (amount.currency !== inv.currency) {
        throw new InvoicingAdapterError('CURRENCY_MISMATCH', `payment ${amount.currency} != invoice ${inv.currency}.`);
      }
      const amtBig = BigInt(amount.amountMinor);
      const balanceBig = BigInt(inv.totalMinor) - BigInt(inv.paidMinor);
      if (amtBig > balanceBig) {
        throw new InvoicingAdapterError('OVERPAYMENT', `payment ${amount.amountMinor} exceeds balance ${balanceBig.toString()}.`);
      }
      const pay: InvoicePayment = Object.freeze({
        id: `pay-${nextPayId++}`, invoiceId: inv.id, amount, method, idempotencyKey: key, receivedAt: now(),
      });
      const nextPaid = BigInt(inv.paidMinor) + amtBig;
      const nextBalance = BigInt(inv.totalMinor) - nextPaid;
      const nextStatus: InvoiceStatus = nextBalance === 0n ? 'paid' : 'issued';
      const next = cloneInvoice({
        ...inv,
        status: nextStatus,
        paidMinor: nextPaid.toString(),
        balanceDueMinor: nextBalance.toString(),
        payments: [...inv.payments, pay],
      });
      const journal = buildPaymentJournal(next, pay);
      store.set(next.id, next);
      paymentKeys.set(key, { hash: reqHash, invoiceId: next.id, invoice: cloneInvoice(next) });
      opts?.onOutboxEvent?.({
        topic: 'invoice.payment.received',
        idempotencyKey: key,
        payload: {
          invoiceId: next.id,
          invoiceNumber: next.invoiceNumber,
          paymentId: pay.id,
          amount,
          method,
          status: next.status,
          balanceDueMinor: next.balanceDueMinor,
          journal,
        },
      });
      return cloneInvoice(next);
    },

    async voidInvoice(actor, invoiceId, reason) {
      requireCap(actor, 'invoices.void');
      const cleanReason = requireNonEmpty(reason, 'reason', INVOICING_LIMITS.maxMemoChars);
      const inv = getOrThrow(invoiceId);
      if (inv.status === 'void') {
        throw new InvoicingAdapterError('INVALID_STATE', `invoice "${inv.id}" is already void.`);
      }
      if (inv.status === 'paid' || BigInt(inv.paidMinor) > 0n) {
        throw new InvoicingAdapterError('INVALID_STATE', `invoice "${inv.id}" has payments; use issueCreditNote instead.`);
      }
      const next = cloneInvoice({
        ...inv, status: 'void', balanceDueMinor: '0', voidedAt: now(), voidReason: cleanReason,
      });
      store.set(next.id, next);
      return cloneInvoice(next);
    },

    async issueCreditNote(actor, input) {
      requireCap(actor, 'invoices.void');
      const invoiceId = requireNonEmpty(input.invoiceId, 'invoiceId', 80);
      const amount = parseMinorMoney(input.amount, { positive: true });
      const reason = requireNonEmpty(input.reason, 'reason', INVOICING_LIMITS.maxMemoChars);
      const key = validateIdempotencyKey(input.idempotencyKey);
      const reqHash = hashRequest({
        op: 'credit', invoiceId, amountMinor: amount.amountMinor, currency: amount.currency, reason,
      });
      const prior = creditKeys.get(key);
      if (prior !== undefined) {
        if (prior.hash !== reqHash) throw new InvoicingAdapterError('IDEMPOTENCY_CONFLICT', `key "${key}" reused.`);
        return prior.creditNote;
      }
      const inv = getOrThrow(invoiceId);
      if (inv.status === 'draft' || inv.status === 'void' || BigInt(inv.paidMinor) === 0n) {
        throw new InvoicingAdapterError('INVALID_STATE', `invoice "${inv.id}" has no paid balance to credit.`);
      }
      if (amount.currency !== inv.currency) {
        throw new InvoicingAdapterError('CURRENCY_MISMATCH', `credit note ${amount.currency} != invoice ${inv.currency}.`);
      }
      const amtBig = BigInt(amount.amountMinor);
      const remaining = BigInt(inv.paidMinor) - BigInt(inv.creditedMinor);
      if (amtBig > remaining) {
        throw new InvoicingAdapterError('CREDIT_EXCEEDS_PAID', `credit ${amount.amountMinor} exceeds refundable ${remaining.toString()}.`);
      }
      const cnId = `cn-${nextCnId++}`;
      const journal = buildCreditNoteJournal(inv, cnId, amount.amountMinor);
      const creditNote: CreditNote = Object.freeze({
        id: cnId, invoiceId: inv.id, amount, reason, idempotencyKey: key, issuedAt: now(), journal,
      });
      const next = cloneInvoice({
        ...inv,
        creditedMinor: (BigInt(inv.creditedMinor) + amtBig).toString(),
        creditNotes: [...inv.creditNotes, creditNote],
      });
      store.set(next.id, next);
      creditKeys.set(key, { hash: reqHash, creditNote });
      return creditNote;
    },

    async getInvoice(actor, invoiceId) {
      requireCap(actor, 'invoices.read');
      return cloneInvoice(getOrThrow(invoiceId));
    },

    async listInvoices(actor, filter) {
      requireCap(actor, 'invoices.read');
      const items = [...store.values()].filter((inv) => {
        if (filter?.status !== undefined && inv.status !== filter.status) return false;
        if (filter?.customerRef !== undefined && inv.customerRef !== filter.customerRef) return false;
        return true;
      });
      return Object.freeze(items.map(cloneInvoice));
    },
  };
}

function validateBaseUrl(raw: string | undefined): string {
  const cleaned = raw?.trim().replace(/\/+$/, '') ?? '';
  if (!cleaned) throw new InvoicingAdapterError('MISCONFIGURED', 'live mode requires liveBaseUrl.');
  let parsed: URL;
  try { parsed = new URL(cleaned); } catch {
    throw new InvoicingAdapterError('MISCONFIGURED', 'liveBaseUrl must be a valid http(s) URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new InvoicingAdapterError('MISCONFIGURED', 'liveBaseUrl must use http: or https:.');
  }
  return cleaned;
}

function mapHttpError(status: number, op: string): InvoicingAdapterError {
  switch (status) {
    case 400:
    case 422:
      return new InvoicingAdapterError('BAD_INPUT', `HTTP ${status} during ${op}`);
    case 401:
    case 403:
      return new InvoicingAdapterError('DENIED', `HTTP ${status} during ${op}`);
    case 404:
      return new InvoicingAdapterError('NOT_FOUND', `HTTP ${status} during ${op}`);
    case 409:
      return new InvoicingAdapterError('IDEMPOTENCY_CONFLICT', `HTTP ${status} during ${op}`);
    default:
      return new InvoicingAdapterError('UPSTREAM', `HTTP ${status} during ${op}`);
  }
}

function isAbortLike(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('name' in err)) return false;
  return err.name === 'TimeoutError' || err.name === 'AbortError';
}

/** Unified invoicing adapter factory: switches cleanly between offline twin and HTTP live mode. */
export function createInvoicingAdapter(cfg: InvoicingAdapterConfig): InvoicingPort {
  if (cfg.mode === 'twin') {
    const twinOpts: Omit<InvoicingAdapterConfig, 'mode' | 'liveBaseUrl' | 'apiTokenEnv' | 'timeoutMs'> = {
      ...(cfg.fixturePath !== undefined ? { fixturePath: cfg.fixturePath } : {}),
      ...(cfg.fixture !== undefined ? { fixture: cfg.fixture } : {}),
      ...(cfg.now !== undefined ? { now: cfg.now } : {}),
      ...(cfg.onOutboxEvent !== undefined ? { onOutboxEvent: cfg.onOutboxEvent } : {}),
    };
    return createInvoicingTwin(twinOpts);
  }
  const base = validateBaseUrl(cfg.liveBaseUrl);
  const timeoutMs = cfg.timeoutMs ?? INVOICING_LIMITS.defaultTimeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new InvoicingAdapterError('MISCONFIGURED', 'timeoutMs must be a positive safe integer.');
  }
  const token = cfg.apiTokenEnv !== undefined ? (process.env[cfg.apiTokenEnv] ?? '') : '';
  const headers = (extra?: Readonly<Record<string, string>>): Record<string, string> => ({
    'content-type': 'application/json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...extra,
  });

  async function requestJson(
    path: string,
    op: string,
    init: { readonly method: 'GET' | 'POST'; readonly body?: unknown; readonly idempotencyKey?: string },
  ): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method: init.method,
        headers: headers(init.idempotencyKey !== undefined ? { 'idempotency-key': init.idempotencyKey } : undefined),
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (isAbortLike(err)) {
        throw new InvoicingAdapterError('UPSTREAM_TIMEOUT', `${op} timed out after ${timeoutMs}ms.`);
      }
      const msg = err instanceof Error ? err.message : 'network error';
      throw new InvoicingAdapterError('UPSTREAM', `${op} failed: ${msg}`);
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw mapHttpError(res.status, op);
    }
    const text = await res.text();
    try {
      return parseJson(text);
    } catch {
      throw new InvoicingAdapterError('UPSTREAM', `${op} returned invalid JSON.`);
    }
  }

  return {
    async createInvoice(actor, input) {
      requireCap(actor, 'invoices.issue');
      const customerRef = requireNonEmpty(input.customerRef, 'customerRef', 120);
      const totals = calculateInvoiceTotals(input.currency, input.lines);
      const dueDate = validateDueDate(input.dueDate);
      const memo = validateMemo(input.memo);
      const data = await requestJson('/api/v1/invoices', 'createInvoice', {
        method: 'POST',
        body: { customerRef, currency: totals.currency, lines: totals.lines, dueDate, memo },
      });
      return decodeInvoice(data);
    },

    async issueInvoice(actor, invoiceId, idempotencyKey) {
      requireCap(actor, 'invoices.issue');
      const id = requireNonEmpty(invoiceId, 'invoiceId', 80);
      const key = idempotencyKey !== undefined ? validateIdempotencyKey(idempotencyKey) : undefined;
      const data = await requestJson(`/api/v1/invoices/${encodeURIComponent(id)}/issue`, 'issueInvoice', {
        method: 'POST',
        ...(key !== undefined ? { idempotencyKey: key } : {}),
      });
      const inv = decodeInvoice(data);
      const journal = buildIssueJournal(inv);
      cfg.onOutboxEvent?.({
        topic: 'invoice.issued',
        idempotencyKey: key ?? `issue:${inv.id}`,
        payload: {
          invoiceId: inv.id,
          invoiceNumber: inv.invoiceNumber,
          customerRef: inv.customerRef,
          currency: inv.currency,
          totalMinor: inv.totalMinor,
          issuedAt: inv.issuedAt,
          journal,
        },
      });
      return inv;
    },

    async recordPayment(actor, input) {
      requireCap(actor, 'invoices.issue');
      const invoiceId = requireNonEmpty(input.invoiceId, 'invoiceId', 80);
      const amount = parseMinorMoney(input.amount, { positive: true });
      const method = requireNonEmpty(input.method, 'method', 64);
      const key = validateIdempotencyKey(input.idempotencyKey);
      const data = await requestJson(`/api/v1/invoices/${encodeURIComponent(invoiceId)}/payments`, 'recordPayment', {
        method: 'POST',
        idempotencyKey: key,
        body: { amount, method },
      });
      const inv = decodeInvoice(data);
      const matched = inv.payments.find((p) => p.idempotencyKey === key) ?? inv.payments.at(-1);
      if (matched) {
        const journal = buildPaymentJournal(inv, matched);
        cfg.onOutboxEvent?.({
          topic: 'invoice.payment.received',
          idempotencyKey: key,
          payload: {
            invoiceId: inv.id,
            invoiceNumber: inv.invoiceNumber,
            paymentId: matched.id,
            amount: matched.amount,
            method: matched.method,
            status: inv.status,
            balanceDueMinor: inv.balanceDueMinor,
            journal,
          },
        });
      }
      return inv;
    },

    async voidInvoice(actor, invoiceId, reason) {
      requireCap(actor, 'invoices.void');
      const id = requireNonEmpty(invoiceId, 'invoiceId', 80);
      const cleanReason = requireNonEmpty(reason, 'reason', INVOICING_LIMITS.maxMemoChars);
      const data = await requestJson(`/api/v1/invoices/${encodeURIComponent(id)}/void`, 'voidInvoice', {
        method: 'POST',
        body: { reason: cleanReason },
      });
      return decodeInvoice(data);
    },

    async issueCreditNote(actor, input) {
      requireCap(actor, 'invoices.void');
      const invoiceId = requireNonEmpty(input.invoiceId, 'invoiceId', 80);
      const amount = parseMinorMoney(input.amount, { positive: true });
      const reason = requireNonEmpty(input.reason, 'reason', INVOICING_LIMITS.maxMemoChars);
      const key = validateIdempotencyKey(input.idempotencyKey);
      const data = await requestJson(`/api/v1/invoices/${encodeURIComponent(invoiceId)}/credit-notes`, 'issueCreditNote', {
        method: 'POST',
        idempotencyKey: key,
        body: { amount, reason },
      });
      return decodeCreditNote(data, invoiceId);
    },

    async getInvoice(actor, invoiceId) {
      requireCap(actor, 'invoices.read');
      const id = requireNonEmpty(invoiceId, 'invoiceId', 80);
      const data = await requestJson(`/api/v1/invoices/${encodeURIComponent(id)}`, 'getInvoice', { method: 'GET' });
      return decodeInvoice(data);
    },

    async listInvoices(actor, filter) {
      requireCap(actor, 'invoices.read');
      const params = new URLSearchParams();
      if (filter?.status !== undefined) params.set('status', filter.status);
      if (filter?.customerRef !== undefined) params.set('customerRef', filter.customerRef);
      const qs = params.toString();
      const data = await requestJson(`/api/v1/invoices${qs ? `?${qs}` : ''}`, 'listInvoices', { method: 'GET' });
      if (!isRecord(data) || !Array.isArray(data['invoices'])) {
        throw new InvoicingAdapterError('UPSTREAM', 'listInvoices response missing invoices array.');
      }
      return Object.freeze(data['invoices'].map(decodeInvoice));
    },
  };
}
