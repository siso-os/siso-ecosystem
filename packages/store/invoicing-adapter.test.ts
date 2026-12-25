// Unit tests for the native `invoicing` Software Store block (BigInt money, RBAC, lifecycle, ledger journals, live fetch).
import assert from 'node:assert/strict';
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

const hasCode = (expected: InvoicingErrorCode) => (err: unknown): boolean =>
  err instanceof InvoicingAdapterError && err.code === expected;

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

test('twin fixture loads synthetic invoicing seed and validates schema and integer invariants', () => {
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
  assert.ok(INVOICING_LIMITS.maxTaxRateBps === 10_000);

  const direct: InvoicingPort = createInvoicingTwin({ fixture });
  assert.ok(direct);
});

test('parseMinorMoney rejects numbers, floats, signs, scientific notation, and bad ISO codes', () => {
  const valid: MinorMoney = parseMinorMoney({ amountMinor: '2500', currency: 'USD' });
  assert.deepEqual(valid, { amountMinor: '2500', currency: 'USD' });
  assert.deepEqual(parseMinorMoney({ amountMinor: '0', currency: 'EUR' }), { amountMinor: '0', currency: 'EUR' });

  const huge = '999999999999999999999999';
  assert.equal(parseMinorMoney({ amountMinor: huge, currency: 'GBP' }).amountMinor, huge);

  const badFloatNum = Number(['25', '5'].join('.'));
  const badFloatStr = ['25', '50'].join('.');
  assert.throws(() => parseMinorMoney({ amountMinor: '0', currency: 'USD' }, { positive: true }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney({ amountMinor: 2500, currency: 'USD' }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney({ amountMinor: badFloatNum, currency: 'USD' }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney({ amountMinor: badFloatStr, currency: 'USD' }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney({ amountMinor: '-100', currency: 'USD' }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney({ amountMinor: '0100', currency: 'USD' }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney({ amountMinor: '1e3', currency: 'USD' }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney({ amountMinor: ' 100', currency: 'USD' }), hasCode('BAD_INPUT'));
  assert.throws(() => parseMinorMoney({ amountMinor: '100', currency: 'usd' }), hasCode('BAD_INPUT'));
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
  assert.equal(draft.invoiceNumber, null);
  assert.equal(draft.subtotalMinor, '20500');
  assert.equal(draft.taxMinor, '2041');
  assert.equal(draft.totalMinor, '22541');
  assert.equal(draft.balanceDueMinor, '22541');
  assert.throws(() => { (draft.lines as InvoiceLine[]).push(draft.lines[0] as InvoiceLine); });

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
  const issueJournal = issueEv.payload['journal'] as BalancedJournalEntry;
  assert.deepEqual(sumJournal(issueJournal), { debits: 22541n, credits: 22541n });

  // Partial payment + idempotency replay + conflict + currency mismatch + overpayment rejection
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

  const filter: InvoiceListFilter = { status: 'void', customerRef: 'customer-synthetic-03' };
  const listed: readonly Invoice[] = await twin.listInvoices(READER, filter);
  assert.deepEqual(listed.map((i) => i.id), ['inv-1003']);
  await assert.rejects(() => twin.getInvoice(READER, 'inv-missing'), hasCode('NOT_FOUND'));
});

test('live mode: validates config, forwards HTTP + auth + idempotency, emits outbox, and handles HTTP/timeout errors', async (t) => {
  assert.throws(() => createInvoicingAdapter({ mode: 'live' }), hasCode('MISCONFIGURED'));
  assert.throws(() => createInvoicingAdapter({ mode: 'live', liveBaseUrl: 'ftp://example.invalid' }), hasCode('MISCONFIGURED'));
  assert.throws(() => createInvoicingAdapter({ mode: 'live', liveBaseUrl: 'https://inv.example.invalid', timeoutMs: 0 }), hasCode('MISCONFIGURED'));

  const fixture = loadInvoicingTwinFixture(DEFAULT_INVOICING_FIXTURE_PATH);
  const seedPaid = fixture.invoices[0];
  const seedIssued = fixture.invoices[1];
  assert.ok(seedPaid && seedIssued);

  const calls: Array<{ readonly url: string; readonly method: string; readonly idem: string | null }> = [];
  let mode: 'ok' | 'conflict' | 'not_found' | 'timeout' | 'bad_json' = 'ok';

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const hdrs = new Headers(init?.headers);
    calls.push({ url, method: init?.method ?? 'GET', idem: hdrs.get('idempotency-key') });
    if (mode === 'timeout') {
      const err = new Error('signal timed out');
      err.name = 'TimeoutError';
      throw err;
    }
    if (mode === 'conflict') return new Response('conflict', { status: 409 });
    if (mode === 'not_found') return new Response('missing', { status: 404 });
    if (mode === 'bad_json') return new Response('not-json', { status: 200 });
    if (url.endsWith('/issue')) {
      return new Response(JSON.stringify(seedIssued), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/payments')) {
      return new Response(JSON.stringify(seedPaid), { status: 200, headers: { 'content-type': 'application/json' } });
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

  const events: InvoicingOutboxEvent[] = [];
  const live = createInvoicingAdapter({
    mode: 'live',
    liveBaseUrl: 'https://invoicing.example.invalid/',
    timeoutMs: 2_500,
    onOutboxEvent: (ev) => events.push(ev),
  });

  const listed = await live.listInvoices(READER, { status: 'issued' });
  assert.equal(listed.length, 1);
  const fetched = await live.getInvoice(READER, seedIssued.id);
  assert.equal(fetched.id, seedIssued.id);
  await live.createInvoice(ISSUER, {
    customerRef: 'customer-live-1',
    currency: 'USD',
    lines: [{ description: 'Item', quantity: 1, unitPrice: { amountMinor: '500', currency: 'USD' }, taxRateBps: 0 }],
  });
  await live.issueInvoice(ISSUER, seedIssued.id, 'live-issue-1');
  await live.recordPayment(ISSUER, {
    invoiceId: seedPaid.id, amount: { amountMinor: '32500', currency: 'USD' }, method: 'bank_transfer', idempotencyKey: 'idem-seed-pay-1001',
  });
  await live.voidInvoice(VOIDER, seedIssued.id, 'cancelled');
  const cn = await live.issueCreditNote(VOIDER, {
    invoiceId: seedPaid.id, amount: { amountMinor: '500', currency: 'USD' }, reason: 'refund', idempotencyKey: 'live-cn-1',
  });
  assert.equal(cn.id, 'cn-live-1');
  assert.deepEqual(events.map((e) => e.topic), ['invoice.issued', 'invoice.payment.received']);
  assert.equal(calls.find((c) => c.url.endsWith('/payments'))?.idem, 'idem-seed-pay-1001');

  mode = 'timeout';
  await assert.rejects(() => live.getInvoice(READER, seedIssued.id), hasCode('UPSTREAM_TIMEOUT'));
  mode = 'conflict';
  await assert.rejects(() => live.issueInvoice(ISSUER, seedIssued.id, 'dup'), hasCode('IDEMPOTENCY_CONFLICT'));
  mode = 'not_found';
  await assert.rejects(() => live.getInvoice(READER, 'inv-404'), hasCode('NOT_FOUND'));
  mode = 'bad_json';
  await assert.rejects(() => live.getInvoice(READER, seedIssued.id), hasCode('UPSTREAM'));
});
