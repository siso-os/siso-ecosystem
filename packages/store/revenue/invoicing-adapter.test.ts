// Unit tests for the native `invoicing` Software Store block (BigInt money, RBAC, lifecycle, ledger journals, live fetch).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_INVOICING_FIXTURE_PATH,
  INVOICING_LIMITS,
  InvoicingAdapterError,
  assertBalancedJournal,
  calculateInvoiceTotals,
  createInvoicingAdapter,
  createInvoicingTwin,
  loadInvoicingTwinFixture,
  parseMinorMoney,
  type ActorContext,
  type AdapterMode,
  type BalancedJournalEntry,
  type CreateInvoiceInput,
  type CreditNote,
  type Invoice,
  type InvoiceLine,
  type InvoiceLineInput,
  type InvoiceListFilter,
  type InvoicePayment,
  type InvoiceStatus,
  type InvoicingAdapterConfig,
  type InvoicingCapability,
  type InvoicingErrorCode,
  type InvoicingOutboxEvent,
  type InvoicingOutboxTopic,
  type InvoicingPort,
  type InvoicingTwinFixture,
  type IssueCreditNoteInput,
  type JournalLine,
  type MinorMoney,
  type RecordPaymentInput,
} from './invoicing-adapter.ts';

const NO_CAPS: ActorContext = { seatId: 'seat-none', capabilities: [] };
const READER: ActorContext = { seatId: 'seat-read', capabilities: ['invoices.read'] };
const ISSUER: ActorContext = { seatId: 'seat-issue', capabilities: ['invoices.read', 'invoices.issue'] };
const VOIDER: ActorContext = { seatId: 'seat-void', capabilities: ['invoices.read', 'invoices.void'] };
const FULL: ActorContext = { seatId: 'seat-full', capabilities: ['invoices.read', 'invoices.issue', 'invoices.void'] };

const hasCode = (expected: InvoicingErrorCode, msgPart?: string) => (err: unknown): boolean =>
  err instanceof InvoicingAdapterError
  && err.name === 'InvoicingAdapterError'
  && err.code === expected
  && (msgPart === undefined || err.message.includes(msgPart));

function makeClock(startIso = '2026-12-25T10:00:00Z'): () => string {
  let ms = Date.parse(startIso);
  return () => {
    const out = new Date(ms).toISOString();
    ms += 60_000;
    return out;
  };
}

function sumJournal(journal: BalancedJournalEntry): { readonly debits: bigint; readonly credits: bigint } {
  let debits = 0n;
  let credits = 0n;
  for (const line of journal.lines) {
    if (line.debitMinor !== undefined) debits += BigInt(line.debitMinor);
    if (line.creditMinor !== undefined) credits += BigInt(line.creditMinor);
  }
  return { debits, credits };
}

test('twin fixture loads synthetic invoicing seed and validates schema and integer invariants', async () => {
  const fixture: InvoicingTwinFixture = loadInvoicingTwinFixture(DEFAULT_INVOICING_FIXTURE_PATH);
  assert.equal(fixture.schema, 'siso.twin-fixture/1');
  assert.equal(fixture.block, 'invoicing');
  assert.equal(fixture.syntheticOnly, true);
  assert.equal(fixture.currency, 'USD');
  assert.equal(fixture.nextSequence, 3);
  assert.equal(fixture.invoices.length, 3);

  const statuses: readonly InvoiceStatus[] = fixture.invoices.map((inv) => inv.status);
  assert.deepEqual(statuses, ['paid', 'issued', 'draft']);
  assert.equal(fixture.invoices[0]?.invoiceNumber, 'INV-0001');
  assert.equal(fixture.invoices[1]?.balanceDueMinor, '33713');
  assert.equal(fixture.invoices[2]?.invoiceNumber, null);
  assert.equal(INVOICING_LIMITS.maxLines, 200);
  assert.equal(INVOICING_LIMITS.maxTaxRateBps, 10_000);
  assert.equal(INVOICING_LIMITS.defaultTimeoutMs, 5_000);
  assert.equal(INVOICING_LIMITS.maxMemoChars, 500);
  assert.equal(INVOICING_LIMITS.maxDescriptionChars, 240);

  const direct: InvoicingPort = createInvoicingAdapter({
    mode: 'twin',
    fixture: { ...fixture, invoices: [{ ...fixture.invoices[0], id: 'inv-custom-99' }] },
  });
  const customInv = await direct.getInvoice(READER, 'inv-custom-99');
  assert.equal(customInv.id, 'inv-custom-99');
  const bareTwin: InvoicingPort = createInvoicingTwin({ fixture });
  assert.equal((await bareTwin.listInvoices(READER)).length, 3);

  // Fixture validation rejects corrupt schema, totals, currency, duplicates, and bad field types
  const dir = mkdtempSync(join(tmpdir(), 'siso-inv-test-'));
  try {
    const writeFix = (name: string, data: unknown): string => {
      const p = join(dir, name);
      writeFileSync(p, JSON.stringify(data), 'utf8');
      return p;
    };
    const base: Record<string, unknown> = Object.fromEntries(Object.entries(structuredClone(fixture)));
    const inv0: Record<string, unknown> = Object.fromEntries(Object.entries(structuredClone(fixture.invoices[0])));
    const inv1: Record<string, unknown> = Object.fromEntries(Object.entries(structuredClone(fixture.invoices[1])));
    const inv2: Record<string, unknown> = Object.fromEntries(Object.entries(structuredClone(fixture.invoices[2])));
    const cnBase: CreditNote = {
      id: 'cn-seed-1',
      invoiceId: 'inv-1001',
      amount: { amountMinor: '500', currency: 'USD' },
      reason: 'seeded adjustment',
      idempotencyKey: 'idem-seed-cn-1',
      issuedAt: '2026-12-06T10:00:00Z',
      journal: {
        id: 'jrn-seed-cn-1',
        currency: 'USD',
        memo: 'seed credit',
        lines: [
          { account: 'revenue:credit_notes', debitMinor: '500' },
          { account: 'cash:operating', creditMinor: '500' },
        ],
      },
    };
    const invWithCn = { ...structuredClone(inv0), creditedMinor: '500', creditNotes: [cnBase] };
    const validPath = writeFix('valid-cn.json', { ...base, invoices: [invWithCn, inv1, inv2] });
    const loaded = loadInvoicingTwinFixture(validPath);
    assert.equal(loaded.invoices[0]?.creditNotes[0]?.invoiceId, 'inv-1001');
    assert.equal(loaded.invoices[0]?.creditNotes[0]?.amount.amountMinor, '500');
    assert.equal(loaded.invoices[0]?.creditNotes[0]?.journal.id, 'jrn-seed-cn-1');
    assert.ok(Object.isFrozen(loaded.invoices[0]?.lines));
    assert.ok(Object.isFrozen(loaded.invoices[0]?.lines[0]?.unitPrice));
    assert.ok(Object.isFrozen(loaded.invoices[0]?.payments));
    assert.ok(Object.isFrozen(loaded.invoices[0]?.payments[0]?.amount));
    assert.ok(Object.isFrozen(loaded.invoices[0]?.creditNotes[0]?.amount));
    assert.ok(Object.isFrozen(loaded.invoices[0]?.creditNotes[0]?.journal.lines[0]));

    // Twin loaded via fixturePath respects pre-seeded payment/credit idempotency and max invoice sequence
    const draftB = { ...structuredClone(inv2), id: 'inv-1004' };
    const highSeqPath = writeFix('high-seq.json', {
      ...base,
      nextSequence: 1,
      invoices: [
        invWithCn,
        { ...structuredClone(inv1), invoiceNumber: 'INV-0009' },
        inv2,
        draftB,
      ],
    });
    const pathTwin = createInvoicingAdapter({ mode: 'twin', fixturePath: highSeqPath, now: makeClock() });
    const nextIss = await pathTwin.issueInvoice(ISSUER, 'inv-1003');
    assert.equal(nextIss.invoiceNumber, 'INV-0010');
    const replaySeedPay = await pathTwin.recordPayment(ISSUER, {
      invoiceId: 'inv-1001',
      amount: { amountMinor: '32500', currency: 'USD' },
      method: 'bank_transfer',
      idempotencyKey: 'idem-seed-pay-1001',
    });
    assert.equal(replaySeedPay.payments.length, 1);
    await assert.rejects(() => pathTwin.recordPayment(ISSUER, {
      invoiceId: 'inv-1001',
      amount: { amountMinor: '100', currency: 'USD' },
      method: 'bank_transfer',
      idempotencyKey: 'idem-seed-pay-1001',
    }), hasCode('IDEMPOTENCY_CONFLICT'));
    const replaySeedCn = await pathTwin.issueCreditNote(VOIDER, {
      invoiceId: 'inv-1001',
      amount: { amountMinor: '500', currency: 'USD' },
      reason: 'seeded adjustment',
      idempotencyKey: 'idem-seed-cn-1',
    });
    assert.equal(replaySeedCn.id, 'cn-seed-1');
    await assert.rejects(() => pathTwin.issueCreditNote(VOIDER, {
      invoiceId: 'inv-1001',
      amount: { amountMinor: '600', currency: 'USD' },
      reason: 'seeded adjustment',
      idempotencyKey: 'idem-seed-cn-1',
    }), hasCode('IDEMPOTENCY_CONFLICT'));

    const expectBad = (name: string, data: unknown, code: InvoicingErrorCode, msgPart?: string) => {
      assert.throws(() => loadInvoicingTwinFixture(writeFix(name, data)), hasCode(code, msgPart));
    };
    const invArr = (inv: unknown) => ({ ...base, invoices: [inv] });
    const l0 = structuredClone(inv0['lines'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    const p0 = structuredClone(inv0['payments'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    const over = (n: number) => 'x'.repeat(n);

    expectBad('bad-schema.json', { ...base, schema: 'wrong' }, 'BAD_INPUT', 'syntheticOnly=true');
    expectBad('bad-curr.json', { ...base, currency: 'us' }, 'BAD_INPUT', 'fixture.currency');
    expectBad('bad-nextseq.json', { ...base, nextSequence: 0 }, 'BAD_INPUT', 'nextSequence');
    expectBad('bad-ver.json', { ...base, version: over(33) }, 'BAD_INPUT', 'fixture.version');
    expectBad('dup-id.json', { ...base, invoices: [inv0, inv0] }, 'BAD_INPUT', 'duplicate fixture invoice id');
    expectBad('dup-num.json', { ...base, invoices: [inv0, { ...inv1, invoiceNumber: 'INV-0001' }] }, 'BAD_INPUT', 'duplicate fixture invoiceNumber');
    expectBad('bad-status-type.json', invArr({ ...inv0, status: 42 }), 'BAD_INPUT', 'invoice.status');
    expectBad('bad-status-val.json', invArr({ ...inv0, status: 'bogus' }), 'BAD_INPUT', 'invalid invoice status');
    expectBad('bad-inv-id.json', invArr({ ...inv0, id: over(81) }), 'BAD_INPUT', 'invoice.id');
    expectBad('bad-inv-lines-empty.json', invArr({ ...inv0, lines: [] }), 'BAD_INPUT', 'non-empty array');
    expectBad('bad-inv-num.json', invArr({ ...inv0, invoiceNumber: 7 }), 'BAD_INPUT', 'invoice.invoiceNumber');
    expectBad('bad-inv-sub.json', invArr({ ...inv0, subtotalMinor: 30000 }), 'BAD_INPUT', 'invoice.subtotalMinor');
    expectBad('bad-inv-tax.json', invArr({ ...inv0, taxMinor: 'bad' }), 'BAD_INPUT', 'invoice.taxMinor');
    expectBad('bad-inv-tot.json', invArr({ ...inv0, totalMinor: 32500 }), 'BAD_INPUT', 'invoice.totalMinor');
    expectBad('bad-inv-tot-sum.json', invArr({ ...inv0, totalMinor: '999999' }), 'BAD_INPUT', 'totals do not match');
    expectBad('bad-inv-paid.json', invArr({ ...inv0, paidMinor: '100' }), 'BAD_INPUT', 'paidMinor violates');
    expectBad('bad-inv-cred-bad.json', invArr({ ...invWithCn, creditedMinor: 'bad' }), 'BAD_INPUT', 'invoice.creditedMinor');
    expectBad('bad-inv-cred-sum.json', invArr({ ...invWithCn, creditedMinor: '1' }), 'BAD_INPUT', 'creditedMinor violates');
    expectBad('bad-inv-bal.json', invArr({ ...inv0, balanceDueMinor: 0 }), 'BAD_INPUT', 'invoice.balanceDueMinor');
    expectBad('bad-inv-bal-val.json', invArr({ ...inv0, balanceDueMinor: '9' }), 'BAD_INPUT', 'balanceDueMinor does not match');
    expectBad('bad-paid-st.json', invArr({ ...inv1, status: 'paid' }), 'BAD_INPUT', 'paid status requires');
    expectBad('bad-void-paid.json', invArr({ ...inv0, status: 'void', balanceDueMinor: '0' }), 'BAD_INPUT', 'void cannot have payments');
    expectBad('bad-created-at.json', invArr({ ...inv0, createdAt: over(65) }), 'BAD_INPUT', 'invoice.createdAt');
    expectBad('bad-issued-at.json', invArr({ ...inv0, issuedAt: 123 }), 'BAD_INPUT', 'invoice.issuedAt');
    expectBad('bad-due.json', invArr({ ...inv0, dueDate: 123 }), 'BAD_INPUT', 'invoice.dueDate');
    expectBad('bad-voided-at.json', invArr({ ...inv0, voidedAt: 123 }), 'BAD_INPUT', 'invoice.voidedAt');
    expectBad('bad-void-reason.json', invArr({ ...inv0, voidReason: 9 }), 'BAD_INPUT', 'invoice.voidReason');
    expectBad('bad-memo.json', invArr({ ...inv0, memo: 123 }), 'BAD_INPUT', 'invoice.memo');

    expectBad('bad-line-id.json', invArr({ ...inv0, lines: [{ ...l0, id: over(81) }] }), 'BAD_INPUT', 'lines[0].id');
    expectBad('bad-line-desc.json', invArr({ ...inv0, lines: [{ ...l0, description: over(241) }] }), 'BAD_INPUT', 'lines[0].description');
    expectBad('bad-line-qty.json', invArr({ ...inv0, lines: [{ ...l0, quantity: 0 }] }), 'BAD_INPUT', 'lines[0].quantity');
    expectBad('bad-line-curr.json', invArr({
      ...inv0, lines: [{ ...l0, unitPrice: { amountMinor: '12500', currency: 'EUR' } }],
    }), 'CURRENCY_MISMATCH', 'currency mismatch');
    expectBad('bad-line-bps.json', invArr({ ...inv0, lines: [{ ...l0, taxRateBps: 10_001 }] }), 'BAD_INPUT', 'taxRateBps');
    expectBad('bad-line-sub.json', invArr({ ...inv0, lines: [{ ...l0, subtotalMinor: 25000 }] }), 'BAD_INPUT', 'lines[0].subtotalMinor');
    expectBad('bad-line-tax.json', invArr({ ...inv0, lines: [{ ...l0, taxMinor: 2500 }] }), 'BAD_INPUT', 'lines[0].taxMinor');
    expectBad('bad-line-tot.json', invArr({ ...inv0, lines: [{ ...l0, totalMinor: '999999' }] }), 'BAD_INPUT', 'integer arithmetic');

    expectBad('bad-pay-zero.json', invArr({
      ...inv0, payments: [{ ...p0, amount: { amountMinor: '0', currency: 'USD' } }],
    }), 'BAD_INPUT', 'greater than 0');
    expectBad('bad-pay-curr.json', invArr({
      ...inv0, payments: [{ ...p0, amount: { amountMinor: '32500', currency: 'EUR' } }],
    }), 'CURRENCY_MISMATCH', 'payments[0] currency mismatch');
    expectBad('bad-pay-inv-type.json', invArr({ ...inv0, payments: [{ ...p0, invoiceId: 9 }] }), 'BAD_INPUT', 'payments[0].invoiceId');
    expectBad('bad-pay-inv.json', invArr({ ...inv0, payments: [{ ...p0, invoiceId: 'inv-other' }] }), 'BAD_INPUT', 'payments[0].invoiceId mismatch');
    expectBad('bad-pay-id.json', invArr({ ...inv0, payments: [{ ...p0, id: over(81) }] }), 'BAD_INPUT', 'payments[0].id');
    expectBad('bad-pay-method.json', invArr({ ...inv0, payments: [{ ...p0, method: over(65) }] }), 'BAD_INPUT', 'payments[0].method');
    expectBad('bad-pay-key.json', invArr({ ...inv0, payments: [{ ...p0, idempotencyKey: 9 }] }), 'BAD_INPUT', 'payments[0].idempotencyKey');

    expectBad('bad-cn-id.json', invArr({
      ...invWithCn, creditNotes: [{ ...cnBase, invoiceId: over(81) }],
    }), 'BAD_INPUT', 'creditNote.invoiceId');
    expectBad('bad-cn-self-id.json', invArr({
      ...invWithCn, creditNotes: [{ ...cnBase, id: over(81) }],
    }), 'BAD_INPUT', 'creditNote.id');
    expectBad('bad-cn-inv.json', invArr({
      ...invWithCn, creditNotes: [{ ...cnBase, invoiceId: 'inv-other' }],
    }), 'BAD_INPUT', 'creditNote.invoiceId mismatch');
    expectBad('bad-cn-zero.json', invArr({
      ...invWithCn, creditNotes: [{ ...cnBase, amount: { amountMinor: '0', currency: 'USD' } }],
    }), 'BAD_INPUT', 'greater than 0');
    expectBad('bad-cn-curr.json', invArr({
      ...invWithCn, creditNotes: [{ ...cnBase, amount: { amountMinor: '500', currency: 'EUR' } }],
    }), 'CURRENCY_MISMATCH', 'creditNote currency mismatch');
    expectBad('bad-cn-jrn-curr.json', invArr({
      ...invWithCn, creditNotes: [{ ...cnBase, journal: { ...cnBase.journal, currency: 'EUR' } }],
    }), 'CURRENCY_MISMATCH', 'creditNote journal currency mismatch');
    expectBad('bad-cn-key.json', invArr({
      ...invWithCn, creditNotes: [{ ...cnBase, idempotencyKey: 9 }],
    }), 'BAD_INPUT', 'creditNote.idempotencyKey');
    expectBad('bad-cn-reason.json', invArr({
      ...invWithCn, creditNotes: [{ ...cnBase, reason: over(501) }],
    }), 'BAD_INPUT', 'creditNote.reason');
    expectBad('bad-jrn-id.json', invArr({
      ...invWithCn, creditNotes: [{ ...cnBase, journal: { ...cnBase.journal, id: 9 } }],
    }), 'BAD_INPUT', 'journal.id');
    expectBad('bad-jrn-curr.json', invArr({
      ...invWithCn, creditNotes: [{ ...cnBase, journal: { ...cnBase.journal, currency: 9 } }],
    }), 'BAD_INPUT', 'journal.currency');
    expectBad('bad-jrn-acct.json', invArr({
      ...invWithCn, creditNotes: [{
        ...cnBase,
        journal: { ...cnBase.journal, lines: [{ account: 9, debitMinor: '500' }, { account: 'cash:operating', creditMinor: '500' }] },
      }],
    }), 'BAD_INPUT', 'journal.lines[0].account');
    expectBad('bad-jrn-memo.json', invArr({
      ...invWithCn, creditNotes: [{ ...cnBase, journal: { ...cnBase.journal, memo: 9 } }],
    }), 'BAD_INPUT', 'journal.memo');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseMinorMoney rejects numbers, floats, signs, scientific notation, and bad ISO codes', () => {
  const valid: MinorMoney = parseMinorMoney({ amountMinor: '2500', currency: 'USD' });
  assert.deepEqual(valid, { amountMinor: '2500', currency: 'USD' });
  assert.deepEqual(parseMinorMoney({ amountMinor: '0', currency: 'EUR' }), { amountMinor: '0', currency: 'EUR' });

  const huge = '999999999999999999999999';
  assert.equal(parseMinorMoney({ amountMinor: huge, currency: 'GBP' }).amountMinor, huge);

  const badFloatNum = Number(['25', '5'].join('.'));
  const badFloatStr = ['25', '50'].join('.');
  assert.throws(() => parseMinorMoney({ amountMinor: '0', currency: 'USD' }, { positive: true }), hasCode('BAD_INPUT', 'amountMinor'));
  assert.throws(() => parseMinorMoney({ amountMinor: 2500, currency: 'USD' }), hasCode('BAD_INPUT', 'amountMinor'));
  assert.throws(() => parseMinorMoney({ amountMinor: badFloatNum, currency: 'USD' }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney({ amountMinor: badFloatStr, currency: 'USD' }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney({ amountMinor: '-100', currency: 'USD' }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney({ amountMinor: '0100', currency: 'USD' }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney({ amountMinor: '1e3', currency: 'USD' }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney({ amountMinor: ' 100', currency: 'USD' }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney({ amountMinor: '100', currency: 'usd' }), hasCode('BAD_INPUT', 'currency'));
  assert.throws(() => parseMinorMoney({ amountMinor: '100', currency: 'US' }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney('100 USD'), hasCode('BAD_INPUT'));
});

test('calculateInvoiceTotals computes exact BigInt line items, half-up tax bps, and rejects bad currency or float bps', () => {
  const inputs: readonly InvoiceLineInput[] = [
    { description: 'Big line', quantity: 3, unitPrice: { amountMinor: '9007199254740993', currency: 'USD' }, taxRateBps: 1000 },
    { description: 'Half-up tie', quantity: 1, unitPrice: { amountMinor: '100', currency: 'USD' }, taxRateBps: 50 },
    { description: 'Tax-exempt', quantity: 2, unitPrice: { amountMinor: '500', currency: 'USD' }, taxRateBps: 0 },
  ];
  const calc = calculateInvoiceTotals('USD', inputs);
  // 3 * 9007199254740993 = 27021597764222979; 10% rounded half-up = 2702159776422298
  assert.equal(calc.lines[0]?.subtotalMinor, '27021597764222979');
  assert.equal(calc.lines[0]?.taxMinor, '2702159776422298');
  assert.equal(calc.lines[0]?.totalMinor, '29723757540645277');
  // 100 * 50 bps = 5000 / 10000 -> rounds half-up to 1
  assert.equal(calc.lines[1]?.taxMinor, '1');
  assert.equal(calc.lines[2]?.taxMinor, '0');
  assert.equal(calc.subtotalMinor, '27021597764224079');
  assert.equal(calc.taxMinor, '2702159776422299');
  assert.equal(calc.totalMinor, '29723757540646378');

  const firstLine: InvoiceLine | undefined = calc.lines[0];
  assert.equal(firstLine?.id, 'line-1');
  assert.equal(firstLine?.description, 'Big line');
  assert.equal(firstLine?.quantity, 3);
  assert.deepEqual(firstLine?.unitPrice, { amountMinor: '9007199254740993', currency: 'USD' });

  assert.throws(() => calculateInvoiceTotals('usd', inputs), hasCode('BAD_INPUT', 'currency'));
  assert.throws(
    () => calculateInvoiceTotals('USD', [{
      description: 'd'.repeat(241), quantity: 1, unitPrice: { amountMinor: '100', currency: 'USD' }, taxRateBps: 0,
    }]),
    hasCode('BAD_INPUT', 'description'),
  );

  assert.throws(
    () => calculateInvoiceTotals('USD', [{
      description: 'Mismatch', quantity: 1, unitPrice: { amountMinor: '100', currency: 'EUR' }, taxRateBps: 0,
    }]),
    hasCode('CURRENCY_MISMATCH'),
  );
  const badBps = Number(['8', '25'].join('.'));
  assert.throws(
    () => calculateInvoiceTotals('USD', [{
      description: 'Float bps', quantity: 1, unitPrice: { amountMinor: '100', currency: 'USD' }, taxRateBps: badBps,
    }]),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => calculateInvoiceTotals('USD', [{
      description: 'Zero qty', quantity: 0, unitPrice: { amountMinor: '100', currency: 'USD' }, taxRateBps: 0,
    }]),
    hasCode('BAD_INPUT'),
  );
  assert.throws(() => calculateInvoiceTotals('USD', []), hasCode('BAD_INPUT'));
});

test('assertBalancedJournal enforces >=2 lines, valid accounts, positive single side, and BigInt balance', () => {
  const validLines: readonly JournalLine[] = [
    { account: 'cash:operating', debitMinor: '12500' },
    { account: 'accounts_receivable', creditMinor: '12500' },
  ];
  const ok = assertBalancedJournal({ id: 'jrn-ok', currency: 'USD', memo: 'balanced', lines: validLines });
  assert.deepEqual(sumJournal(ok), { debits: 12500n, credits: 12500n });

  assert.throws(
    () => assertBalancedJournal({ id: 'x'.repeat(161), currency: 'USD', memo: 'm', lines: validLines }),
    hasCode('BAD_INPUT', 'journal.id'),
  );
  assert.throws(
    () => assertBalancedJournal({ id: 'jrn-cur', currency: 'usd', memo: 'm', lines: validLines }),
    hasCode('BAD_INPUT', 'journal.currency'),
  );
  assert.throws(
    () => assertBalancedJournal({
      id: 'jrn-dbad', currency: 'USD', memo: 'm',
      lines: [{ account: 'cash', debitMinor: 'bad' }, { account: 'ar', creditMinor: '100' }],
    }),
    hasCode('BAD_INPUT', 'debitMinor'),
  );
  assert.throws(
    () => assertBalancedJournal({
      id: 'jrn-cbad', currency: 'USD', memo: 'm',
      lines: [{ account: 'cash', debitMinor: '100' }, { account: 'ar', creditMinor: 'bad' }],
    }),
    hasCode('BAD_INPUT', 'creditMinor'),
  );
  assert.throws(
    () => assertBalancedJournal({
      id: 'jrn-zero', currency: 'USD', memo: 'm',
      lines: [{ account: 'cash', debitMinor: '0' }, { account: 'ar', creditMinor: '0' }],
    }),
    hasCode('UNBALANCED_JOURNAL', 'amount must be positive'),
  );
  assert.throws(
    () => assertBalancedJournal({ id: 'jrn-one', currency: 'USD', memo: 'x', lines: [{ account: 'cash', debitMinor: '100' }] }),
    hasCode('UNBALANCED_JOURNAL'),
  );
  assert.throws(
    () => assertBalancedJournal({
      id: 'jrn-bad', currency: 'USD', memo: 'x',
      lines: [{ account: 'cash', debitMinor: '100' }, { account: 'accounts_receivable', creditMinor: '99' }],
    }),
    hasCode('UNBALANCED_JOURNAL'),
  );
  assert.throws(
    () => assertBalancedJournal({
      id: 'jrn-both', currency: 'USD', memo: 'x',
      lines: [{ account: 'cash', debitMinor: '100', creditMinor: '100' }, { account: 'ar', creditMinor: '100' }],
    }),
    hasCode('UNBALANCED_JOURNAL'),
  );
  assert.throws(
    () => assertBalancedJournal({
      id: 'jrn-acct', currency: 'USD', memo: 'x',
      lines: [{ account: 'BAD ACCOUNT!', debitMinor: '100' }, { account: 'ar', creditMinor: '100' }],
    }),
    hasCode('UNBALANCED_JOURNAL'),
  );
});

test('twin mode enforces capability RBAC matching starter-25-blocks capabilities', async () => {
  const cap: InvoicingCapability = 'invoices.issue';
  assert.equal(cap, 'invoices.issue');
  const mode: AdapterMode = 'twin';
  const cfg: InvoicingAdapterConfig = { mode };
  const twin = createInvoicingAdapter(cfg);

  const draftInput: CreateInvoiceInput = {
    customerRef: 'customer-synthetic-99',
    currency: 'USD',
    lines: [{ description: 'Item', quantity: 1, unitPrice: { amountMinor: '500', currency: 'USD' }, taxRateBps: 0 }],
  };
  await assert.rejects(() => twin.getInvoice(NO_CAPS, 'inv-1001'), hasCode('DENIED'));
  await assert.rejects(() => twin.listInvoices(NO_CAPS), hasCode('DENIED'));
  await assert.rejects(() => twin.createInvoice(READER, draftInput), hasCode('DENIED'));
  await assert.rejects(() => twin.issueInvoice(VOIDER, 'inv-1003'), hasCode('DENIED'));
  await assert.rejects(() => twin.recordPayment(VOIDER, {
    invoiceId: 'inv-1002', amount: { amountMinor: '100', currency: 'USD' }, method: 'card', idempotencyKey: 'k-deny-1',
  }), hasCode('DENIED'));
  await assert.rejects(() => twin.voidInvoice(ISSUER, 'inv-1003', 'cancelled'), hasCode('DENIED'));
  await assert.rejects(() => twin.issueCreditNote(ISSUER, {
    invoiceId: 'inv-1001', amount: { amountMinor: '100', currency: 'USD' }, reason: 'refund', idempotencyKey: 'k-deny-2',
  }), hasCode('DENIED'));
});

test('twin lifecycle: draft -> issue -> partial/full payments -> outbox journals -> idempotency -> immutability', async () => {
  const events: InvoicingOutboxEvent[] = [];
  const twin = createInvoicingAdapter({
    mode: 'twin',
    now: makeClock(),
    onOutboxEvent: (ev) => events.push(ev),
  });

  const draft = await twin.createInvoice(ISSUER, {
    customerRef: 'customer-synthetic-10',
    currency: 'USD',
    dueDate: '2027-01-31',
    memo: 'Q1 retainer',
    lines: [
      { description: 'Plan A', quantity: 2, unitPrice: { amountMinor: '10000', currency: 'USD' }, taxRateBps: 1000 },
      { description: 'Add-on', quantity: 1, unitPrice: { amountMinor: '500', currency: 'USD' }, taxRateBps: 825 },
    ],
  });
  assert.equal(draft.status, 'draft');
  assert.equal(draft.customerRef, 'customer-synthetic-10');
  assert.equal(draft.invoiceNumber, null);
  assert.equal(draft.createdAt, '2026-12-25T10:00:00.000Z');
  assert.equal(draft.issuedAt, null);
  assert.equal(draft.dueDate, '2027-01-31');
  assert.equal(draft.voidedAt, null);
  assert.equal(draft.voidReason, null);
  assert.equal(draft.creditedMinor, '0');
  assert.equal(draft.memo, 'Q1 retainer');
  assert.equal(draft.subtotalMinor, '20500');
  assert.equal(draft.taxMinor, '2041');
  assert.equal(draft.totalMinor, '22541');
  assert.equal(draft.balanceDueMinor, '22541');
  assert.throws(() => { (draft.lines as InvoiceLine[]).push(draft.lines[0] as InvoiceLine); });

  const padded = await twin.createInvoice(ISSUER, {
    customerRef: 'customer-synthetic-memo',
    currency: 'USD',
    memo: '  ' + 'm'.repeat(496) + '  ',
    lines: [{ description: 'Max memo', quantity: 1, unitPrice: { amountMinor: '100', currency: 'USD' }, taxRateBps: 0 }],
  });
  assert.equal(padded.memo, 'm'.repeat(496));
  await assert.rejects(() => twin.createInvoice(ISSUER, {
    customerRef: 'x'.repeat(121),
    currency: 'USD',
    lines: [{ description: 'x', quantity: 1, unitPrice: { amountMinor: '100', currency: 'USD' }, taxRateBps: 0 }],
  }), hasCode('BAD_INPUT', 'customerRef'));
  await assert.rejects(() => twin.createInvoice(ISSUER, {
    customerRef: 'customer-bad-memo',
    currency: 'USD',
    memo: 'm'.repeat(501),
    lines: [{ description: 'x', quantity: 1, unitPrice: { amountMinor: '100', currency: 'USD' }, taxRateBps: 0 }],
  }), hasCode('BAD_INPUT', 'memo'));

  // Draft cannot accept payments before issue
  await assert.rejects(() => twin.recordPayment(ISSUER, {
    invoiceId: draft.id, amount: { amountMinor: '1000', currency: 'USD' }, method: 'bank_transfer', idempotencyKey: 'pay-draft',
  }), hasCode('INVALID_STATE'));

  // Issue assigns monotonic INV-0003 and emits balanced invoice.issued event
  const issued = await twin.issueInvoice(ISSUER, draft.id, 'idem-issue-1');
  assert.equal(issued.status, 'issued');
  assert.equal(issued.invoiceNumber, 'INV-0003');
  const replayedIssue = await twin.issueInvoice(ISSUER, draft.id, 'idem-issue-1');
  assert.equal(replayedIssue.invoiceNumber, 'INV-0003');
  await assert.rejects(() => twin.issueInvoice(ISSUER, draft.id), hasCode('INVALID_STATE'));
  await assert.rejects(() => twin.issueInvoice(ISSUER, 'inv-1003', 'idem-issue-1'), hasCode('IDEMPOTENCY_CONFLICT'));
  const secondIssued = await twin.issueInvoice(ISSUER, 'inv-1003');
  assert.equal(secondIssued.invoiceNumber, 'INV-0004');

  const issueEv = events.find((e) => e.topic === ('invoice.issued' satisfies InvoicingOutboxTopic));
  assert.ok(issueEv);
  assert.equal(issueEv.idempotencyKey, 'idem-issue-1');
  assert.equal(issueEv.payload['customerRef'], 'customer-synthetic-10');
  assert.equal(issueEv.payload['currency'], 'USD');
  assert.equal(issueEv.payload['totalMinor'], '22541');
  assert.equal(issueEv.payload['issuedAt'], issued.issuedAt);
  const issueJournal = issueEv.payload['journal'] as BalancedJournalEntry;
  assert.deepEqual(sumJournal(issueJournal), { debits: 22541n, credits: 22541n });
  await assert.rejects(
    () => twin.issueInvoice(ISSUER, draft.id, 'k'.repeat(129)),
    hasCode('BAD_INPUT', 'idempotencyKey'),
  );

  // Partial payment + idempotency replay + conflict + currency mismatch + overpayment rejection
  await assert.rejects(
    () => twin.recordPayment(ISSUER, {
      invoiceId: 'x'.repeat(81), amount: { amountMinor: '100', currency: 'USD' }, method: 'card', idempotencyKey: 'pay-long-id',
    }),
    hasCode('BAD_INPUT', 'invoiceId'),
  );
  await assert.rejects(
    () => twin.recordPayment(ISSUER, {
      invoiceId: issued.id, amount: { amountMinor: '0', currency: 'USD' }, method: 'card', idempotencyKey: 'pay-zero',
    }),
    hasCode('BAD_INPUT', 'amountMinor'),
  );
  await assert.rejects(
    () => twin.recordPayment(ISSUER, {
      invoiceId: issued.id, amount: { amountMinor: '100', currency: 'USD' }, method: 'm'.repeat(65), idempotencyKey: 'pay-long-method',
    }),
    hasCode('BAD_INPUT', 'method'),
  );
  const pay1Input: RecordPaymentInput = {
    invoiceId: issued.id, amount: { amountMinor: '10000', currency: 'USD' }, method: 'bank_transfer', idempotencyKey: 'pay-key-1',
  };
  const afterPay1 = await twin.recordPayment(ISSUER, pay1Input);
  assert.equal(afterPay1.status, 'issued');
  assert.equal(afterPay1.paidMinor, '10000');
  assert.equal(afterPay1.balanceDueMinor, '12541');
  const pay1: InvoicePayment | undefined = afterPay1.payments[0];
  assert.equal(pay1?.amount.amountMinor, '10000');

  const replayPay1 = await twin.recordPayment(ISSUER, pay1Input);
  assert.equal(replayPay1.payments.length, 1);
  await assert.rejects(
    () => twin.recordPayment(ISSUER, { ...pay1Input, amount: { amountMinor: '9999', currency: 'USD' } }),
    hasCode('IDEMPOTENCY_CONFLICT'),
  );
  await assert.rejects(
    () => twin.recordPayment(ISSUER, { ...pay1Input, idempotencyKey: 'pay-eur', amount: { amountMinor: '100', currency: 'EUR' } }),
    hasCode('CURRENCY_MISMATCH'),
  );
  await assert.rejects(
    () => twin.recordPayment(ISSUER, { ...pay1Input, idempotencyKey: 'pay-over', amount: { amountMinor: '12542', currency: 'USD' } }),
    hasCode('OVERPAYMENT'),
  );

  // Full remaining payment transitions issued -> paid and emits balanced journal
  const afterPay2 = await twin.recordPayment(ISSUER, {
    invoiceId: issued.id, amount: { amountMinor: '12541', currency: 'USD' }, method: 'card', idempotencyKey: 'pay-key-2',
  });
  assert.equal(afterPay2.status, 'paid');
  assert.equal(afterPay2.paidMinor, '22541');
  assert.equal(afterPay2.balanceDueMinor, '0');
  await assert.rejects(
    () => twin.recordPayment(ISSUER, {
      invoiceId: issued.id, amount: { amountMinor: '1', currency: 'USD' }, method: 'card', idempotencyKey: 'pay-key-3',
    }),
    hasCode('INVALID_STATE'),
  );

  const payEvents = events.filter((e) => e.topic === 'invoice.payment.received');
  assert.equal(payEvents.length, 2);
  const lastPayJournal = payEvents[1]?.payload['journal'] as BalancedJournalEntry;
  assert.deepEqual(sumJournal(lastPayJournal), { debits: 12541n, credits: 12541n });
  assert.equal(lastPayJournal.lines[0]?.account, 'cash:operating');
  assert.equal(lastPayJournal.lines[1]?.account, 'accounts_receivable');
  assert.equal(payEvents[1]?.idempotencyKey, 'pay-key-2');
  assert.equal(payEvents[1]?.payload['invoiceId'], issued.id);
  assert.equal(payEvents[1]?.payload['invoiceNumber'], 'INV-0003');
  assert.equal(payEvents[1]?.payload['balanceDueMinor'], '0');
  assert.deepEqual(payEvents[1]?.payload['amount'], { amountMinor: '12541', currency: 'USD' });
  assert.equal(payEvents[1]?.payload['method'], 'card');
  assert.equal(payEvents[1]?.payload['status'], 'paid');
});

test('twin void vs credit note rules, caps, idempotency, and list filtering', async () => {
  const twin = createInvoicingAdapter({ mode: 'twin', now: makeClock() });

  // Draft can be voided; already void cannot be voided twice
  const voidedDraft = await twin.voidInvoice(VOIDER, 'inv-1003', 'duplicate quote');
  assert.equal(voidedDraft.status, 'void');
  assert.equal(voidedDraft.balanceDueMinor, '0');
  assert.equal(voidedDraft.voidReason, 'duplicate quote');
  await assert.rejects(() => twin.voidInvoice(VOIDER, 'inv-1003', 'again'), hasCode('INVALID_STATE'));

  // Unpaid issued invoice can be voided
  const fresh = await twin.createInvoice(FULL, {
    customerRef: 'customer-synthetic-void',
    currency: 'USD',
    lines: [{ description: 'Unpaid', quantity: 1, unitPrice: { amountMinor: '1000', currency: 'USD' }, taxRateBps: 0 }],
  });
  const freshIssued = await twin.issueInvoice(FULL, fresh.id);
  const voidedIssued = await twin.voidInvoice(VOIDER, freshIssued.id, 'withdrawn');
  assert.equal(voidedIssued.status, 'void');

  // Cannot void paid (inv-1001) or partially paid (inv-1002)
  await assert.rejects(() => twin.voidInvoice(VOIDER, 'inv-1001', 'nope'), hasCode('INVALID_STATE'));
  await assert.rejects(() => twin.voidInvoice(VOIDER, 'inv-1002', 'nope'), hasCode('INVALID_STATE'));

  // Cannot credit draft/void
  await assert.rejects(() => twin.issueCreditNote(VOIDER, {
    invoiceId: 'inv-1003', amount: { amountMinor: '100', currency: 'USD' }, reason: 'none', idempotencyKey: 'cn-void',
  }), hasCode('INVALID_STATE'));

  // Partial credit notes capped at paidMinor with idempotency replay & conflict
  const cnInput: IssueCreditNoteInput = {
    invoiceId: 'inv-1001', amount: { amountMinor: '12500', currency: 'USD' }, reason: 'service adjustment', idempotencyKey: 'cn-key-1',
  };
  const cn1: CreditNote = await twin.issueCreditNote(VOIDER, cnInput);
  assert.deepEqual(sumJournal(cn1.journal), { debits: 12500n, credits: 12500n });
  const cn1Replay = await twin.issueCreditNote(VOIDER, cnInput);
  assert.equal(cn1Replay.id, cn1.id);
  await assert.rejects(
    () => twin.issueCreditNote(VOIDER, { ...cnInput, amount: { amountMinor: '1000', currency: 'USD' } }),
    hasCode('IDEMPOTENCY_CONFLICT'),
  );
  await assert.rejects(
    () => twin.issueCreditNote(VOIDER, { ...cnInput, idempotencyKey: 'cn-eur', amount: { amountMinor: '100', currency: 'EUR' } }),
    hasCode('CURRENCY_MISMATCH'),
  );
  await assert.rejects(
    () => twin.issueCreditNote(VOIDER, { ...cnInput, idempotencyKey: 'cn-over', amount: { amountMinor: '20001', currency: 'USD' } }),
    hasCode('CREDIT_EXCEEDS_PAID'),
  );

  const cn2 = await twin.issueCreditNote(VOIDER, {
    invoiceId: 'inv-1001', amount: { amountMinor: '20000', currency: 'USD' }, reason: 'final refund', idempotencyKey: 'cn-key-2',
  });
  assert.equal(cn2.amount.amountMinor, '20000');
  const updated = await twin.getInvoice(READER, 'inv-1001');
  assert.equal(updated.creditedMinor, '32500');
  assert.equal(updated.creditNotes.length, 2);

  await assert.rejects(() => twin.voidInvoice(VOIDER, 'inv-1003', 'r'.repeat(501)), hasCode('BAD_INPUT', 'reason'));
  await assert.rejects(() => twin.issueCreditNote(VOIDER, {
    invoiceId: 'inv-1001', amount: { amountMinor: '0', currency: 'USD' }, reason: 'zero', idempotencyKey: 'cn-zero-amt',
  }), hasCode('BAD_INPUT', 'amountMinor'));
  await assert.rejects(() => twin.issueCreditNote(VOIDER, {
    invoiceId: 'inv-1001', amount: { amountMinor: '100', currency: 'USD' }, reason: 'r'.repeat(501), idempotencyKey: 'cn-long-reason',
  }), hasCode('BAD_INPUT', 'reason'));
  await assert.rejects(() => twin.getInvoice(READER, 'x'.repeat(81)), hasCode('BAD_INPUT', 'invoiceId'));
  const allListed = await twin.listInvoices(READER);
  assert.equal(allListed.length, 4);
  const filter: InvoiceListFilter = { status: 'void', customerRef: 'customer-synthetic-03' };
  const listed: readonly Invoice[] = await twin.listInvoices(READER, filter);
  assert.deepEqual(listed.map((i) => i.id), ['inv-1003']);
  await assert.rejects(() => twin.getInvoice(READER, 'inv-missing'), hasCode('NOT_FOUND'));
});

test('live mode: validates config, forwards HTTP + auth + idempotency, emits outbox, and handles HTTP/timeout errors', async (t) => {
  assert.throws(() => createInvoicingAdapter({ mode: 'live' }), hasCode('MISCONFIGURED'));
  assert.throws(() => createInvoicingAdapter({ mode: 'live', liveBaseUrl: 'not a url' }), hasCode('MISCONFIGURED', 'valid http(s) URL'));
  assert.throws(() => createInvoicingAdapter({ mode: 'live', liveBaseUrl: 'ftp://example.invalid' }), hasCode('MISCONFIGURED'));
  assert.throws(() => createInvoicingAdapter({ mode: 'live', liveBaseUrl: 'https://inv.example.invalid', timeoutMs: 0 }), hasCode('MISCONFIGURED'));

  const fixture = loadInvoicingTwinFixture(DEFAULT_INVOICING_FIXTURE_PATH);
  const seedPaid = fixture.invoices[0];
  const seedIssued = fixture.invoices[1];
  assert.ok(seedPaid && seedIssued);
  const multiPaySeed: Invoice = {
    ...seedPaid,
    subtotalMinor: '62500',
    taxMinor: '2500',
    totalMinor: '65000',
    paidMinor: '65000',
    lines: [
      ...seedPaid.lines,
      {
        id: 'line-3',
        description: 'Extra service',
        quantity: 1,
        unitPrice: { amountMinor: '32500', currency: 'USD' },
        taxRateBps: 0,
        subtotalMinor: '32500',
        taxMinor: '0',
        totalMinor: '32500',
      },
    ],
    payments: [
      { ...(seedPaid.payments[0] as InvoicePayment), id: 'pay-other', idempotencyKey: 'idem-other' },
      { ...(seedPaid.payments[0] as InvoicePayment), id: 'pay-match', idempotencyKey: 'idem-seed-pay-1001' },
    ],
  };

  interface RecordedCall {
    readonly url: string;
    readonly method: string;
    readonly idem: string | null;
    readonly contentType: string | null;
    readonly auth: string | null;
    readonly body: string;
  }
  const calls: RecordedCall[] = [];
  let mode: 'ok' | 'conflict' | 'not_found' | 'bad_req' | 'unprocessable' | 'unauth' | 'forbidden' | 'srv_err'
    | 'timeout' | 'net_err' | 'non_err' | 'bad_json' | 'bad_list' | 'bad_list_type' | 'multi_pay' = 'ok';

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const hdrs = new Headers(init?.headers);
    calls.push({
      url,
      method: init?.method ?? 'GET',
      idem: hdrs.get('idempotency-key'),
      contentType: hdrs.get('content-type'),
      auth: hdrs.get('authorization'),
      body: typeof init?.body === 'string' ? init.body : '',
    });
    if (mode === 'timeout') {
      const err = new Error('signal timed out');
      err.name = 'TimeoutError';
      throw err;
    }
    if (mode === 'net_err') throw new Error('ECONNRESET');
    if (mode === 'non_err') {
      const nonErr = new Error('boom');
      Object.setPrototypeOf(nonErr, Object.prototype);
      throw nonErr;
    }
    if (mode === 'bad_req') return new Response('bad', { status: 400 });
    if (mode === 'unprocessable') return new Response('unprocessable', { status: 422 });
    if (mode === 'unauth') return new Response('unauth', { status: 401 });
    if (mode === 'forbidden') return new Response('forbid', { status: 403 });
    if (mode === 'srv_err') return new Response('err', { status: 500 });
    if (mode === 'conflict') return new Response('conflict', { status: 409 });
    if (mode === 'not_found') return new Response('missing', { status: 404 });
    if (mode === 'bad_json') return new Response('not-json', { status: 200 });
    if (mode === 'bad_list') return new Response(JSON.stringify({}), { status: 200 });
    if (mode === 'bad_list_type') return new Response(JSON.stringify('not-an-object'), { status: 200 });
    if (url.endsWith('/issue')) {
      return new Response(JSON.stringify(seedIssued), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/payments')) {
      return new Response(JSON.stringify(mode === 'multi_pay' ? multiPaySeed : seedPaid), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/credit-notes')) {
      const cn: CreditNote = {
        id: 'cn-live-1',
        invoiceId: seedPaid.id,
        amount: { amountMinor: '500', currency: 'USD' },
        reason: 'refund',
        idempotencyKey: 'live-cn-1',
        issuedAt: '2026-12-25T10:00:00Z',
        journal: {
          id: 'jrn-cn-live-1',
          currency: 'USD',
          memo: 'live credit',
          lines: [
            { account: 'revenue:credit_notes', debitMinor: '500' },
            { account: 'cash:operating', creditMinor: '500' },
          ],
        },
      };
      return new Response(JSON.stringify(cn), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/invoices?')) {
      return new Response(JSON.stringify({ invoices: [seedIssued] }), { status: 200 });
    }
    if (url.endsWith('/void')) {
      return new Response(
        JSON.stringify({ ...seedIssued, status: 'void', paidMinor: '0', balanceDueMinor: '0', payments: [] }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify(seedIssued), { status: 200 });
  });

  const envName = 'SISO_INV_TEST_BEARER_VAR';
  const prevEnv = process.env[envName];
  process.env[envName] = 'synthetic-bearer-val';
  try {
    const events: InvoicingOutboxEvent[] = [];
    const live = createInvoicingAdapter({
      mode: 'live',
      liveBaseUrl: 'https://invoicing.example.invalid///',
      apiTokenEnv: envName,
      timeoutMs: 2_500,
      onOutboxEvent: (ev) => events.push(ev),
    });

    const listed = await live.listInvoices(READER, { status: 'issued' });
    assert.equal(listed.length, 1);
    assert.equal(calls[0]?.url, 'https://invoicing.example.invalid/api/v1/invoices?status=issued');
    assert.equal(calls[0]?.contentType, 'application/json');
    assert.equal(calls[0]?.auth, 'Bearer synthetic-bearer-val');

    const fetched = await live.getInvoice(READER, seedIssued.id);
    assert.equal(fetched.id, seedIssued.id);
    const createdLive = await live.createInvoice(ISSUER, {
      customerRef: 'customer-live-1',
      currency: 'USD',
      lines: [{ description: 'Item', quantity: 1, unitPrice: { amountMinor: '500', currency: 'USD' }, taxRateBps: 0 }],
    });
    assert.equal(createdLive.id, seedIssued.id);
    assert.equal(calls.at(-1)?.method, 'POST');
    await assert.rejects(() => live.issueInvoice(ISSUER, 'x'.repeat(81)), hasCode('BAD_INPUT', 'invoiceId'));
    const issuedLive = await live.issueInvoice(ISSUER, seedIssued.id, 'live-issue-1');
    assert.equal(issuedLive.id, seedIssued.id);
    assert.equal(calls.at(-1)?.method, 'POST');
    assert.equal(calls.at(-1)?.idem, 'live-issue-1');
    await live.issueInvoice(ISSUER, seedIssued.id);
    assert.equal(calls.at(-1)?.idem, null);
    assert.equal(events[0]?.payload['invoiceNumber'], seedIssued.invoiceNumber);
    assert.equal(events[0]?.payload['currency'], 'USD');
    assert.equal(events[0]?.payload['totalMinor'], seedIssued.totalMinor);
    assert.equal(events[0]?.payload['issuedAt'], seedIssued.issuedAt);
    assert.deepEqual(sumJournal(events[0]?.payload['journal'] as BalancedJournalEntry), { debits: 48713n, credits: 48713n });
    assert.equal(events[1]?.idempotencyKey, `issue:${seedIssued.id}`);

    await assert.rejects(() => live.recordPayment(ISSUER, {
      invoiceId: 'x'.repeat(81), amount: { amountMinor: '100', currency: 'USD' }, method: 'card', idempotencyKey: 'lp-1',
    }), hasCode('BAD_INPUT', 'invoiceId'));
    await assert.rejects(() => live.recordPayment(ISSUER, {
      invoiceId: seedPaid.id, amount: { amountMinor: '100', currency: 'USD' }, method: 'm'.repeat(65), idempotencyKey: 'lp-2',
    }), hasCode('BAD_INPUT', 'method'));
    mode = 'multi_pay';
    const paidRes = await live.recordPayment(ISSUER, {
      invoiceId: seedPaid.id, amount: { amountMinor: '32500', currency: 'USD' }, method: 'bank_transfer', idempotencyKey: 'idem-seed-pay-1001',
    });
    assert.equal(paidRes.id, seedPaid.id);
    assert.equal(calls.at(-1)?.method, 'POST');
    assert.equal(
      calls.at(-1)?.body,
      JSON.stringify({ amount: { amountMinor: '32500', currency: 'USD' }, method: 'bank_transfer' }),
    );
    mode = 'ok';
    const livePayEv = events.find((e) => e.topic === 'invoice.payment.received');
    assert.ok(livePayEv);
    assert.equal(livePayEv.idempotencyKey, 'idem-seed-pay-1001');
    assert.equal(livePayEv.payload['invoiceId'], seedPaid.id);
    assert.equal(livePayEv.payload['invoiceNumber'], seedPaid.invoiceNumber);
    assert.equal(livePayEv.payload['paymentId'], 'pay-match');
    assert.equal(livePayEv.payload['status'], 'paid');
    assert.deepEqual(sumJournal(livePayEv.payload['journal'] as BalancedJournalEntry), { debits: 32500n, credits: 32500n });

    await assert.rejects(() => live.voidInvoice(VOIDER, 'x'.repeat(81), 'cancelled'), hasCode('BAD_INPUT', 'invoiceId'));
    await assert.rejects(() => live.voidInvoice(VOIDER, seedIssued.id, 'r'.repeat(501)), hasCode('BAD_INPUT', 'reason'));
    await live.voidInvoice(VOIDER, seedIssued.id, 'cancelled');
    assert.equal(calls.at(-1)?.method, 'POST');
    assert.equal(calls.at(-1)?.body, JSON.stringify({ reason: 'cancelled' }));

    await assert.rejects(() => live.issueCreditNote(VOIDER, {
      invoiceId: 'x'.repeat(81), amount: { amountMinor: '500', currency: 'USD' }, reason: 'refund', idempotencyKey: 'lc-1',
    }), hasCode('BAD_INPUT', 'invoiceId'));
    await assert.rejects(() => live.issueCreditNote(VOIDER, {
      invoiceId: seedPaid.id, amount: { amountMinor: '0', currency: 'USD' }, reason: 'refund', idempotencyKey: 'lc-2',
    }), hasCode('BAD_INPUT', 'amountMinor'));
    const cn = await live.issueCreditNote(VOIDER, {
      invoiceId: seedPaid.id, amount: { amountMinor: '500', currency: 'USD' }, reason: 'refund', idempotencyKey: 'live-cn-1',
    });
    assert.equal(cn.id, 'cn-live-1');
    assert.equal(calls.at(-1)?.idem, 'live-cn-1');
    assert.equal(calls.at(-1)?.body, JSON.stringify({ amount: { amountMinor: '500', currency: 'USD' }, reason: 'refund' }));
    assert.deepEqual(events.map((e) => e.topic), ['invoice.issued', 'invoice.issued', 'invoice.payment.received']);
    assert.equal(calls.find((c) => c.url.endsWith('/payments'))?.idem, 'idem-seed-pay-1001');

    mode = 'timeout';
    await assert.rejects(() => live.getInvoice(READER, seedIssued.id), hasCode('UPSTREAM_TIMEOUT'));
    mode = 'net_err';
    await assert.rejects(() => live.getInvoice(READER, seedIssued.id), hasCode('UPSTREAM', 'ECONNRESET'));
    mode = 'non_err';
    await assert.rejects(() => live.getInvoice(READER, seedIssued.id), hasCode('UPSTREAM', 'network error'));
    mode = 'bad_req';
    await assert.rejects(() => live.getInvoice(READER, seedIssued.id), hasCode('BAD_INPUT', 'getInvoice'));
    mode = 'unprocessable';
    await assert.rejects(() => live.getInvoice(READER, seedIssued.id), hasCode('BAD_INPUT', 'getInvoice'));
    mode = 'unauth';
    await assert.rejects(() => live.getInvoice(READER, seedIssued.id), hasCode('DENIED', 'getInvoice'));
    mode = 'forbidden';
    await assert.rejects(() => live.getInvoice(READER, seedIssued.id), hasCode('DENIED', 'getInvoice'));
    mode = 'srv_err';
    await assert.rejects(() => live.getInvoice(READER, seedIssued.id), hasCode('UPSTREAM', 'getInvoice'));
    mode = 'conflict';
    await assert.rejects(() => live.issueInvoice(ISSUER, seedIssued.id, 'dup'), hasCode('IDEMPOTENCY_CONFLICT'));
    mode = 'not_found';
    await assert.rejects(() => live.getInvoice(READER, 'inv-404'), hasCode('NOT_FOUND'));
    mode = 'bad_json';
    await assert.rejects(() => live.getInvoice(READER, seedIssued.id), hasCode('UPSTREAM'));
    mode = 'bad_list';
    await assert.rejects(() => live.listInvoices(READER), hasCode('UPSTREAM', 'missing invoices array'));
    mode = 'bad_list_type';
    await assert.rejects(() => live.listInvoices(READER), hasCode('UPSTREAM', 'missing invoices array'));
  } finally {
    if (prevEnv === undefined) delete process.env[envName];
    else process.env[envName] = prevEnv;
  }
});
