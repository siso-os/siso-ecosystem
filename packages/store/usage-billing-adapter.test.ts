// Comprehensive tests for the usage-billing adapter (Lago twin + live fetch, RBAC, BigInt money, balanced journals).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ActorContext, AdapterMode } from './support-inbox-adapter.ts';
import {
  DEFAULT_USAGE_BILLING_FIXTURE_PATH,
  KNOWN_ISO4217_CURRENCIES,
  UsageBillingError,
  assertSameCurrency,
  buildBalancedInvoiceJournal,
  createUsageBillingAdapter,
  createUsageBillingTwin,
  loadUsageBillingTwinFixture,
  parseMinorMoney,
  validateBalancedJournal,
  type BillingInvoice,
  type BillingPlan,
  type CrmContactCreatedEvent,
  type LedgerJournalEntry,
  type Subscription,
  type UsageBillingErrorCode,
  type UsageBillingOutboxEvent,
  type UsageBillingPort,
  type UsageBillingTwinFixture,
  type UsageEvent,
} from './usage-billing-adapter.ts';

const READER: ActorContext = { seatId: 'seat-read', capabilities: ['subscriptions.read'] };
const WRITER: ActorContext = { seatId: 'seat-write', capabilities: ['subscriptions.read', 'subscriptions.write'] };
const METER: ActorContext = { seatId: 'seat-meter', capabilities: ['subscriptions.read', 'usage.ingest'] };
const FULL: ActorContext = {
  seatId: 'seat-full',
  capabilities: ['subscriptions.read', 'subscriptions.write', 'usage.ingest'],
};

const hasErr = (code: UsageBillingErrorCode, snippet: string) => (err: unknown): boolean =>
  err instanceof UsageBillingError
  && err.name === 'UsageBillingError'
  && err.code === code
  && err.message.includes(snippet);

const SAMPLE_PLAN: BillingPlan = {
  id: 'plan-1',
  code: 'pro_monthly',
  name: 'Pro Monthly',
  interval: 'monthly',
  baseFee: { amountMinor: '5000', currency: 'USD' },
  billableMetricCode: 'api_calls',
  unitPrice: { amountMinor: '3', currency: 'USD' },
};

const SAMPLE_SUB: Subscription = {
  id: 'sub-200',
  externalSubscriptionId: 'ext-sub-200',
  externalCustomerId: 'cust-syn-01',
  planCode: 'pro_monthly',
  currency: 'USD',
  status: 'active',
  startedAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  canceledAt: null,
  idempotencyKey: 'k-sub-200',
};

const SAMPLE_EVENT: UsageEvent = {
  transactionId: 'tx-200',
  externalSubscriptionId: 'ext-sub-200',
  metricCode: 'api_calls',
  units: '25',
  timestamp: '2026-12-10T10:00:00Z',
};

const SAMPLE_INVOICE_FINAL: BillingInvoice = {
  id: 'inv-200',
  number: 'INV-2026-0200',
  externalSubscriptionId: 'ext-sub-200',
  externalCustomerId: 'cust-syn-01',
  planCode: 'pro_monthly',
  periodStart: '2026-12-01T00:00:00Z',
  periodEnd: '2027-01-01T00:00:00Z',
  status: 'finalized',
  currency: 'USD',
  baseAmountMinor: '5000',
  meteredUnits: '25',
  meteredAmountMinor: '75',
  totalAmountMinor: '5075',
  wire: 'int-string+iso4217',
  ledgerSync: 'post-journal',
  lineItems: [
    {
      kind: 'base_fee',
      description: 'Pro Monthly recurring base fee',
      quantity: '1',
      unitPriceMinor: '5000',
      amountMinor: '5000',
      currency: 'USD',
    },
    {
      kind: 'metered_usage',
      description: 'api_calls metered usage',
      quantity: '25',
      unitPriceMinor: '3',
      amountMinor: '75',
      currency: 'USD',
    },
  ],
  journal: {
    entryId: 'jrn-inv-200',
    currency: 'USD',
    wire: 'int-string+iso4217',
    ledgerSync: 'post-journal',
    referenceType: 'usage_billing.invoice',
    referenceId: 'inv-200',
    totalDebitMinor: '5075',
    totalCreditMinor: '5075',
    lines: [
      { account: 'ar:customer', debitMinor: '5075', creditMinor: '0' },
      { account: 'revenue:subscription', debitMinor: '0', creditMinor: '5000' },
      { account: 'revenue:metered', debitMinor: '0', creditMinor: '75' },
    ],
  },
  finalizedAt: '2026-12-25T09:00:00Z',
  idempotencyKey: 'k-inv-200',
};

const jsonRes = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

void test('default twin fixture loads cleanly with synthetic @example domains and balanced invoice', () => {
  const fixture: UsageBillingTwinFixture = loadUsageBillingTwinFixture(DEFAULT_USAGE_BILLING_FIXTURE_PATH);
  assert.equal(fixture.schema, 'siso.twin-fixture/1');
  assert.equal(fixture.block, 'usage-billing');
  assert.equal(fixture.syntheticOnly, true);
  assert.equal(fixture.upstream, 'getlago/lago');
  assert.equal(fixture.plans.length, 2);
  assert.equal(fixture.customers.length, 2);
  assert.equal(fixture.subscriptions.length, 2);
  assert.equal(fixture.usageEvents.length, 3);
  assert.equal(fixture.invoices.length, 1);
  for (const customer of fixture.customers) {
    assert.match(customer.email, /@example\.(com|org)$/);
  }
  assert.deepEqual(fixture.invoices[0], {
    id: 'inv-100',
    number: 'INV-2026-0100',
    externalSubscriptionId: 'ext-sub-101',
    externalCustomerId: 'cust-syn-01',
    planCode: 'starter_monthly',
    periodStart: '2026-11-01T00:00:00Z',
    periodEnd: '2026-12-01T00:00:00Z',
    status: 'finalized',
    currency: 'USD',
    baseAmountMinor: '2900',
    meteredUnits: '100',
    meteredAmountMinor: '200',
    totalAmountMinor: '3100',
    wire: 'int-string+iso4217',
    ledgerSync: 'post-journal',
    lineItems: [
      {
        kind: 'base_fee',
        description: 'Starter Monthly recurring base fee',
        quantity: '1',
        unitPriceMinor: '2900',
        amountMinor: '2900',
        currency: 'USD',
      },
      {
        kind: 'metered_usage',
        description: 'api_calls metered usage',
        quantity: '100',
        unitPriceMinor: '2',
        amountMinor: '200',
        currency: 'USD',
      },
    ],
    journal: {
      entryId: 'jrn-inv-100',
      currency: 'USD',
      wire: 'int-string+iso4217',
      ledgerSync: 'post-journal',
      referenceType: 'usage_billing.invoice',
      referenceId: 'inv-100',
      totalDebitMinor: '3100',
      totalCreditMinor: '3100',
      lines: [
        { account: 'ar:customer', debitMinor: '3100', creditMinor: '0' },
        { account: 'revenue:subscription', debitMinor: '0', creditMinor: '2900' },
        { account: 'revenue:metered', debitMinor: '0', creditMinor: '200' },
      ],
    },
    finalizedAt: '2026-12-01T00:10:00Z',
    idempotencyKey: 'seed-inv-100',
  });
  assert.equal(fixture.subscriptions[0]?.canceledAt, null);
  assert.ok(KNOWN_ISO4217_CURRENCIES.has('USD'));
  assert.ok(!KNOWN_ISO4217_CURRENCIES.has('ZZZ'));
});

void test('parseMinorMoney and assertSameCurrency enforce strict BigInt integer-minor contract', () => {
  assert.deepEqual(parseMinorMoney({ amountMinor: '0', currency: 'USD' }), { amountMinor: '0', currency: 'USD' });
  assert.deepEqual(
    parseMinorMoney({ amountMinor: '90071992547409931234', currency: 'EUR' }, { positive: true }),
    { amountMinor: '90071992547409931234', currency: 'EUR' },
  );
  assert.deepEqual(parseMinorMoney({ amountMinor: '0042', currency: 'GBP' }), { amountMinor: '42', currency: 'GBP' });
  assert.equal(assertSameCurrency('USD', 'USD', 'test'), 'USD');

  const floatVal: unknown = JSON.parse('12.34');
  assert.throws(() => parseMinorMoney(null), hasErr('BAD_INPUT', 'money must be an object'));
  assert.throws(() => parseMinorMoney([]), hasErr('BAD_INPUT', 'money must be an object'));
  assert.throws(() => parseMinorMoney({ amountMinor: floatVal, currency: 'USD' }), hasErr('BAD_INPUT', 'unsigned integer string'));
  assert.throws(() => parseMinorMoney({ amountMinor: 100, currency: 'USD' }), hasErr('BAD_INPUT', 'unsigned integer string'));
  assert.throws(() => parseMinorMoney({ amountMinor: ['12', '34'].join('.'), currency: 'USD' }), hasErr('BAD_INPUT', 'unsigned integer string'));
  assert.throws(() => parseMinorMoney({ amountMinor: '-50', currency: 'USD' }), hasErr('BAD_INPUT', 'unsigned integer string'));
  assert.throws(() => parseMinorMoney({ amountMinor: '', currency: 'USD' }), hasErr('BAD_INPUT', 'unsigned integer string'));
  assert.throws(() => parseMinorMoney({ amountMinor: '1e3', currency: 'USD' }), hasErr('BAD_INPUT', 'unsigned integer string'));
  assert.throws(
    () => parseMinorMoney({ amountMinor: '0', currency: 'USD' }, { positive: true }),
    hasErr('BAD_INPUT', 'strictly greater than zero'),
  );
  assert.throws(() => parseMinorMoney({ amountMinor: '10', currency: 'usd' }), hasErr('BAD_INPUT', '3-letter uppercase ISO-4217'));
  assert.throws(() => parseMinorMoney({ amountMinor: '10', currency: 'ZZZ' }), hasErr('BAD_INPUT', 'not a supported ISO-4217'));
  assert.throws(() => assertSameCurrency('USD', 'EUR', 'price'), hasErr('BAD_INPUT', 'price currency mismatch: "USD" !== "EUR"'));
  assert.throws(() => assertSameCurrency('ZZZ', 'USD', 'price'), hasErr('BAD_INPUT', 'price.currency'));
  assert.throws(() => assertSameCurrency('USD', 'ZZZ', 'price'), hasErr('BAD_INPUT', 'price.expectedCurrency'));
});

void test('buildBalancedInvoiceJournal and validateBalancedJournal enforce double-entry invariants', () => {
  const both = buildBalancedInvoiceJournal('inv-a', 'USD', 2900n, 1000n);
  assert.equal(both.entryId, 'jrn-inv-a');
  assert.equal(both.totalDebitMinor, '3900');
  assert.equal(both.totalCreditMinor, '3900');
  assert.equal(both.lines.length, 3);
  assert.deepEqual(both.lines[0], { account: 'ar:customer', debitMinor: '3900', creditMinor: '0' });
  assert.deepEqual(both.lines[1], { account: 'revenue:subscription', debitMinor: '0', creditMinor: '2900' });
  assert.deepEqual(both.lines[2], { account: 'revenue:metered', debitMinor: '0', creditMinor: '1000' });

  const baseOnly = buildBalancedInvoiceJournal('inv-b', 'EUR', 500n, 0n);
  assert.equal(baseOnly.lines.length, 2);
  assert.equal(baseOnly.lines[1]?.account, 'revenue:subscription');

  const meteredOnly = buildBalancedInvoiceJournal('inv-c', 'GBP', 0n, 750n);
  assert.equal(meteredOnly.lines.length, 2);
  assert.equal(meteredOnly.lines[1]?.account, 'revenue:metered');

  const zero = buildBalancedInvoiceJournal('inv-z', 'USD', 0n, 0n);
  assert.equal(zero.totalDebitMinor, '0');
  assert.equal(zero.totalCreditMinor, '0');
  assert.equal(zero.lines.length, 0);

  assert.throws(() => buildBalancedInvoiceJournal('inv-n', 'USD', -1n, 0n), hasErr('BAD_INPUT', 'non-negative'));
  assert.throws(() => buildBalancedInvoiceJournal('inv-n2', 'USD', 0n, -1n), hasErr('BAD_INPUT', 'non-negative'));
  assert.throws(() => buildBalancedInvoiceJournal('bad id', 'USD', 100n, 0n), hasErr('BAD_INPUT', 'journal.entryId'));

  const valid: LedgerJournalEntry = both;
  assert.throws(
    () => validateBalancedJournal({ ...valid, entryId: 'bad id' }),
    hasErr('BAD_INPUT', 'journal.entryId'),
  );
  assert.throws(
    () => validateBalancedJournal({ ...valid, referenceId: 'bad id' }),
    hasErr('BAD_INPUT', 'journal.referenceId'),
  );
  const badWire = JSON.parse(JSON.stringify({ ...valid, wire: 'float' }));
  assert.throws(
    () => validateBalancedJournal(badWire),
    hasErr('UNBALANCED_JOURNAL', 'int-string+iso4217 and post-journal'),
  );
  const badSync = JSON.parse(JSON.stringify({ ...valid, ledgerSync: 'none' }));
  assert.throws(
    () => validateBalancedJournal(badSync),
    hasErr('UNBALANCED_JOURNAL', 'int-string+iso4217 and post-journal'),
  );
  const badRef = JSON.parse(JSON.stringify({ ...valid, referenceType: 'other' }));
  assert.throws(
    () => validateBalancedJournal(badRef),
    hasErr('UNBALANCED_JOURNAL', 'referenceType must be usage_billing.invoice'),
  );
  assert.throws(
    () => validateBalancedJournal({
      ...valid,
      lines: [{ account: 'BAD ACCOUNT', debitMinor: '10', creditMinor: '0' }],
    }),
    hasErr('UNBALANCED_JOURNAL', 'invalid account'),
  );
  assert.throws(
    () => validateBalancedJournal({
      ...valid,
      totalDebitMinor: '10',
      totalCreditMinor: '10',
      lines: [{ account: 'ar:customer', debitMinor: '10', creditMinor: '10' }],
    }),
    hasErr('UNBALANCED_JOURNAL', 'exactly one positive debit or credit'),
  );
  assert.throws(
    () => validateBalancedJournal({
      ...valid,
      totalDebitMinor: '0',
      totalCreditMinor: '0',
      lines: [{ account: 'ar:customer', debitMinor: '0', creditMinor: '0' }],
    }),
    hasErr('UNBALANCED_JOURNAL', 'exactly one positive debit or credit'),
  );
  assert.throws(
    () => validateBalancedJournal({
      ...valid,
      totalDebitMinor: '3900',
      totalCreditMinor: '3899',
    }),
    hasErr('UNBALANCED_JOURNAL', 'unbalanced'),
  );
  assert.throws(
    () => validateBalancedJournal({
      ...valid,
      totalDebitMinor: '4000',
      totalCreditMinor: '4000',
    }),
    hasErr('UNBALANCED_JOURNAL', 'unbalanced'),
  );
});

void test('twin mode enforces capabilities on every method', async () => {
  const mode: AdapterMode = 'twin';
  const port: UsageBillingPort = createUsageBillingAdapter({ mode });
  const noCap: ActorContext = { seatId: 'seat-none', capabilities: [] };
  const contactEv: CrmContactCreatedEvent = {
    topic: 'crm.contact.created',
    idempotencyKey: 'crm-1',
    payload: {
      externalCustomerId: 'cust-1',
      contactRef: 'contact-1',
      name: 'Demo',
      email: 'demo@example.com',
      currency: 'USD',
    },
  };

  await assert.rejects(() => port.listPlans(noCap), hasErr('DENIED', 'subscriptions.read'));
  await assert.rejects(() => port.listSubscriptions(noCap), hasErr('DENIED', 'subscriptions.read'));
  await assert.rejects(() => port.listUsageEvents(noCap), hasErr('DENIED', 'subscriptions.read'));
  await assert.rejects(() => port.listInvoices(noCap), hasErr('DENIED', 'subscriptions.read'));
  await assert.rejects(() => port.createPlan(READER, SAMPLE_PLAN), hasErr('DENIED', 'subscriptions.write'));
  await assert.rejects(() => port.registerCustomerFromEvent(READER, contactEv), hasErr('DENIED', 'subscriptions.write'));
  await assert.rejects(
    () => port.createSubscription(METER, {
      externalSubscriptionId: 's1', externalCustomerId: 'c1', planCode: 'p1', idempotencyKey: 'k1',
    }),
    hasErr('DENIED', 'subscriptions.write'),
  );
  await assert.rejects(() => port.transitionSubscription(METER, 'ext-sub-101', 'paused'), hasErr('DENIED', 'subscriptions.write'));
  await assert.rejects(() => port.ingestUsageEvent(WRITER, SAMPLE_EVENT), hasErr('DENIED', 'usage.ingest'));
  await assert.rejects(
    () => port.generateInvoice(METER, {
      externalSubscriptionId: 'ext-sub-101',
      periodStart: '2026-12-01T00:00:00Z',
      periodEnd: '2027-01-01T00:00:00Z',
      idempotencyKey: 'inv-k1',
    }),
    hasErr('DENIED', 'subscriptions.write'),
  );
  await assert.rejects(() => port.finalizeInvoice(METER, 'inv-100', 'fin-k1'), hasErr('DENIED', 'subscriptions.write'));
});

void test('twin mode covers plans, crm.contact.created, subscriptions state machine, usage dedupe, and invoice journal', async () => {
  const outbox: UsageBillingOutboxEvent[] = [];
  let clock = '2026-12-25T10:00:00Z';
  const twin = createUsageBillingTwin({
    now: () => clock,
    onOutboxEvent: (ev) => { outbox.push(ev); },
  });

  // Plans
  const initialPlans = await twin.listPlans(READER);
  assert.deepEqual(initialPlans.map((p) => p.code), ['growth_monthly_eur', 'starter_monthly']);
  const createdPlan = await twin.createPlan(WRITER, {
    code: 'scale_yearly',
    name: 'Scale Yearly',
    interval: 'yearly',
    baseFee: { amountMinor: '120000', currency: 'USD' },
    billableMetricCode: 'seats',
    unitPrice: { amountMinor: '1000', currency: 'USD' },
  });
  assert.equal(createdPlan.id, 'plan-3');
  assert.equal(createdPlan.code, 'scale_yearly');
  await assert.rejects(
    () => twin.createPlan(WRITER, { ...createdPlan }),
    hasErr('CONFLICT', 'already exists'),
  );
  const badIntervalPlan = JSON.parse(JSON.stringify({ ...createdPlan, code: 'bad_int', interval: 'weekly' }));
  await assert.rejects(
    () => twin.createPlan(WRITER, badIntervalPlan),
    hasErr('BAD_INPUT', 'monthly" or "yearly'),
  );
  await assert.rejects(
    () => twin.createPlan(WRITER, { ...createdPlan, code: 'bad id' }),
    hasErr('BAD_INPUT', 'code must be 1..128 chars'),
  );
  await assert.rejects(
    () => twin.createPlan(WRITER, { ...createdPlan, code: 'bad_metric_plan', billableMetricCode: 'bad id' }),
    hasErr('BAD_INPUT', 'billableMetricCode must be 1..128 chars'),
  );
  await assert.rejects(
    () => twin.createPlan(WRITER, {
      ...createdPlan,
      code: 'bad_cur',
      unitPrice: { amountMinor: '100', currency: 'EUR' },
    }),
    hasErr('BAD_INPUT', 'unitPrice currency mismatch'),
  );
  const zeroUnitPlan = await twin.createPlan(WRITER, {
    code: 'flat_monthly',
    name: 'Flat Monthly',
    interval: 'monthly',
    baseFee: { amountMinor: '0', currency: 'USD' },
    billableMetricCode: 'events',
    unitPrice: { amountMinor: '0', currency: 'USD' },
  });
  assert.deepEqual(zeroUnitPlan.baseFee, { amountMinor: '0', currency: 'USD' });
  assert.deepEqual(zeroUnitPlan.unitPrice, { amountMinor: '0', currency: 'USD' });

  // crm.contact.created consumer
  const crmEv: CrmContactCreatedEvent = {
    topic: 'crm.contact.created',
    idempotencyKey: 'crm-ev-3',
    payload: {
      externalCustomerId: 'cust-syn-03',
      contactRef: 'contact-synthetic-03',
      name: 'Acme Demo Co',
      email: 'ops@example.com',
      currency: 'USD',
    },
  };
  const c1 = await twin.registerCustomerFromEvent(WRITER, crmEv);
  const c2 = await twin.registerCustomerFromEvent(WRITER, crmEv);
  assert.deepEqual(c1, c2);
  await assert.rejects(
    () => twin.registerCustomerFromEvent(WRITER, {
      ...crmEv,
      payload: { ...crmEv.payload, name: 'Different Name' },
    }),
    hasErr('IDEMPOTENCY_CONFLICT', 'crm-ev-3'),
  );
  await assert.rejects(
    () => twin.registerCustomerFromEvent(WRITER, { ...crmEv, idempotencyKey: 'crm-ev-3-dup' }),
    hasErr('CONFLICT', 'cust-syn-03'),
  );
  const badTopicEv = JSON.parse(JSON.stringify({ ...crmEv, topic: 'crm.contact.updated' }));
  await assert.rejects(
    () => twin.registerCustomerFromEvent(WRITER, badTopicEv),
    hasErr('BAD_INPUT', 'crm.contact.created'),
  );
  await assert.rejects(
    () => twin.registerCustomerFromEvent(WRITER, {
      ...crmEv,
      idempotencyKey: 'crm-bad-email',
      payload: { ...crmEv.payload, externalCustomerId: 'cust-bad', email: 'not-an-email' },
    }),
    hasErr('BAD_INPUT', 'event.payload.email'),
  );
  await assert.rejects(
    () => twin.registerCustomerFromEvent(WRITER, { ...crmEv, idempotencyKey: 'bad id' }),
    hasErr('BAD_INPUT', 'event.idempotencyKey'),
  );

  // Subscriptions create + filter + idempotency + state machine
  const allSubs = await twin.listSubscriptions(READER);
  assert.deepEqual(allSubs.map((s) => s.externalSubscriptionId), ['ext-sub-101', 'ext-sub-102']);
  const filteredSubs = await twin.listSubscriptions(READER, 'cust-syn-02');
  assert.deepEqual(filteredSubs.map((s) => s.externalSubscriptionId), ['ext-sub-102']);

  const subInput = {
    externalSubscriptionId: 'ext-sub-103',
    externalCustomerId: 'cust-syn-03',
    planCode: 'scale_yearly',
    startedAt: '2026-12-01T00:00:00Z',
    idempotencyKey: 'sub-k-103',
  };
  const s1 = await twin.createSubscription(WRITER, subInput);
  const s2 = await twin.createSubscription(WRITER, subInput);
  assert.deepEqual(s1, {
    id: 'sub-103',
    externalSubscriptionId: 'ext-sub-103',
    externalCustomerId: 'cust-syn-03',
    planCode: 'scale_yearly',
    currency: 'USD',
    status: 'active',
    startedAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    canceledAt: null,
    idempotencyKey: 'sub-k-103',
  });
  assert.deepEqual(s1, s2);
  // Seed subscription idempotency replay and conflict
  const seedReplay = await twin.createSubscription(WRITER, {
    externalSubscriptionId: 'ext-sub-101',
    externalCustomerId: 'cust-syn-01',
    planCode: 'starter_monthly',
    startedAt: '2026-12-01T00:00:00Z',
    idempotencyKey: 'seed-sub-101',
  });
  assert.equal(seedReplay.id, 'sub-101');
  await assert.rejects(
    () => twin.createSubscription(WRITER, {
      externalSubscriptionId: 'ext-sub-101',
      externalCustomerId: 'cust-syn-01',
      planCode: 'scale_yearly',
      startedAt: '2026-12-01T00:00:00Z',
      idempotencyKey: 'seed-sub-101',
    }),
    hasErr('IDEMPOTENCY_CONFLICT', 'seed-sub-101'),
  );
  await assert.rejects(
    () => twin.createSubscription(WRITER, { ...subInput, externalSubscriptionId: 'bad id' }),
    hasErr('BAD_INPUT', 'externalSubscriptionId must be 1..128 chars'),
  );
  await assert.rejects(
    () => twin.createSubscription(WRITER, { ...subInput, externalCustomerId: 'bad id' }),
    hasErr('BAD_INPUT', 'externalCustomerId must be 1..128 chars'),
  );
  await assert.rejects(
    () => twin.createSubscription(WRITER, { ...subInput, planCode: 'bad id' }),
    hasErr('BAD_INPUT', 'planCode must be 1..128 chars'),
  );
  await assert.rejects(
    () => twin.createSubscription(WRITER, { ...subInput, idempotencyKey: 'bad id' }),
    hasErr('BAD_INPUT', 'idempotencyKey must be 1..128 chars'),
  );
  await assert.rejects(
    () => twin.createSubscription(WRITER, { ...subInput, startedAt: 'bad-date' }),
    hasErr('BAD_INPUT', 'startedAt must match'),
  );
  await assert.rejects(
    () => twin.createSubscription(WRITER, { ...subInput, planCode: 'starter_monthly' }),
    hasErr('IDEMPOTENCY_CONFLICT', 'sub-k-103'),
  );
  await assert.rejects(
    () => twin.createSubscription(WRITER, { ...subInput, idempotencyKey: 'sub-k-103-other' }),
    hasErr('CONFLICT', 'already exists'),
  );
  await assert.rejects(
    () => twin.createSubscription(WRITER, {
      externalSubscriptionId: 'ext-sub-missing-cust',
      externalCustomerId: 'no-cust',
      planCode: 'scale_yearly',
      idempotencyKey: 'sub-k-mc',
    }),
    hasErr('NOT_FOUND', 'customer "no-cust"'),
  );
  await assert.rejects(
    () => twin.createSubscription(WRITER, {
      externalSubscriptionId: 'ext-sub-missing-plan',
      externalCustomerId: 'cust-syn-03',
      planCode: 'no-plan',
      idempotencyKey: 'sub-k-mp',
    }),
    hasErr('NOT_FOUND', 'plan "no-plan"'),
  );
  await assert.rejects(
    () => twin.createSubscription(WRITER, {
      externalSubscriptionId: 'ext-sub-cur-mismatch',
      externalCustomerId: 'cust-syn-03',
      planCode: 'growth_monthly_eur',
      idempotencyKey: 'sub-k-cm',
    }),
    hasErr('BAD_INPUT', 'currency mismatch'),
  );

  // Default clock when startedAt omitted
  clock = '2026-12-25T10:30:00Z';
  const sAutoClock = await twin.createSubscription(WRITER, {
    externalSubscriptionId: 'ext-sub-104',
    externalCustomerId: 'cust-syn-03',
    planCode: 'starter_monthly',
    idempotencyKey: 'sub-k-104',
  });
  assert.equal(sAutoClock.startedAt, '2026-12-25T10:30:00Z');

  // Transitions: active -> paused -> active -> canceled (terminal)
  clock = '2026-12-25T11:00:00Z';
  const paused = await twin.transitionSubscription(WRITER, 'ext-sub-103', 'paused');
  assert.deepEqual(paused, {
    ...s1,
    status: 'paused',
    updatedAt: '2026-12-25T11:00:00Z',
    canceledAt: null,
  });
  await assert.rejects(
    () => twin.transitionSubscription(WRITER, 'ext-sub-103', 'paused'),
    hasErr('CONFLICT', 'from "paused" to "paused"'),
  );
  clock = '2026-12-25T12:00:00Z';
  const resumed = await twin.transitionSubscription(WRITER, 'ext-sub-103', 'active');
  assert.equal(resumed.status, 'active');
  clock = '2026-12-25T13:00:00Z';
  const canceled = await twin.transitionSubscription(WRITER, 'ext-sub-103', 'canceled');
  assert.equal(canceled.status, 'canceled');
  assert.equal(canceled.canceledAt, '2026-12-25T13:00:00Z');
  await assert.rejects(
    () => twin.transitionSubscription(WRITER, 'ext-sub-103', 'active'),
    hasErr('CONFLICT', 'from "canceled" to "active"'),
  );
  await assert.rejects(
    () => twin.transitionSubscription(WRITER, 'bad id', 'paused'),
    hasErr('BAD_INPUT', 'externalSubscriptionId must be 1..128 chars'),
  );
  clock = 'bad-clock';
  await assert.rejects(
    () => twin.transitionSubscription(WRITER, 'ext-sub-104', 'paused'),
    hasErr('BAD_INPUT', 'clock must match'),
  );
  clock = '2026-12-25T13:30:00Z';
  await assert.rejects(
    () => twin.transitionSubscription(WRITER, 'ext-sub-missing', 'paused'),
    hasErr('NOT_FOUND', 'does not exist'),
  );
  const badStatus = JSON.parse('"invalid"');
  await assert.rejects(
    () => twin.transitionSubscription(WRITER, 'ext-sub-101', badStatus),
    hasErr('BAD_INPUT', 'active", "paused", or "canceled"'),
  );
});

void test('twin mode handles idempotent metered usage ingestion, invoice calculation, and balanced journal finalization', async () => {
  const outbox: UsageBillingOutboxEvent[] = [];
  let clock = '2026-12-25T13:00:00Z';
  const twin = createUsageBillingTwin({
    now: () => clock,
    onOutboxEvent: (ev) => { outbox.push(ev); },
  });
  await twin.registerCustomerFromEvent(WRITER, {
    topic: 'crm.contact.created',
    idempotencyKey: 'crm-ev-u',
    payload: {
      externalCustomerId: 'cust-syn-03',
      contactRef: 'contact-synthetic-03',
      name: 'Acme Demo Co',
      email: 'ops@example.com',
      currency: 'USD',
    },
  });
  await twin.createSubscription(WRITER, {
    externalSubscriptionId: 'ext-sub-103',
    externalCustomerId: 'cust-syn-03',
    planCode: 'starter_monthly',
    idempotencyKey: 'sub-k-u-103',
  });
  await twin.transitionSubscription(WRITER, 'ext-sub-103', 'canceled');
  await twin.createSubscription(WRITER, {
    externalSubscriptionId: 'ext-sub-104',
    externalCustomerId: 'cust-syn-03',
    planCode: 'starter_monthly',
    idempotencyKey: 'sub-k-u-104',
  });

  // Usage event ingestion & deduplication
  const uSeed = await twin.listUsageEvents(READER);
  assert.equal(uSeed.length, 3);
  const uFiltered = await twin.listUsageEvents(READER, 'ext-sub-102');
  assert.deepEqual(uFiltered.map((e) => e.transactionId), ['tx-seed-103']);

  const uNew: UsageEvent = {
    transactionId: 'tx-new-1',
    externalSubscriptionId: 'ext-sub-101',
    metricCode: 'api_calls',
    units: '250',
    timestamp: '2026-12-01T00:00:00Z', // inclusive start boundary
  };
  const r1 = await twin.ingestUsageEvent(METER, uNew);
  assert.equal(r1.deduplicated, false);
  const r2 = await twin.ingestUsageEvent(METER, uNew);
  assert.equal(r2.deduplicated, true);
  assert.deepEqual(r2.event, r1.event);
  // Seed usage event idempotency replay and conflict
  const seedEvReplay = await twin.ingestUsageEvent(METER, {
    transactionId: 'tx-seed-101',
    externalSubscriptionId: 'ext-sub-101',
    metricCode: 'api_calls',
    units: '150',
    timestamp: '2026-12-10T12:00:00Z',
  });
  assert.equal(seedEvReplay.deduplicated, true);
  await assert.rejects(
    () => twin.ingestUsageEvent(METER, {
      transactionId: 'tx-seed-101',
      externalSubscriptionId: 'ext-sub-101',
      metricCode: 'api_calls',
      units: '151',
      timestamp: '2026-12-10T12:00:00Z',
    }),
    hasErr('IDEMPOTENCY_CONFLICT', 'tx-seed-101'),
  );
  await assert.rejects(
    () => twin.ingestUsageEvent(METER, { ...uNew, units: '251' }),
    hasErr('IDEMPOTENCY_CONFLICT', 'tx-new-1'),
  );
  await assert.rejects(
    () => twin.ingestUsageEvent(METER, { ...uNew, transactionId: 'tx-miss-sub', externalSubscriptionId: 'no-sub' }),
    hasErr('NOT_FOUND', 'no-sub'),
  );
  await assert.rejects(
    () => twin.ingestUsageEvent(METER, { ...uNew, transactionId: 'tx-canceled', externalSubscriptionId: 'ext-sub-103' }),
    hasErr('CONFLICT', 'canceled subscription'),
  );
  await assert.rejects(
    () => twin.ingestUsageEvent(METER, { ...uNew, transactionId: 'tx-wrong-metric', metricCode: 'wrong_metric' }),
    hasErr('BAD_INPUT', 'does not match plan'),
  );

  // Boundary event at exclusive periodEnd should NOT be counted in December invoice
  await twin.ingestUsageEvent(METER, {
    transactionId: 'tx-next-period',
    externalSubscriptionId: 'ext-sub-101',
    metricCode: 'api_calls',
    units: '999',
    timestamp: '2027-01-01T00:00:00Z',
  });
  // Event on another subscription should NOT be counted in ext-sub-101 invoice
  await twin.ingestUsageEvent(METER, {
    transactionId: 'tx-other-sub',
    externalSubscriptionId: 'ext-sub-104',
    metricCode: 'api_calls',
    units: '500',
    timestamp: '2026-12-15T00:00:00Z',
  });

  // Sort order check when two events share same timestamp (inserted out of transactionId order)
  await twin.ingestUsageEvent(METER, {
    transactionId: 'tx-tie-b',
    externalSubscriptionId: 'ext-sub-104',
    metricCode: 'api_calls',
    units: '1',
    timestamp: '2026-12-15T00:00:00Z',
  });
  await twin.ingestUsageEvent(METER, {
    transactionId: 'tx-tie-a',
    externalSubscriptionId: 'ext-sub-104',
    metricCode: 'api_calls',
    units: '1',
    timestamp: '2026-12-15T00:00:00Z',
  });
  const sub104Events = await twin.listUsageEvents(READER, 'ext-sub-104');
  assert.deepEqual(sub104Events.map((e) => e.transactionId), ['tx-other-sub', 'tx-tie-a', 'tx-tie-b']);

  // Invoice generation: ext-sub-101 December has 150 + 350 + 250 = 750 units @ 2 minor = 1500 metered + 2900 base = 4400
  const invInput = {
    externalSubscriptionId: 'ext-sub-101',
    periodStart: '2026-12-01T00:00:00Z',
    periodEnd: '2027-01-01T00:00:00Z',
    idempotencyKey: 'inv-k-dec-101',
  };
  const draft = await twin.generateInvoice(FULL, invInput);
  const draftReplay = await twin.generateInvoice(FULL, invInput);
  assert.deepEqual(draftReplay, draft);
  assert.deepEqual(draft, {
    id: 'inv-101',
    number: 'INV-2026-0101',
    externalSubscriptionId: 'ext-sub-101',
    externalCustomerId: 'cust-syn-01',
    planCode: 'starter_monthly',
    periodStart: '2026-12-01T00:00:00Z',
    periodEnd: '2027-01-01T00:00:00Z',
    status: 'draft',
    currency: 'USD',
    baseAmountMinor: '2900',
    meteredUnits: '750',
    meteredAmountMinor: '1500',
    totalAmountMinor: '4400',
    wire: 'int-string+iso4217',
    ledgerSync: 'post-journal',
    lineItems: [
      {
        kind: 'base_fee',
        description: 'Starter Monthly recurring base fee',
        quantity: '1',
        unitPriceMinor: '2900',
        amountMinor: '2900',
        currency: 'USD',
      },
      {
        kind: 'metered_usage',
        description: 'api_calls metered usage',
        quantity: '750',
        unitPriceMinor: '2',
        amountMinor: '1500',
        currency: 'USD',
      },
    ],
    journal: null,
    finalizedAt: null,
    idempotencyKey: 'inv-k-dec-101',
  });
  // Seed invoice idempotency replay and conflict
  const seedInvReplay = await twin.generateInvoice(FULL, {
    externalSubscriptionId: 'ext-sub-101',
    periodStart: '2026-11-01T00:00:00Z',
    periodEnd: '2026-12-01T00:00:00Z',
    idempotencyKey: 'seed-inv-100',
  });
  assert.equal(seedInvReplay.id, 'inv-100');
  await assert.rejects(
    () => twin.generateInvoice(FULL, {
      externalSubscriptionId: 'ext-sub-102',
      periodStart: '2026-11-01T00:00:00Z',
      periodEnd: '2026-12-01T00:00:00Z',
      idempotencyKey: 'seed-inv-100',
    }),
    hasErr('IDEMPOTENCY_CONFLICT', 'seed-inv-100'),
  );
  // Equal periodStart and periodEnd rejected
  await assert.rejects(
    () => twin.generateInvoice(FULL, {
      ...invInput,
      periodStart: '2026-12-01T00:00:00Z',
      periodEnd: '2026-12-01T00:00:00Z',
      idempotencyKey: 'inv-k-eq-period',
    }),
    hasErr('BAD_INPUT', 'strictly after periodStart'),
  );
  await assert.rejects(
    () => twin.generateInvoice(FULL, { ...invInput, externalSubscriptionId: 'bad id', idempotencyKey: 'inv-k-bad-sub' }),
    hasErr('BAD_INPUT', 'externalSubscriptionId must be 1..128 chars'),
  );
  await assert.rejects(
    () => twin.generateInvoice(FULL, { ...invInput, periodStart: 'bad', idempotencyKey: 'inv-k-bad-start' }),
    hasErr('BAD_INPUT', 'periodStart must match'),
  );
  await assert.rejects(
    () => twin.generateInvoice(FULL, { ...invInput, idempotencyKey: 'bad id' }),
    hasErr('BAD_INPUT', 'idempotencyKey must be 1..128 chars'),
  );
  await assert.rejects(
    () => twin.generateInvoice(FULL, { ...invInput, periodEnd: '2027-01-02T00:00:00Z' }),
    hasErr('IDEMPOTENCY_CONFLICT', 'inv-k-dec-101'),
  );
  await assert.rejects(
    () => twin.generateInvoice(FULL, { ...invInput, externalSubscriptionId: 'no-sub', idempotencyKey: 'inv-k-miss' }),
    hasErr('NOT_FOUND', 'no-sub'),
  );
  await assert.rejects(
    () => twin.generateInvoice(FULL, {
      ...invInput,
      periodStart: '2027-01-01T00:00:00Z',
      periodEnd: '2026-12-01T00:00:00Z',
      idempotencyKey: 'inv-k-bad-period',
    }),
    hasErr('BAD_INPUT', 'strictly after periodStart'),
  );

  // Invoice sort tie-breaker by id when two invoices share same periodStart
  const invTieA = await twin.generateInvoice(FULL, {
    externalSubscriptionId: 'ext-sub-102',
    periodStart: '2026-12-01T00:00:00Z',
    periodEnd: '2027-01-01T00:00:00Z',
    idempotencyKey: 'inv-k-dec-102',
  });
  const listAllInv = await twin.listInvoices(READER);
  assert.deepEqual(listAllInv.map((i) => i.id), ['inv-100', 'inv-101', invTieA.id]);
  const listEurInv = await twin.listInvoices(READER, 'ext-sub-102');
  assert.deepEqual(listEurInv.map((i) => i.id), ['inv-102']);

  // Finalize invoice + idempotent finalize + emit outbox event once
  clock = 'bad-clock';
  await assert.rejects(
    () => twin.finalizeInvoice(WRITER, draft.id, 'fin-k-bad-clock'),
    hasErr('BAD_INPUT', 'clock must match'),
  );
  await assert.rejects(
    () => twin.finalizeInvoice(WRITER, 'bad id', 'fin-k-bad-id'),
    hasErr('BAD_INPUT', 'invoiceId must be 1..128 chars'),
  );
  await assert.rejects(
    () => twin.finalizeInvoice(WRITER, draft.id, 'bad id'),
    hasErr('BAD_INPUT', 'idempotencyKey must be 1..128 chars'),
  );
  clock = '2026-12-25T14:00:00Z';
  const finalized = await twin.finalizeInvoice(WRITER, draft.id, 'fin-k-101');
  assert.equal(finalized.status, 'finalized');
  assert.equal(finalized.finalizedAt, '2026-12-25T14:00:00Z');
  assert.equal(finalized.journal?.totalDebitMinor, '4400');
  assert.equal(finalized.journal?.totalCreditMinor, '4400');
  assert.equal(outbox.length, 1);
  assert.deepEqual(outbox[0], {
    topic: 'billing.invoice.finalized',
    idempotencyKey: 'fin-k-101',
    payload: {
      invoiceId: 'inv-101',
      number: 'INV-2026-0101',
      externalSubscriptionId: 'ext-sub-101',
      externalCustomerId: 'cust-syn-01',
      planCode: 'starter_monthly',
      currency: 'USD',
      baseAmountMinor: '2900',
      meteredUnits: '750',
      meteredAmountMinor: '1500',
      totalAmountMinor: '4400',
      wire: 'int-string+iso4217',
      ledgerSync: 'post-journal',
      finalizedAt: '2026-12-25T14:00:00Z',
      journal: finalized.journal,
    },
  });

  const reFinalized = await twin.finalizeInvoice(WRITER, draft.id, 'fin-k-101');
  assert.deepEqual(reFinalized, finalized);
  assert.equal(outbox.length, 1);
  await assert.rejects(
    () => twin.finalizeInvoice(WRITER, draft.id, 'fin-k-different'),
    hasErr('CONFLICT', 'already finalized'),
  );
  await assert.rejects(
    () => twin.finalizeInvoice(WRITER, 'inv-missing', 'fin-k-miss'),
    hasErr('NOT_FOUND', 'inv-missing'),
  );

  // generateInvoice returns updated finalized copy on replay
  const replayAfterFinalize = await twin.generateInvoice(FULL, invInput);
  assert.equal(replayAfterFinalize.status, 'finalized');
});

const FIXTURE_BASE = {
  schema: 'siso.twin-fixture/1',
  block: 'usage-billing',
  version: '0.1.0',
  syntheticOnly: true,
  upstream: 'getlago/lago',
  plans: [],
  customers: [],
  subscriptions: [],
  usageEvents: [],
  invoices: [],
};

const makeFixtureWriter = (t: test.TestContext): ((name: string, data: unknown) => string) => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-billing-fixture-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return (name: string, data: unknown): string => {
    const filePath = join(dir, name);
    writeFileSync(filePath, JSON.stringify(data), 'utf8');
    return filePath;
  };
};

void test('loadUsageBillingTwinFixture validates top-level, plan, customer, subscription, and usageEvent fields', (t) => {
  const write = makeFixtureWriter(t);
  const base = FIXTURE_BASE;

  assert.throws(() => loadUsageBillingTwinFixture(write('arr.json', [])), hasErr('BAD_INPUT', 'JSON object'));
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-schema.json', { ...base, schema: 'wrong/1' })),
    hasErr('BAD_INPUT', 'unexpected usage-billing twin fixture'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-block.json', { ...base, block: 'crm' })),
    hasErr('BAD_INPUT', 'unexpected usage-billing twin fixture'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('not-synth.json', { ...base, syntheticOnly: false })),
    hasErr('BAD_INPUT', 'syntheticOnly=true'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('missing-plans.json', { ...base, plans: 'nope' })),
    hasErr('BAD_INPUT', 'plans, customers, subscriptions, usageEvents, and invoices'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('missing-events.json', { ...base, usageEvents: 'nope' })),
    hasErr('BAD_INPUT', 'plans, customers, subscriptions, usageEvents, and invoices'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('missing-invoices.json', { ...base, invoices: 'nope' })),
    hasErr('BAD_INPUT', 'plans, customers, subscriptions, usageEvents, and invoices'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-ver.json', { ...base, version: '   ' })),
    hasErr('BAD_INPUT', 'fixture.version'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-upstream.json', { ...base, upstream: '' })),
    hasErr('BAD_INPUT', 'fixture.upstream'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-plan.json', { ...base, plans: ['bad'] })),
    hasErr('UPSTREAM', 'plans[0] must be an object'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-plan-int.json', { ...base, plans: [{ ...SAMPLE_PLAN, interval: 'weekly' }] })),
    hasErr('BAD_INPUT', 'plans[0].interval'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-plan-id.json', { ...base, plans: [{ ...SAMPLE_PLAN, id: 'bad id' }] })),
    hasErr('BAD_INPUT', 'plans[0].id'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-plan-name.json', { ...base, plans: [{ ...SAMPLE_PLAN, name: ' ' }] })),
    hasErr('BAD_INPUT', 'plans[0].name'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-plan-metric.json', {
      ...base, plans: [{ ...SAMPLE_PLAN, billableMetricCode: 'bad id' }],
    })),
    hasErr('BAD_INPUT', 'plans[0].billableMetricCode'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-plan-unit-cur.json', {
      ...base, plans: [{ ...SAMPLE_PLAN, unitPrice: { amountMinor: '3', currency: 'EUR' } }],
    })),
    hasErr('BAD_INPUT', 'plans[0].unitPrice currency mismatch'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-cust.json', { ...base, customers: [null] })),
    hasErr('UPSTREAM', 'customers[0] must be an object'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-cust-id.json', {
      ...base,
      customers: [{
        externalCustomerId: 'bad id', contactRef: 'r1', name: 'N', email: 'a@example.com', currency: 'USD',
      }],
    })),
    hasErr('BAD_INPUT', 'customers[0].externalCustomerId'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-cust-name.json', {
      ...base,
      customers: [{
        externalCustomerId: 'c1', contactRef: 'r1', name: ' ', email: 'a@example.com', currency: 'USD',
      }],
    })),
    hasErr('BAD_INPUT', 'customers[0].name'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-cust-email.json', {
      ...base,
      customers: [{
        externalCustomerId: 'c1', contactRef: 'r1', name: 'N', email: 'nope', currency: 'USD',
      }],
    })),
    hasErr('BAD_INPUT', 'customers[0].email'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-sub.json', { ...base, subscriptions: [1] })),
    hasErr('UPSTREAM', 'subscriptions[0] must be an object'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-sub-status.json', {
      ...base, subscriptions: [{ ...SAMPLE_SUB, status: 'trial' }],
    })),
    hasErr('BAD_INPUT', 'subscriptions[0].status'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-sub-ext.json', {
      ...base, subscriptions: [{ ...SAMPLE_SUB, externalSubscriptionId: 'bad id' }],
    })),
    hasErr('BAD_INPUT', 'subscriptions[0].externalSubscriptionId'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-sub-plan.json', {
      ...base, subscriptions: [{ ...SAMPLE_SUB, planCode: 'bad id' }],
    })),
    hasErr('BAD_INPUT', 'subscriptions[0].planCode'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-sub-key.json', {
      ...base, subscriptions: [{ ...SAMPLE_SUB, idempotencyKey: 'bad id' }],
    })),
    hasErr('BAD_INPUT', 'subscriptions[0].idempotencyKey'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-sub-cust.json', {
      ...base, subscriptions: [{ ...SAMPLE_SUB, externalCustomerId: 'bad id' }],
    })),
    hasErr('BAD_INPUT', 'subscriptions[0].externalCustomerId'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-sub-cur.json', {
      ...base, subscriptions: [{ ...SAMPLE_SUB, currency: 'ZZZ' }],
    })),
    hasErr('BAD_INPUT', 'subscriptions[0].currency'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-sub-canceled.json', {
      ...base, subscriptions: [{ ...SAMPLE_SUB, canceledAt: 'bad' }],
    })),
    hasErr('BAD_INPUT', 'subscriptions[0].canceledAt'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-sub-date.json', {
      ...base,
      subscriptions: [{ ...SAMPLE_SUB, startedAt: '2026-02-30T00:00:00Z' }],
    })),
    hasErr('BAD_INPUT', 'subscriptions[0].startedAt is not a valid calendar UTC timestamp'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-sub-fmt.json', {
      ...base,
      subscriptions: [{ ...SAMPLE_SUB, startedAt: '2026-12-01' }],
    })),
    hasErr('BAD_INPUT', 'YYYY-MM-DDTHH:MM:SS'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-sub-type.json', {
      ...base,
      subscriptions: [{ ...SAMPLE_SUB, startedAt: 123 }],
    })),
    hasErr('BAD_INPUT', 'UTC ISO-8601 string'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-ev.json', { ...base, usageEvents: [false] })),
    hasErr('UPSTREAM', 'usageEvents[0] must be an object'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-ev-tx.json', {
      ...base, usageEvents: [{ ...SAMPLE_EVENT, transactionId: 'bad id' }],
    })),
    hasErr('BAD_INPUT', 'usageEvents[0].transactionId'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-ev-metric.json', {
      ...base, usageEvents: [{ ...SAMPLE_EVENT, metricCode: 'bad id' }],
    })),
    hasErr('BAD_INPUT', 'usageEvents[0].metricCode'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-ev-sub.json', {
      ...base, usageEvents: [{ ...SAMPLE_EVENT, externalSubscriptionId: 'bad id' }],
    })),
    hasErr('BAD_INPUT', 'usageEvents[0].externalSubscriptionId'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-ev-ts.json', {
      ...base, usageEvents: [{ ...SAMPLE_EVENT, timestamp: 'bad' }],
    })),
    hasErr('BAD_INPUT', 'usageEvents[0].timestamp'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-ev-units.json', {
      ...base,
      usageEvents: [{ ...SAMPLE_EVENT, units: '0' }],
    })),
    hasErr('BAD_INPUT', 'strictly greater than zero'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv.json', { ...base, invoices: [[]] })),
    hasErr('UPSTREAM', 'invoices[0] must be an object'),
  );
});

void test('loadUsageBillingTwinFixture validates invoice, lineItem, journal, and zero-amount edge fields', (t) => {
  const write = makeFixtureWriter(t);
  const base = FIXTURE_BASE;
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-status.json', {
      ...base,
      invoices: [{ ...SAMPLE_INVOICE_FINAL, status: 'void' }],
    })),
    hasErr('BAD_INPUT', 'draft" or "finalized'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-wire.json', {
      ...base,
      invoices: [{ ...SAMPLE_INVOICE_FINAL, wire: 'cents' }],
    })),
    hasErr('BAD_INPUT', 'int-string+iso4217 and post-journal'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-lines.json', {
      ...base,
      invoices: [{ ...SAMPLE_INVOICE_FINAL, lineItems: 'bad' }],
    })),
    hasErr('BAD_INPUT', 'lineItems must be an array'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-line-obj.json', {
      ...base,
      invoices: [{ ...SAMPLE_INVOICE_FINAL, lineItems: ['x'] }],
    })),
    hasErr('UPSTREAM', 'lineItems[0] must be an object'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-line-kind.json', {
      ...base,
      invoices: [{
        ...SAMPLE_INVOICE_FINAL,
        lineItems: [{ ...SAMPLE_INVOICE_FINAL.lineItems[0], kind: 'discount' }],
      }],
    })),
    hasErr('BAD_INPUT', 'base_fee" or "metered_usage'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-line-desc.json', {
      ...base,
      invoices: [{
        ...SAMPLE_INVOICE_FINAL,
        lineItems: [{ ...SAMPLE_INVOICE_FINAL.lineItems[0], description: ' ' }],
      }],
    })),
    hasErr('BAD_INPUT', 'invoices[0].lineItems[0].description'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-id.json', {
      ...base, invoices: [{ ...SAMPLE_INVOICE_FINAL, id: 'bad id' }],
    })),
    hasErr('BAD_INPUT', 'invoices[0].id'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-sub.json', {
      ...base, invoices: [{ ...SAMPLE_INVOICE_FINAL, externalSubscriptionId: 'bad id' }],
    })),
    hasErr('BAD_INPUT', 'invoices[0].externalSubscriptionId'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-plan.json', {
      ...base, invoices: [{ ...SAMPLE_INVOICE_FINAL, planCode: 'bad id' }],
    })),
    hasErr('BAD_INPUT', 'invoices[0].planCode'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-cur.json', {
      ...base, invoices: [{ ...SAMPLE_INVOICE_FINAL, currency: 'ZZZ' }],
    })),
    hasErr('BAD_INPUT', 'invoices[0].currency'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-jrn-id.json', {
      ...base,
      invoices: [{ ...SAMPLE_INVOICE_FINAL, journal: { ...SAMPLE_INVOICE_FINAL.journal, entryId: 'bad id' } }],
    })),
    hasErr('BAD_INPUT', 'invoices[0].journal.entryId'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-jrn-acct.json', {
      ...base,
      invoices: [{
        ...SAMPLE_INVOICE_FINAL,
        journal: {
          ...SAMPLE_INVOICE_FINAL.journal,
          lines: [{ account: ' ', debitMinor: '10', creditMinor: '0' }],
        },
      }],
    })),
    hasErr('BAD_INPUT', 'invoices[0].journal.lines[0].account'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-sum.json', {
      ...base,
      invoices: [{ ...SAMPLE_INVOICE_FINAL, totalAmountMinor: '9999' }],
    })),
    hasErr('BAD_INPUT', 'equal base plus metered amount'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-jrn-null.json', {
      ...base,
      invoices: [{ ...SAMPLE_INVOICE_FINAL, journal: null }],
    })),
    hasErr('BAD_INPUT', 'requires journal and finalizedAt'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-jrn-type.json', {
      ...base,
      invoices: [{ ...SAMPLE_INVOICE_FINAL, journal: 'bad' }],
    })),
    hasErr('UPSTREAM', 'journal must be an object'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-jrn-lines.json', {
      ...base,
      invoices: [{ ...SAMPLE_INVOICE_FINAL, journal: { ...SAMPLE_INVOICE_FINAL.journal, lines: 'bad' } }],
    })),
    hasErr('UNBALANCED_JOURNAL', 'lines must be an array'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-jrn-line-obj.json', {
      ...base,
      invoices: [{ ...SAMPLE_INVOICE_FINAL, journal: { ...SAMPLE_INVOICE_FINAL.journal, lines: [null] } }],
    })),
    hasErr('UNBALANCED_JOURNAL', 'lines[0] must be an object'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-jrn-wire.json', {
      ...base,
      invoices: [{ ...SAMPLE_INVOICE_FINAL, journal: { ...SAMPLE_INVOICE_FINAL.journal, wire: 'bad' } }],
    })),
    hasErr('UNBALANCED_JOURNAL', 'wire must be'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-jrn-sync.json', {
      ...base,
      invoices: [{ ...SAMPLE_INVOICE_FINAL, journal: { ...SAMPLE_INVOICE_FINAL.journal, ledgerSync: 'bad' } }],
    })),
    hasErr('UNBALANCED_JOURNAL', 'ledgerSync must be'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-jrn-ref.json', {
      ...base,
      invoices: [{ ...SAMPLE_INVOICE_FINAL, journal: { ...SAMPLE_INVOICE_FINAL.journal, referenceType: 'bad' } }],
    })),
    hasErr('UNBALANCED_JOURNAL', 'referenceType must be'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-line-cur.json', {
      ...base,
      invoices: [{
        ...SAMPLE_INVOICE_FINAL,
        lineItems: [{ ...SAMPLE_INVOICE_FINAL.lineItems[0], currency: 'EUR' }],
      }],
    })),
    hasErr('BAD_INPUT', 'invoices[0].lineItems[0] currency mismatch'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-line-badcur.json', {
      ...base,
      invoices: [{
        ...SAMPLE_INVOICE_FINAL,
        lineItems: [{ ...SAMPLE_INVOICE_FINAL.lineItems[0], currency: 'ZZZ' }],
      }],
    })),
    hasErr('BAD_INPUT', 'invoices[0].lineItems[0].currency'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-jrn-cur.json', {
      ...base,
      invoices: [{
        ...SAMPLE_INVOICE_FINAL,
        journal: { ...SAMPLE_INVOICE_FINAL.journal, currency: 'EUR' },
      }],
    })),
    hasErr('BAD_INPUT', 'invoices[0].journal currency mismatch'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-jrn-unbal.json', {
      ...base,
      invoices: [{
        ...SAMPLE_INVOICE_FINAL,
        journal: { ...SAMPLE_INVOICE_FINAL.journal, totalCreditMinor: '5074' },
      }],
    })),
    hasErr('UNBALANCED_JOURNAL', 'unbalanced'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-num.json', {
      ...base, invoices: [{ ...SAMPLE_INVOICE_FINAL, number: 'bad id' }],
    })),
    hasErr('BAD_INPUT', 'invoices[0].number'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-key.json', {
      ...base, invoices: [{ ...SAMPLE_INVOICE_FINAL, idempotencyKey: 'bad id' }],
    })),
    hasErr('BAD_INPUT', 'invoices[0].idempotencyKey'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-inv-finat.json', {
      ...base, invoices: [{ ...SAMPLE_INVOICE_FINAL, finalizedAt: 'bad' }],
    })),
    hasErr('BAD_INPUT', 'invoices[0].finalizedAt'),
  );
  assert.throws(
    () => loadUsageBillingTwinFixture(write('bad-id.json', {
      ...base,
      plans: [{ ...SAMPLE_PLAN, code: 'bad id with spaces' }],
    })),
    hasErr('BAD_INPUT', '1..128 chars'),
  );

  // Fixture with zero-amount draft invoice, zero-unit plan, canceled subscription exercises all non-positive branches
  const loaded = loadUsageBillingTwinFixture(write('ok-mixed.json', {
    ...base,
    plans: [{ ...SAMPLE_PLAN, baseFee: { amountMinor: '0', currency: 'USD' }, unitPrice: { amountMinor: '0', currency: 'USD' } }],
    subscriptions: [{ ...SAMPLE_SUB, status: 'canceled', canceledAt: '2026-12-20T08:00:00.123Z' }],
    invoices: [{
      ...SAMPLE_INVOICE_FINAL,
      status: 'draft',
      baseAmountMinor: '0',
      meteredUnits: '0',
      meteredAmountMinor: '0',
      totalAmountMinor: '0',
      lineItems: [{
        kind: 'metered_usage',
        description: 'zero usage',
        quantity: '0',
        unitPriceMinor: '0',
        amountMinor: '0',
        currency: 'USD',
      }],
      journal: {
        entryId: 'jrn-zero',
        currency: 'USD',
        wire: 'int-string+iso4217',
        ledgerSync: 'post-journal',
        referenceType: 'usage_billing.invoice',
        referenceId: 'inv-200',
        totalDebitMinor: '0',
        totalCreditMinor: '0',
        lines: [],
      },
      finalizedAt: null,
    }],
  }));
  assert.equal(loaded.plans[0]?.unitPrice.amountMinor, '0');
  assert.equal(loaded.subscriptions[0]?.canceledAt, '2026-12-20T08:00:00.123Z');
  assert.equal(loaded.invoices[0]?.finalizedAt, null);
  assert.equal(loaded.invoices[0]?.journal?.totalDebitMinor, '0');
  assert.equal(loaded.invoices[0]?.lineItems[0]?.quantity, '0');
  assert.equal(loaded.invoices[0]?.wire, 'int-string+iso4217');
  assert.equal(loaded.invoices[0]?.ledgerSync, 'post-journal');
});

void test('live mode validates baseUrl, enforces https (or loopback), checks timeout, and never mutates fetch', async () => {
  assert.throws(() => createUsageBillingAdapter({ mode: 'live' }), hasErr('MISCONFIGURED', 'liveBaseUrl'));
  assert.throws(() => createUsageBillingAdapter({ mode: 'live', liveBaseUrl: 'not-a-url' }), hasErr('MISCONFIGURED', 'valid URL'));
  assert.throws(
    () => createUsageBillingAdapter({ mode: 'live', liveBaseUrl: 'https://user:pass@billing.example.com' }),
    hasErr('MISCONFIGURED', 'embedded credentials'),
  );
  assert.throws(
    () => createUsageBillingAdapter({ mode: 'live', liveBaseUrl: 'https://billing.example.com?a=1' }),
    hasErr('MISCONFIGURED', 'query or hash'),
  );
  assert.throws(
    () => createUsageBillingAdapter({ mode: 'live', liveBaseUrl: 'https://billing.example.com#top' }),
    hasErr('MISCONFIGURED', 'query or hash'),
  );
  assert.throws(
    () => createUsageBillingAdapter({ mode: 'live', liveBaseUrl: 'http://billing.example.com' }),
    hasErr('MISCONFIGURED', 'must use https:'),
  );
  assert.throws(
    () => createUsageBillingAdapter({ mode: 'live', liveBaseUrl: 'ftp://billing.example.com' }),
    hasErr('MISCONFIGURED', 'must use https:'),
  );
  assert.throws(
    () => createUsageBillingAdapter({ mode: 'live', liveBaseUrl: 'https://billing.example.com', requestTimeoutMs: 0 }),
    hasErr('MISCONFIGURED', 'positive integer'),
  );
  assert.throws(
    () => createUsageBillingAdapter({ mode: 'live', liveBaseUrl: 'https://billing.example.com', requestTimeoutMs: -5 }),
    hasErr('MISCONFIGURED', 'positive integer'),
  );

  // Loopback http origins are permitted
  const loopbackHosts = ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000'];
  for (const liveBaseUrl of loopbackHosts) {
    const adapter = createUsageBillingAdapter({
      mode: 'live',
      liveBaseUrl,
      fetchImpl: async () => jsonRes({ plans: [SAMPLE_PLAN] }),
    });
    const plans = await adapter.listPlans(READER);
    assert.equal(plans.length, 1);
  }
});

void test('live mode exercises all Lago REST endpoints with injected fetchImpl, auth header, and outbox emit', async (t) => {
  const envKey = 'SISO_TEST_LAGO_TOKEN_TMP';
  process.env[envKey] = 'demo-lago-bearer-val';
  t.after(() => {
    delete process.env[envKey];
  });

  const seen: {
    readonly url: string;
    readonly method: string;
    readonly auth: string | null;
    readonly key: string | null;
    readonly body: string | null;
  }[] = [];
  const outbox: UsageBillingOutboxEvent[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    assert.ok(init?.signal instanceof AbortSignal);
    seen.push({
      url,
      method: init?.method ?? 'GET',
      auth: headers.get('authorization'),
      key: headers.get('idempotency-key'),
      body: typeof init?.body === 'string' ? init.body : null,
    });
    if (url.endsWith('/api/v1/plans') && init?.method === 'GET') return jsonRes({ plans: [SAMPLE_PLAN] });
    if (url.endsWith('/api/v1/plans') && init?.method === 'POST') return jsonRes(SAMPLE_PLAN);
    if (url.endsWith('/api/v1/customers') && init?.method === 'POST') {
      return jsonRes({
        externalCustomerId: 'cust-1',
        contactRef: 'contact-1',
        name: 'Demo',
        email: 'demo@example.com',
        currency: 'USD',
      });
    }
    if (url.includes('/api/v1/subscriptions') && init?.method === 'GET') return jsonRes({ subscriptions: [SAMPLE_SUB] });
    if (url.endsWith('/api/v1/subscriptions') && init?.method === 'POST') return jsonRes(SAMPLE_SUB);
    if (url.endsWith('/status') && init?.method === 'POST') return jsonRes({ ...SAMPLE_SUB, status: 'paused' });
    if (url.includes('/api/v1/events') && init?.method === 'GET') return jsonRes({ events: [SAMPLE_EVENT] });
    if (url.endsWith('/api/v1/events') && init?.method === 'POST') return jsonRes({ event: SAMPLE_EVENT, deduplicated: false });
    if (url.includes('/api/v1/invoices') && init?.method === 'GET') return jsonRes({ invoices: [SAMPLE_INVOICE_FINAL] });
    if (url.endsWith('/api/v1/invoices') && init?.method === 'POST') {
      return jsonRes({ ...SAMPLE_INVOICE_FINAL, status: 'draft', journal: null, finalizedAt: null });
    }
    if (url.endsWith('/finalize') && init?.method === 'POST') return jsonRes(SAMPLE_INVOICE_FINAL);
    return jsonRes({ error: 'unexpected route' }, 404);
  };

  const adapter = createUsageBillingAdapter({
    mode: 'live',
    liveBaseUrl: 'https://lago.example.com/proxy/',
    apiTokenEnv: envKey,
    fetchImpl,
    onOutboxEvent: (ev) => { outbox.push(ev); },
  });

  assert.equal((await adapter.listPlans(READER))[0]?.code, 'pro_monthly');
  assert.equal(
    (await adapter.createPlan(WRITER, {
      ...SAMPLE_PLAN, unitPrice: { amountMinor: '0', currency: 'USD' },
    })).code,
    'pro_monthly',
  );
  assert.equal(
    (await adapter.registerCustomerFromEvent(WRITER, {
      topic: 'crm.contact.created',
      idempotencyKey: 'k-crm',
      payload: {
        externalCustomerId: 'cust-1',
        contactRef: 'contact-1',
        name: 'Demo',
        email: 'demo@example.com',
        currency: 'USD',
      },
    })).externalCustomerId,
    'cust-1',
  );
  assert.equal((await adapter.listSubscriptions(READER)).length, 1);
  assert.equal((await adapter.listSubscriptions(READER, 'cust-syn-01')).length, 1);
  assert.equal(
    (await adapter.createSubscription(WRITER, {
      externalSubscriptionId: 'ext-sub-200',
      externalCustomerId: 'cust-syn-01',
      planCode: 'pro_monthly',
      startedAt: '2026-12-01T00:00:00Z',
      idempotencyKey: 'k-sub-200',
    })).id,
    'sub-200',
  );
  assert.equal(
    (await adapter.createSubscription(WRITER, {
      externalSubscriptionId: 'ext-sub-200',
      externalCustomerId: 'cust-syn-01',
      planCode: 'pro_monthly',
      idempotencyKey: 'k-sub-200-no-start',
    })).id,
    'sub-200',
  );
  assert.equal((await adapter.transitionSubscription(WRITER, 'ext-sub-200', 'paused')).status, 'paused');
  assert.equal((await adapter.listUsageEvents(READER)).length, 1);
  assert.equal((await adapter.listUsageEvents(READER, 'ext-sub-200')).length, 1);
  assert.equal((await adapter.ingestUsageEvent(METER, SAMPLE_EVENT)).deduplicated, false);
  assert.equal((await adapter.listInvoices(READER)).length, 1);
  assert.equal((await adapter.listInvoices(READER, 'ext-sub-200')).length, 1);
  assert.equal(
    (await adapter.generateInvoice(WRITER, {
      externalSubscriptionId: 'ext-sub-200',
      periodStart: '2026-12-01T00:00:00Z',
      periodEnd: '2027-01-01T00:00:00Z',
      idempotencyKey: 'k-inv-200',
    })).status,
    'draft',
  );
  const fin = await adapter.finalizeInvoice(WRITER, 'inv-200', 'k-fin-200');
  assert.equal(fin.status, 'finalized');
  assert.equal(outbox.length, 1);
  assert.deepEqual(outbox[0], {
    topic: 'billing.invoice.finalized',
    idempotencyKey: 'k-fin-200',
    payload: {
      invoiceId: 'inv-200',
      number: 'INV-2026-0200',
      externalSubscriptionId: 'ext-sub-200',
      externalCustomerId: 'cust-syn-01',
      planCode: 'pro_monthly',
      currency: 'USD',
      baseAmountMinor: '5000',
      meteredUnits: '25',
      meteredAmountMinor: '75',
      totalAmountMinor: '5075',
      wire: 'int-string+iso4217',
      ledgerSync: 'post-journal',
      finalizedAt: '2026-12-25T09:00:00Z',
      journal: SAMPLE_INVOICE_FINAL.journal,
    },
  });

  assert.equal(seen[0]?.url, 'https://lago.example.com/proxy/api/v1/plans');
  assert.equal(seen[0]?.method, 'GET');
  assert.equal(seen[0]?.auth, 'Bearer demo-lago-bearer-val');
  assert.equal(seen[0]?.body, null);
  assert.ok(seen.some((s) => (
    s.url.endsWith('/api/v1/plans')
    && s.method === 'POST'
    && s.body?.includes('"baseFee":{"amountMinor":"5000","currency":"USD"}')
    && s.body?.includes('"unitPrice":{"amountMinor":"0"')
  )));
  assert.ok(seen.some((s) => s.url.endsWith('/api/v1/customers') && s.method === 'POST' && s.key === 'k-crm'));
  assert.ok(seen.some((s) => s.url === 'https://lago.example.com/proxy/api/v1/subscriptions?external_customer_id=cust-syn-01'));
  assert.ok(seen.some((s) => s.url.endsWith('/api/v1/subscriptions') && s.key === 'k-sub-200' && s.body?.includes('"startedAt"')));
  assert.ok(seen.some((s) => s.url.endsWith('/api/v1/subscriptions') && s.key === 'k-sub-200-no-start' && !s.body?.includes('"startedAt"')));
  assert.ok(seen.some((s) => s.url === 'https://lago.example.com/proxy/api/v1/events?external_subscription_id=ext-sub-200'));
  assert.ok(seen.some((s) => s.url.endsWith('/api/v1/events') && s.method === 'POST' && s.key === 'tx-200' && s.body?.includes('"units":"25"')));
  assert.ok(seen.some((s) => s.url === 'https://lago.example.com/proxy/api/v1/invoices?external_subscription_id=ext-sub-200'));
  assert.ok(seen.some((s) => (
    s.url.endsWith('/api/v1/invoices')
    && s.method === 'POST'
    && s.body?.includes('"periodStart":"2026-12-01T00:00:00Z"')
    && s.body?.includes('"periodEnd":"2027-01-01T00:00:00Z"')
  )));
  assert.ok(seen.some((s) => s.url === 'https://lago.example.com/proxy/api/v1/invoices/inv-200/finalize' && s.key === 'k-fin-200'));

  // Live validation labels for caller errors
  await assert.rejects(() => adapter.createPlan(WRITER, { ...SAMPLE_PLAN, code: 'bad id' }), hasErr('BAD_INPUT', 'code must be'));
  await assert.rejects(() => adapter.createPlan(WRITER, { ...SAMPLE_PLAN, name: '' }), hasErr('BAD_INPUT', 'name must be'));
  await assert.rejects(
    () => adapter.createPlan(WRITER, { ...SAMPLE_PLAN, billableMetricCode: 'bad id' }),
    hasErr('BAD_INPUT', 'billableMetricCode must be'),
  );
  await assert.rejects(
    () => adapter.createSubscription(WRITER, {
      externalSubscriptionId: 'bad id', externalCustomerId: 'c1', planCode: 'p1', idempotencyKey: 'k1',
    }),
    hasErr('BAD_INPUT', 'externalSubscriptionId must be'),
  );
  await assert.rejects(
    () => adapter.createSubscription(WRITER, {
      externalSubscriptionId: 's1', externalCustomerId: 'bad id', planCode: 'p1', idempotencyKey: 'k1',
    }),
    hasErr('BAD_INPUT', 'externalCustomerId must be'),
  );
  await assert.rejects(
    () => adapter.createSubscription(WRITER, {
      externalSubscriptionId: 's1', externalCustomerId: 'c1', planCode: 'bad id', idempotencyKey: 'k1',
    }),
    hasErr('BAD_INPUT', 'planCode must be'),
  );
  await assert.rejects(
    () => adapter.ingestUsageEvent(METER, { ...SAMPLE_EVENT, transactionId: 'bad id' }),
    hasErr('BAD_INPUT', 'usageEvent.transactionId'),
  );
  await assert.rejects(
    () => adapter.generateInvoice(WRITER, {
      externalSubscriptionId: 's1',
      periodStart: '2026-12-01T00:00:00Z',
      periodEnd: '2027-01-01T00:00:00Z',
      idempotencyKey: 'bad id',
    }),
    hasErr('BAD_INPUT', 'idempotencyKey must be'),
  );
  await assert.rejects(
    () => adapter.createSubscription(WRITER, {
      externalSubscriptionId: 's1', externalCustomerId: 'c1', planCode: 'p1', idempotencyKey: 'bad id',
    }),
    hasErr('BAD_INPUT', 'idempotencyKey must be'),
  );
  await assert.rejects(
    () => adapter.generateInvoice(WRITER, {
      externalSubscriptionId: 'bad id',
      periodStart: '2026-12-01T00:00:00Z',
      periodEnd: '2027-01-01T00:00:00Z',
      idempotencyKey: 'k1',
    }),
    hasErr('BAD_INPUT', 'externalSubscriptionId must be'),
  );
  await assert.rejects(() => adapter.finalizeInvoice(WRITER, 'bad id', 'k1'), hasErr('BAD_INPUT', 'invoiceId must be'));
  await assert.rejects(() => adapter.finalizeInvoice(WRITER, 'inv-1', 'bad id'), hasErr('BAD_INPUT', 'idempotencyKey must be'));
});

void test('live mode maps HTTP errors, redacts secrets, and rejects malformed upstream payloads', async (t) => {
  const envKey = 'SISO_TEST_LAGO_REDACT_TMP';
  const sampleVal = ['placeholder', 'example', 'value'].join('-');
  const fakeStripeShape = ['sk', 'live', '00001111222233334444'].join('_');
  process.env[envKey] = sampleVal;
  t.after(() => {
    delete process.env[envKey];
  });

  const makeLive = (responder: () => Promise<Response>): UsageBillingPort =>
    createUsageBillingAdapter({
      mode: 'live',
      liveBaseUrl: 'https://lago.example.com',
      apiTokenEnv: envKey,
      fetchImpl: async () => responder(),
    });

  await assert.rejects(
    () => makeLive(async () => jsonRes({ error: `bad ${sampleVal} and ${fakeStripeShape}` }, 401)).listPlans(READER),
    (err: unknown) => {
      assert.ok(err instanceof UsageBillingError);
      assert.equal(err.code, 'DENIED');
      assert.ok(!err.message.includes(sampleVal));
      assert.ok(!err.message.includes(fakeStripeShape));
      assert.ok(err.message.includes('HTTP 401: bad '));
      assert.ok(err.message.includes('sk_l…('));
      return true;
    },
  );
  // Empty token must not corrupt error message text, and long error details are truncated to 200 chars
  const longDetail = 'x'.repeat(300);
  const noTokenLive = createUsageBillingAdapter({
    mode: 'live',
    liveBaseUrl: 'https://lago.example.com',
    fetchImpl: async () => jsonRes({ error: longDetail }, 500),
  });
  await assert.rejects(
    () => noTokenLive.listPlans(READER),
    (err: unknown) => {
      assert.ok(err instanceof UsageBillingError);
      assert.equal(err.code, 'UPSTREAM');
      assert.equal(err.message, `UPSTREAM: failed listing plans (HTTP 500: ${'x'.repeat(200)})`);
      return true;
    },
  );
  // Per-endpoint upstream error labels and response decode labels
  await assert.rejects(
    () => makeLive(async () => jsonRes({}, 500)).registerCustomerFromEvent(WRITER, {
      topic: 'crm.contact.created',
      idempotencyKey: 'k-crm',
      payload: { externalCustomerId: 'c1', contactRef: 'r1', name: 'N', email: 'a@example.com', currency: 'USD' },
    }),
    hasErr('UPSTREAM', 'failed registering customer'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes('bad')).registerCustomerFromEvent(WRITER, {
      topic: 'crm.contact.created',
      idempotencyKey: 'k-crm',
      payload: { externalCustomerId: 'c1', contactRef: 'r1', name: 'N', email: 'a@example.com', currency: 'USD' },
    }),
    hasErr('UPSTREAM', 'customer must be an object'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes({ subscriptions: ['bad'] })).listSubscriptions(READER),
    hasErr('UPSTREAM', 'subscriptions[0] must be an object'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes({}, 500)).createSubscription(WRITER, {
      externalSubscriptionId: 's1', externalCustomerId: 'c1', planCode: 'p1', idempotencyKey: 'k1',
    }),
    hasErr('UPSTREAM', 'failed creating subscription'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes('bad')).createSubscription(WRITER, {
      externalSubscriptionId: 's1', externalCustomerId: 'c1', planCode: 'p1', idempotencyKey: 'k1',
    }),
    hasErr('UPSTREAM', 'subscription must be an object'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes({}, 500)).transitionSubscription(WRITER, 's1', 'paused'),
    hasErr('UPSTREAM', 'failed transitioning subscription'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes('bad')).transitionSubscription(WRITER, 's1', 'paused'),
    hasErr('UPSTREAM', 'subscription must be an object'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes({}, 500)).listUsageEvents(READER),
    hasErr('UPSTREAM', 'failed listing usage events'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes({}, 500)).ingestUsageEvent(METER, SAMPLE_EVENT),
    hasErr('UPSTREAM', 'failed ingesting usage event'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes({}, 500)).listInvoices(READER),
    hasErr('UPSTREAM', 'failed listing invoices'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes({}, 500)).generateInvoice(WRITER, {
      externalSubscriptionId: 's1',
      periodStart: '2026-12-01T00:00:00Z',
      periodEnd: '2027-01-01T00:00:00Z',
      idempotencyKey: 'k1',
    }),
    hasErr('UPSTREAM', 'failed generating invoice'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes({}, 500)).finalizeInvoice(WRITER, 'inv-1', 'k1'),
    hasErr('UPSTREAM', 'failed finalizing invoice'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes('bad')).finalizeInvoice(WRITER, 'inv-1', 'k1'),
    hasErr('UPSTREAM', 'invoice must be an object'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes({ plans: ['bad'] })).listPlans(READER),
    hasErr('UPSTREAM', 'plans[0] must be an object'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes({}, 500)).createPlan(WRITER, SAMPLE_PLAN),
    hasErr('UPSTREAM', 'failed creating plan'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes('bad')).createPlan(WRITER, SAMPLE_PLAN),
    hasErr('UPSTREAM', 'plan must be an object'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes({}, 500)).listSubscriptions(READER),
    hasErr('UPSTREAM', 'failed listing subscriptions'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes({ invoices: ['bad'] })).listInvoices(READER),
    hasErr('UPSTREAM', 'invoices[0] must be an object'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes('bad')).generateInvoice(WRITER, {
      externalSubscriptionId: 's1',
      periodStart: '2026-12-01T00:00:00Z',
      periodEnd: '2027-01-01T00:00:00Z',
      idempotencyKey: 'k1',
    }),
    hasErr('UPSTREAM', 'invoice must be an object'),
  );
  await assert.rejects(() => makeLive(async () => jsonRes({}, 403)).listPlans(READER), hasErr('DENIED', 'HTTP 403'));
  await assert.rejects(() => makeLive(async () => jsonRes({}, 404)).listPlans(READER), hasErr('NOT_FOUND', 'HTTP 404'));
  await assert.rejects(() => makeLive(async () => jsonRes({}, 409)).listPlans(READER), hasErr('CONFLICT', 'HTTP 409'));
  await assert.rejects(() => makeLive(async () => jsonRes({}, 400)).listPlans(READER), hasErr('BAD_INPUT', 'HTTP 400'));
  await assert.rejects(() => makeLive(async () => jsonRes({}, 422)).listPlans(READER), hasErr('BAD_INPUT', 'HTTP 422'));
  await assert.rejects(
    () => makeLive(async () => new Response('not-json', { status: 502 })).listPlans(READER),
    hasErr('UPSTREAM', 'HTTP 502'),
  );

  // Malformed response shapes
  await assert.rejects(() => makeLive(async () => jsonRes({})).listPlans(READER), hasErr('UPSTREAM', 'plans response missing array'));
  await assert.rejects(
    () => makeLive(async () => jsonRes({})).listSubscriptions(READER),
    hasErr('UPSTREAM', 'subscriptions response missing array'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes({})).listUsageEvents(READER),
    hasErr('UPSTREAM', 'events response missing array'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes({})).listInvoices(READER),
    hasErr('UPSTREAM', 'invoices response missing array'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes({ event: SAMPLE_EVENT })).ingestUsageEvent(METER, SAMPLE_EVENT),
    hasErr('UPSTREAM', 'deduplicated boolean'),
  );
  await assert.rejects(
    () => makeLive(async () => jsonRes({ ...SAMPLE_INVOICE_FINAL, status: 'draft', journal: null, finalizedAt: null }))
      .finalizeInvoice(WRITER, 'inv-200', 'k-fin'),
    hasErr('UNBALANCED_JOURNAL', 'missing finalized status or journal'),
  );
  const badLiveStatus = JSON.parse('"bad"');
  await assert.rejects(
    () => makeLive(async () => jsonRes(SAMPLE_SUB)).transitionSubscription(WRITER, 'ext-sub-200', badLiveStatus),
    hasErr('BAD_INPUT', 'active", "paused", or "canceled"'),
  );
});
