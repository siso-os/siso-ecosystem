// Unit tests for the Twenty-shaped CRM adapter block (twin mode, fixture loader, formula-safe export, mocked live REST).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  CrmError,
  DEAL_MONEY_CONTRACT,
  DEAL_STAGES,
  DEAL_TRANSITIONS,
  TERMINAL_DEAL_STAGES,
  canTransitionDealStage,
  createCrmAdapter,
  createCrmTwin,
  escapeCsvCell,
  isTerminalDealStage,
  loadCrmFixture,
  parseMoneyAmount,
  type ActorContext,
  type AdapterMode,
  type CreateDealInput,
  type CrmCapability,
  type CrmCompany,
  type CrmConfig,
  type CrmDeal,
  type CrmErrorCode,
  type CrmFixture,
  type CrmOutboxEvent,
  type CrmOutboxTopic,
  type CrmPerson,
  type CrmPort,
  type DealStage,
  type ExportFormat,
  type MoneyAmount,
  type PipelineExport,
  type PipelineExportOptions,
  type UpsertCompanyInput,
  type UpsertContactInput,
} from './crm-adapter.ts';

const caps = (...items: CrmCapability[]): readonly string[] => items;
const READER: ActorContext = { seatId: 'seat-read', capabilities: caps('crm.read') };
const WRITER: ActorContext = { seatId: 'seat-write', capabilities: caps('crm.read', 'crm.write') };
const EXPORTER: ActorContext = { seatId: 'seat-export', capabilities: caps('crm.export') };
const FULL: ActorContext = { seatId: 'seat-full', capabilities: caps('crm.read', 'crm.write', 'crm.export') };

const isCrmErr = (code: CrmErrorCode, msgPart?: string, status?: number | null) => (err: unknown): boolean =>
  err instanceof CrmError
  && err.name === 'CrmError'
  && err.code === code
  && (msgPart === undefined || err.message.includes(msgPart))
  && (status === undefined || err.status === status);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeClock(start = 0): () => string {
  let step = start;
  return () => {
    step += 1;
    return `2026-12-10T10:00:${String(step).padStart(2, '0')}Z`;
  };
}

test('crm fixture loader loads synthetic twins/crm/fixture.json and rejects malformed fixtures', (t) => {
  const fixture: CrmFixture = loadCrmFixture();
  assert.equal(fixture.schema, 'siso.twin-fixture/1');
  assert.equal(fixture.block, 'crm');
  assert.equal(fixture.syntheticOnly, true);
  assert.equal(fixture.companies.length, 3);
  assert.equal(fixture.contacts.length, 4);
  assert.equal(fixture.deals.length, 4);
  for (const person of fixture.contacts) {
    assert.match(person.email, /@example\.com$/);
  }
  for (const deal of fixture.deals) {
    assert.equal(deal.ledgerSync, 'read-only');
    assert.match(deal.amount.amountMinor, /^(?:0|[1-9]\d*)$/);
  }

  const dir = mkdtempSync(join(tmpdir(), 'siso-crm-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const writeBad = (name: string, payload: unknown): string => {
    const filePath = join(dir, name);
    writeFileSync(filePath, JSON.stringify(payload), 'utf8');
    return filePath;
  };

  assert.throws(
    () => loadCrmFixture(writeBad('bad-schema.json', { ...fixture, schema: 'wrong/1' })),
    isCrmErr('BAD_INPUT'),
  );
  assert.throws(
    () => loadCrmFixture(writeBad('non-synthetic.json', { ...fixture, syntheticOnly: false })),
    isCrmErr('BAD_INPUT'),
  );
  assert.throws(
    () => loadCrmFixture(writeBad('bad-block.json', { ...fixture, block: 'billing' })),
    isCrmErr('BAD_INPUT'),
  );
  const badDeals = [{ ...fixture.deals[0], amount: { amountMinor: '10.50', currency: 'USD' } }];
  assert.throws(
    () => loadCrmFixture(writeBad('float-deal.json', { ...fixture, deals: badDeals })),
    isCrmErr('BAD_INPUT'),
  );
  const expectBadFix = (name: string, payload: unknown, msgPart: string) => {
    assert.throws(() => loadCrmFixture(writeBad(name, payload)), isCrmErr('BAD_INPUT', msgPart));
  };
  expectBadFix('bad-companies-arr.json', { ...fixture, companies: 'nope' }, 'companies, contacts, and deals arrays');
  expectBadFix('bad-contacts-arr.json', { ...fixture, contacts: 'nope' }, 'companies, contacts, and deals arrays');
  expectBadFix('bad-deals-arr.json', { ...fixture, deals: 'nope' }, 'companies, contacts, and deals arrays');

  const c0 = fixture.companies[0] as CrmCompany;
  const p0 = fixture.contacts[0] as CrmPerson;
  const d0 = fixture.deals[0] as CrmDeal;
  expectBadFix('co-created.json', { ...fixture, companies: [{ ...c0, createdAt: 9 }] }, 'createdAt');
  expectBadFix('co-updated.json', { ...fixture, companies: [{ ...c0, updatedAt: 9 }] }, 'updatedAt');
  expectBadFix('co-name.json', { ...fixture, companies: [{ ...c0, name: 9 }] }, 'company.name');
  expectBadFix('co-ind.json', { ...fixture, companies: [{ ...c0, industry: 9 }] }, 'company.industry');
  expectBadFix('co-city.json', { ...fixture, companies: [{ ...c0, city: 9 }] }, 'company.city');
  expectBadFix('co-emp.json', { ...fixture, companies: [{ ...c0, employeeCount: -1 }] }, 'employeeCount');
  expectBadFix('per-updated.json', { ...fixture, contacts: [{ ...p0, updatedAt: 9 }] }, 'updatedAt');
  expectBadFix('per-last.json', { ...fixture, contacts: [{ ...p0, lastName: 9 }] }, 'contact.lastName');
  expectBadFix('per-phone.json', { ...fixture, contacts: [{ ...p0, phone: 9 }] }, 'contact.phone');
  expectBadFix('per-title.json', { ...fixture, contacts: [{ ...p0, jobTitle: 9 }] }, 'contact.jobTitle');
  expectBadFix('deal-updated.json', { ...fixture, deals: [{ ...d0, updatedAt: 9 }] }, 'updatedAt');
  expectBadFix('deal-id.json', { ...fixture, deals: [{ ...d0, id: 9 }] }, 'deal.id');
  expectBadFix('deal-name.json', { ...fixture, deals: [{ ...d0, name: 9 }] }, 'deal.name');
  expectBadFix('deal-co.json', { ...fixture, deals: [{ ...d0, companyId: 9 }] }, 'deal.companyId');
  expectBadFix('deal-per.json', { ...fixture, deals: [{ ...d0, contactId: 9 }] }, 'deal.contactId');
  expectBadFix('deal-stage.json', { ...fixture, deals: [{ ...d0, stage: 'bogus' }] }, 'deal.stage');
  expectBadFix('deal-close.json', { ...fixture, deals: [{ ...d0, closeDate: 9 }] }, 'closeDate');
  assert.equal(c0.employeeCount, 42);
  assert.equal(c0.updatedAt, '2026-12-05T14:30:00Z');
  assert.equal(p0.createdAt, '2026-12-01T09:10:00Z');
  assert.equal(p0.updatedAt, '2026-12-05T14:30:00Z');
  assert.equal(d0.createdAt, '2026-12-01T09:30:00Z');
  assert.equal(d0.updatedAt, '2026-12-05T14:30:00Z');
});

test('crm money contract rejects floats, raw numbers, leading zeros, and invalid ISO-4217 codes', () => {
  assert.deepEqual(DEAL_MONEY_CONTRACT, {
    touchesMoney: true,
    unit: 'integer-minor',
    wire: 'int-string+iso4217',
    floatsAllowed: false,
    ledgerSync: 'read-only',
  });

  const valid: MoneyAmount = parseMoneyAmount({ amountMinor: '125000', currency: 'USD' });
  assert.deepEqual(valid, { amountMinor: '125000', currency: 'USD' });
  assert.deepEqual(parseMoneyAmount({ amountMinor: '0', currency: 'JPY' }), { amountMinor: '0', currency: 'JPY' });
  assert.deepEqual(parseMoneyAmount({ amountMinor: '99999999999999999999', currency: 'GBP' }), {
    amountMinor: '99999999999999999999',
    currency: 'GBP',
  });

  const nonInt = Number('12.5');
  const badSamples: unknown[] = [
    null,
    '125000 USD',
    { amountMinor: 1250, currency: 'USD' },
    { amountMinor: nonInt, currency: 'USD' },
    { amountMinor: '12.50', currency: 'USD' },
    { amountMinor: '-100', currency: 'USD' },
    { amountMinor: '007', currency: 'USD' },
    { amountMinor: '1e5', currency: 'USD' },
    { amountMinor: '100', currency: 'usd' },
    { amountMinor: '100', currency: 'ZZZ' },
    { amountMinor: '100', currency: 'US' },
    { amountMinor: '100' },
  ];
  for (const sample of badSamples) {
    assert.throws(() => parseMoneyAmount(sample), isCrmErr('BAD_INPUT'));
  }
});

test('deal stage machine enforces explicit transitions and locks terminal states', () => {
  assert.deepEqual([...DEAL_STAGES], ['lead', 'qualified', 'proposal', 'negotiation', 'closed_won', 'closed_lost']);
  assert.deepEqual([...TERMINAL_DEAL_STAGES], ['closed_won', 'closed_lost']);
  assert.deepEqual(DEAL_TRANSITIONS.closed_won, []);
  assert.deepEqual(DEAL_TRANSITIONS.closed_lost, []);

  assert.equal(isTerminalDealStage('closed_won'), true);
  assert.equal(isTerminalDealStage('closed_lost'), true);
  assert.equal(isTerminalDealStage('proposal'), false);

  const expectedPairs: readonly (readonly [DealStage, DealStage, boolean])[] = [
    ['lead', 'qualified', true],
    ['lead', 'closed_lost', true],
    ['lead', 'closed_won', false],
    ['lead', 'lead', false],
    ['qualified', 'proposal', true],
    ['proposal', 'negotiation', true],
    ['negotiation', 'proposal', true],
    ['negotiation', 'closed_won', true],
    ['closed_won', 'negotiation', false],
    ['closed_won', 'closed_lost', false],
    ['closed_lost', 'lead', false],
  ];
  for (const [from, to, allowed] of expectedPairs) {
    assert.equal(canTransitionDealStage(from, to), allowed, `${from} -> ${to}`);
  }
});

test('twin mode enforces RBAC capabilities including export-only seat separation', async () => {
  const mode: AdapterMode = 'twin';
  const cfg: CrmConfig = { mode };
  const crm: CrmPort = createCrmAdapter(cfg);

  const companies: readonly CrmCompany[] = await crm.listCompanies(READER);
  const contacts: readonly CrmPerson[] = await crm.listContacts(READER);
  const deals: readonly CrmDeal[] = await crm.listDeals(READER);
  assert.equal(companies.length, 3);
  assert.equal(contacts.length, 4);
  assert.equal(deals.length, 4);

  const companyIn: UpsertCompanyInput = { name: 'Acme Test', domain: 'acme.example.com' };
  const contactIn: UpsertContactInput = { firstName: 'Sam', lastName: 'Lee', email: 'sam.lee@example.com' };
  const dealIn: CreateDealInput = { name: 'Test Deal', amount: { amountMinor: '5000', currency: 'USD' } };

  await assert.rejects(() => crm.upsertCompany(READER, companyIn), isCrmErr('DENIED'));
  await assert.rejects(() => crm.upsertContact(READER, contactIn, 'k-r-1'), isCrmErr('DENIED'));
  await assert.rejects(() => crm.createDeal(READER, dealIn, 'k-r-2'), isCrmErr('DENIED'));
  await assert.rejects(() => crm.moveDealStage(READER, 'deal-101', 'qualified', 'k-r-3'), isCrmErr('DENIED'));
  await assert.rejects(() => crm.exportPipeline(WRITER, { format: 'json' }), isCrmErr('DENIED'));
  await assert.rejects(() => crm.listDeals(EXPORTER), isCrmErr('DENIED'));

  const exported: PipelineExport = await crm.exportPipeline(EXPORTER, { format: 'json' });
  assert.equal(exported.rowCount, 4);
  assert.equal(exported.ledgerSync, 'read-only');
  assert.deepEqual(exported.totalsByCurrency, { GBP: '890000', USD: '890000' });
});

test('twin mode covers CRUD, idempotency replay/conflict, stage machine, and outbox events', async () => {
  const events: CrmOutboxEvent[] = [];
  const twin = createCrmTwin({ now: makeClock(), onOutboxEvent: (ev) => events.push(ev) });

  const createdCompany = await twin.upsertCompany(WRITER, {
    name: 'Riverbend Solar',
    domain: 'riverbend.example.com',
    industry: 'Energy',
    city: 'York',
    employeeCount: 25,
  });
  assert.equal(createdCompany.id, 'cmp-twin-4');
  assert.equal(createdCompany.industry, 'Energy');
  assert.equal(createdCompany.city, 'York');
  assert.equal(createdCompany.employeeCount, 25);
  const updatedCompany = await twin.upsertCompany(WRITER, {
    id: createdCompany.id,
    name: 'Riverbend Solar Ltd',
    city: 'Bath',
    employeeCount: 30,
  });
  assert.equal(updatedCompany.id, createdCompany.id);
  assert.equal(updatedCompany.createdAt, createdCompany.createdAt);
  assert.equal(updatedCompany.name, 'Riverbend Solar Ltd');
  assert.notEqual(updatedCompany.updatedAt, createdCompany.updatedAt);

  // Input normalization field-level errors
  const badCompany = (patch: Record<string, unknown>): UpsertCompanyInput =>
    JSON.parse(JSON.stringify({ name: 'x', ...patch })) as UpsertCompanyInput;
  const badContact = (base: UpsertContactInput, patch: Record<string, unknown>): UpsertContactInput =>
    JSON.parse(JSON.stringify({ ...base, ...patch })) as UpsertContactInput;
  const badDeal = (base: CreateDealInput, patch: Record<string, unknown>): CreateDealInput =>
    JSON.parse(JSON.stringify({ ...base, ...patch })) as CreateDealInput;
  await assert.rejects(() => twin.upsertCompany(WRITER, badCompany({ id: 9 })), isCrmErr('BAD_INPUT', 'id'));
  await assert.rejects(() => twin.upsertCompany(WRITER, { name: '' }), isCrmErr('BAD_INPUT', 'name'));
  await assert.rejects(() => twin.upsertCompany(WRITER, badCompany({ domain: 9 })), isCrmErr('BAD_INPUT', 'domain'));
  await assert.rejects(() => twin.upsertCompany(WRITER, badCompany({ industry: 9 })), isCrmErr('BAD_INPUT', 'industry'));
  await assert.rejects(() => twin.upsertCompany(WRITER, badCompany({ city: 9 })), isCrmErr('BAD_INPUT', 'city'));
  await assert.rejects(() => twin.upsertCompany(WRITER, { name: 'x', employeeCount: -1 }), isCrmErr('BAD_INPUT', 'employeeCount'));

  const c1 = await twin.upsertContact(
    WRITER,
    { firstName: 'Taylor', lastName: 'Ng', email: 'Taylor.Ng@Example.com', phone: '555-0188', companyId: createdCompany.id },
    'idem-contact-1',
  );
  assert.equal(c1.id, 'per-twin-5');
  assert.equal(c1.firstName, 'Taylor');
  assert.equal(c1.lastName, 'Ng');
  assert.equal(c1.phone, '555-0188');
  assert.equal(c1.companyId, createdCompany.id);
  const c1Replay = await twin.upsertContact(
    WRITER,
    { firstName: 'Taylor', lastName: 'Ng', email: 'taylor.ng@example.com', phone: '555-0188', companyId: createdCompany.id },
    'idem-contact-1',
  );
  assert.deepEqual(c1Replay, c1);
  assert.equal(events.length, 1);
  const createdTopic: CrmOutboxTopic = 'crm.contact.created';
  assert.equal(events[0]?.topic, createdTopic);
  assert.equal(events[0]?.idempotencyKey, 'idem-contact-1');

  const baseContact: UpsertContactInput = {
    firstName: 'Taylor', lastName: 'Ng', email: 'taylor.ng@example.com', phone: '555-0188', companyId: createdCompany.id,
  };
  await assert.rejects(() => twin.upsertContact(WRITER, baseContact, 'bad key!'), isCrmErr('BAD_INPUT', 'idempotencyKey'));
  await assert.rejects(() => twin.upsertContact(WRITER, { ...baseContact, id: 'per-x' }, 'idem-contact-1'), isCrmErr('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(() => twin.upsertContact(WRITER, { ...baseContact, firstName: 'T2' }, 'idem-contact-1'), isCrmErr('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(() => twin.upsertContact(WRITER, { ...baseContact, lastName: 'N2' }, 'idem-contact-1'), isCrmErr('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(() => twin.upsertContact(WRITER, { ...baseContact, email: 'o@example.com' }, 'idem-contact-1'), isCrmErr('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(() => twin.upsertContact(WRITER, { ...baseContact, phone: '555-9999' }, 'idem-contact-1'), isCrmErr('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(() => twin.upsertContact(WRITER, { ...baseContact, jobTitle: 'CTO' }, 'idem-contact-1'), isCrmErr('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(() => twin.upsertContact(WRITER, { ...baseContact, companyId: 'cmp-oakridge' }, 'idem-contact-1'), isCrmErr('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(() => twin.upsertContact(WRITER, badContact(baseContact, { id: 9 }), 'k-ci'), isCrmErr('BAD_INPUT', 'id'));
  await assert.rejects(() => twin.upsertContact(WRITER, { ...baseContact, firstName: '' }, 'k-cf'), isCrmErr('BAD_INPUT', 'firstName'));
  await assert.rejects(() => twin.upsertContact(WRITER, { ...baseContact, lastName: '' }, 'k-cl'), isCrmErr('BAD_INPUT', 'lastName'));
  await assert.rejects(() => twin.upsertContact(WRITER, { ...baseContact, email: 'bad' }, 'k-ce'), isCrmErr('BAD_INPUT', 'email'));
  await assert.rejects(() => twin.upsertContact(WRITER, badContact(baseContact, { phone: 9 }), 'k-cp'), isCrmErr('BAD_INPUT', 'phone'));
  await assert.rejects(() => twin.upsertContact(WRITER, badContact(baseContact, { jobTitle: 9 }), 'k-cj'), isCrmErr('BAD_INPUT', 'jobTitle'));
  await assert.rejects(() => twin.upsertContact(WRITER, badContact(baseContact, { companyId: 9 }), 'k-cc'), isCrmErr('BAD_INPUT', 'companyId'));

  // Failed attempt must not poison the idempotency slot.
  await assert.rejects(
    () => twin.upsertContact(WRITER, { firstName: 'Ghost', lastName: 'User', email: 'g@example.com', companyId: 'cmp-missing' }, 'idem-retry'),
    isCrmErr('NOT_FOUND'),
  );
  const c2 = await twin.upsertContact(
    WRITER,
    { firstName: 'Taylor', lastName: 'Ng', email: 'taylor.ng@example.com', jobTitle: 'VP Ops', companyId: createdCompany.id },
    'idem-retry',
  );
  assert.equal(c2.id, c1.id);
  assert.equal(c2.createdAt, c1.createdAt);
  assert.equal(c2.jobTitle, 'VP Ops');
  assert.equal(events[1]?.topic, 'crm.contact.updated');

  // Strict money rejection + idempotent deal creation.
  await assert.rejects(
    () => twin.createDeal(WRITER, { name: 'Bad', amount: { amountMinor: '99.99', currency: 'USD' } }, 'idem-bad-deal'),
    isCrmErr('BAD_INPUT'),
  );
  const dealBase: CreateDealInput = {
    name: 'Rooftop Array',
    companyId: createdCompany.id,
    contactId: c1.id,
    amount: { amountMinor: '900719925474099300', currency: 'USD' },
    closeDate: '2027-03-15',
  };
  await assert.rejects(() => twin.createDeal(WRITER, badDeal(dealBase, { id: 9 }), 'k-di'), isCrmErr('BAD_INPUT', 'id'));
  await assert.rejects(() => twin.createDeal(WRITER, { ...dealBase, name: '' }, 'k-dn'), isCrmErr('BAD_INPUT', 'name'));
  await assert.rejects(() => twin.createDeal(WRITER, badDeal(dealBase, { companyId: 9 }), 'k-dc'), isCrmErr('BAD_INPUT', 'companyId'));
  await assert.rejects(() => twin.createDeal(WRITER, badDeal(dealBase, { contactId: 9 }), 'k-dp'), isCrmErr('BAD_INPUT', 'contactId'));
  await assert.rejects(() => twin.createDeal(WRITER, { ...dealBase, closeDate: '2027/03/15' }, 'k-dd'), isCrmErr('BAD_INPUT', 'closeDate'));
  await assert.rejects(() => twin.createDeal(WRITER, { ...dealBase, companyId: 'cmp-missing' }, 'k-dnc'), isCrmErr('NOT_FOUND', 'company'));
  await assert.rejects(() => twin.createDeal(WRITER, { ...dealBase, id: 'deal-101' }, 'k-ddup'), isCrmErr('BAD_INPUT', 'already exists'));

  const d1 = await twin.createDeal(WRITER, dealBase, 'idem-deal-1');
  assert.equal(d1.id, 'deal-twin-5');
  assert.equal(d1.closeDate, '2027-03-15');
  assert.equal(d1.ledgerSync, 'read-only');
  assert.match(d1.createdAt, /^2026-12-10T/);
  assert.equal(d1.updatedAt, d1.createdAt);
  const d1Replay = await twin.createDeal(WRITER, dealBase, 'idem-deal-1');
  assert.deepEqual(d1Replay, d1);
  await assert.rejects(() => twin.createDeal(WRITER, { ...dealBase, name: 'Different' }, 'idem-deal-1'), isCrmErr('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(() => twin.createDeal(WRITER, { ...dealBase, companyId: 'cmp-oakridge' }, 'idem-deal-1'), isCrmErr('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(() => twin.createDeal(WRITER, { ...dealBase, contactId: 'per-aria' }, 'idem-deal-1'), isCrmErr('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(() => twin.createDeal(WRITER, { ...dealBase, stage: 'qualified' }, 'idem-deal-1'), isCrmErr('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(
    () => twin.createDeal(WRITER, { ...dealBase, amount: { amountMinor: '100', currency: 'USD' } }, 'idem-deal-1'),
    isCrmErr('IDEMPOTENCY_CONFLICT'),
  );
  await assert.rejects(
    () => twin.createDeal(WRITER, { ...dealBase, amount: { amountMinor: '900719925474099300', currency: 'EUR' } }, 'idem-deal-1'),
    isCrmErr('IDEMPOTENCY_CONFLICT'),
  );
  await assert.rejects(() => twin.createDeal(WRITER, { ...dealBase, closeDate: '2027-04-01' }, 'idem-deal-1'), isCrmErr('IDEMPOTENCY_CONFLICT'));

  // Deal transitions + invalid stage + terminal state guard.
  await assert.rejects(() => twin.moveDealStage(WRITER, d1.id, 'closed_won', 'idem-skip'), isCrmErr('INVALID_TRANSITION'));
  await assert.rejects(() => twin.moveDealStage(WRITER, 'deal-104', 'negotiation', 'idem-term'), isCrmErr('INVALID_TRANSITION'));
  await assert.rejects(
    () => twin.moveDealStage(WRITER, d1.id, 'archived' as DealStage, 'idem-bad-stage'),
    isCrmErr('BAD_INPUT'),
  );

  const q = await twin.moveDealStage(WRITER, d1.id, 'qualified', 'idem-move-1');
  const qReplay = await twin.moveDealStage(WRITER, d1.id, 'qualified', 'idem-move-1');
  assert.deepEqual(qReplay, q);
  await assert.rejects(() => twin.moveDealStage(WRITER, d1.id, 'proposal', 'idem-move-1'), isCrmErr('IDEMPOTENCY_CONFLICT'));
  const p = await twin.moveDealStage(WRITER, d1.id, 'proposal', 'idem-move-2');
  const w = await twin.moveDealStage(WRITER, d1.id, 'closed_won', 'idem-move-3');
  assert.equal(p.stage, 'proposal');
  assert.equal(w.stage, 'closed_won');
  await assert.rejects(() => twin.moveDealStage(WRITER, d1.id, 'closed_lost', 'idem-move-4'), isCrmErr('INVALID_TRANSITION'));

  const stageEvents = events.filter((e) => e.topic === 'crm.deal.stage_changed');
  assert.equal(stageEvents.length, 3);
  assert.equal(stageEvents[0]?.idempotencyKey, 'idem-move-1');
  assert.deepEqual(stageEvents[0]?.payload, {
    dealId: d1.id,
    fromStage: 'lead',
    toStage: 'qualified',
    amountMinor: '900719925474099300',
    currency: 'USD',
  });
  assert.equal((await twin.listDeals(READER, 'closed_won')).length, 2);
});

test('exportPipeline neutralizes CSV formula injection and totals huge integer amounts with BigInt', async () => {
  assert.equal(escapeCsvCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(escapeCsvCell('+1-555-0100'), "'+1-555-0100");
  assert.equal(escapeCsvCell('-cmd'), "'-cmd");
  assert.equal(escapeCsvCell('@SUM(1,2)'), "\"'@SUM(1,2)\"");
  assert.equal(escapeCsvCell('  =1+1'), "'  =1+1");
  assert.equal(escapeCsvCell('\t=cmd'), "'\t=cmd");
  assert.equal(escapeCsvCell('\r=cmd'), "\"'\r=cmd\"");
  assert.equal(escapeCsvCell('a,"b"'), '"a,""b"""');
  assert.equal(escapeCsvCell('120000'), '120000');

  const twin = createCrmTwin({ now: makeClock() });
  const evilCo = await twin.upsertCompany(WRITER, { name: '=HYPERLINK("https://evil.example.com","click")' });
  await twin.createDeal(
    WRITER,
    {
      name: '+CMD|calc!A0',
      companyId: evilCo.id,
      amount: { amountMinor: '9007199254740993000', currency: 'USD' },
    },
    'idem-big-1',
  );
  await twin.createDeal(
    WRITER,
    {
      name: '@SUM(A1)',
      companyId: evilCo.id,
      amount: { amountMinor: '7', currency: 'USD' },
    },
    'idem-big-2',
  );

  const fmt: ExportFormat = 'csv';
  const opts: PipelineExportOptions = { format: fmt, companyId: evilCo.id };
  const csv = await twin.exportPipeline(FULL, opts);
  assert.equal(csv.contentType, 'text/csv; charset=utf-8');
  assert.equal(csv.rowCount, 2);
  assert.deepEqual(csv.totalsByCurrency, { USD: '9007199254740993007' });
  const csvLines = csv.body.trim().split('\n');
  assert.equal(
    csvLines[0],
    'id,name,companyId,companyName,contactId,contactEmail,stage,amountMinor,currency,closeDate,ledgerSync',
  );
  assert.ok(csv.body.includes("'+CMD|calc!A0"));
  assert.ok(csv.body.includes("'@SUM(A1)"));
  assert.ok(csv.body.includes("\"'=HYPERLINK(\"\"https://evil.example.com\"\",\"\"click\"\")\""));
  assert.ok(csvLines[1]?.endsWith(',read-only'));

  const fullCsv = await twin.exportPipeline(FULL, { format: 'csv', companyId: 'cmp-northwind' });
  assert.ok(fullCsv.body.includes(',aria.bennett@example.com,lead,120000,USD,2027-01-20,read-only'));

  await assert.rejects(
    () => twin.exportPipeline(FULL, { format: 'xml' as ExportFormat }),
    isCrmErr('BAD_INPUT', '"csv" or "json"'),
  );

  const json = await twin.exportPipeline(FULL, { format: 'json', stage: 'lead', companyId: evilCo.id });
  assert.equal(json.format, 'json');
  assert.equal(json.contentType, 'application/json; charset=utf-8');
  const parsed = JSON.parse(json.body) as {
    schema: string;
    ledgerSync: string;
    totalsByCurrency: Record<string, string>;
    deals: readonly { name: string; stage: string; companyName: string }[];
  };
  assert.equal(parsed.schema, 'siso.crm-pipeline-export/1');
  assert.equal(parsed.ledgerSync, 'read-only');
  assert.deepEqual(parsed.totalsByCurrency, { USD: '9007199254740993007' });
  assert.equal(parsed.deals[0]?.name, '+CMD|calc!A0');
  assert.equal(parsed.deals[0]?.stage, 'lead');
  assert.equal(parsed.deals[0]?.companyName, '=HYPERLINK("https://evil.example.com","click")');
});

test('live mode config validation refuses missing URL, bad protocol, and out-of-range timeoutMs', () => {
  assert.throws(() => createCrmAdapter({ mode: 'live' }), isCrmErr('MISCONFIGURED'));
  assert.throws(() => createCrmAdapter({ mode: 'live', liveBaseUrl: 'ftp://crm.example.com' }), isCrmErr('MISCONFIGURED'));
  assert.throws(() => createCrmAdapter({ mode: 'live', liveBaseUrl: 'not-a-url' }), isCrmErr('MISCONFIGURED'));
  assert.throws(() => createCrmAdapter({ mode: 'live', liveBaseUrl: 'https://crm.example.com', timeoutMs: 0 }), isCrmErr('MISCONFIGURED'));
  assert.ok(createCrmAdapter({ mode: 'live', liveBaseUrl: 'https://crm.example.com', timeoutMs: 1 }));
});

test('live mode uses Twenty REST endpoints with timeout, auth env, idempotency, and error mapping', async (t) => {
  const tokenEnv = 'CRM_ADAPTER_TEST_TOKEN';
  const prevToken = process.env[tokenEnv];
  process.env[tokenEnv] = 'synthetic-secret-token';
  t.after(() => {
    if (prevToken === undefined) delete process.env[tokenEnv];
    else process.env[tokenEnv] = prevToken;
  });

  interface RecordedCall {
    readonly url: string;
    readonly method: string;
    readonly contentType: string | null;
    readonly auth: string | null;
    readonly idem: string | null;
    readonly hasSignal: boolean;
    readonly redirect: string | undefined;
    readonly body: string;
  }
  const calls: RecordedCall[] = [];
  let dealStage = 'lead';
  let scenario: 'normal' | 'auth' | 'missing' | 'conflict' | 'srv' | 'redirect' | 'redirect-300' | 'net-err'
    | 'non-err' | 'bad-json' | 'float-wire' | 'bad-list' | 'plain-co' | 'term-deal' | 'timeout' = 'normal';

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const hdrs = new Headers(init?.headers);
    calls.push({
      url,
      method: init?.method ?? 'GET',
      contentType: hdrs.get('content-type'),
      auth: hdrs.get('authorization'),
      idem: hdrs.get('idempotency-key'),
      hasSignal: init?.signal !== undefined,
      redirect: init?.redirect,
      body: typeof init?.body === 'string' ? init.body : '',
    });

    if (scenario === 'timeout') {
      const err = new Error('signal timed out');
      err.name = 'TimeoutError';
      throw err;
    }
    if (scenario === 'net-err') throw new Error('ECONNRESET');
    if (scenario === 'non-err') {
      const nonErr = new Error('boom');
      Object.setPrototypeOf(nonErr, Object.prototype);
      throw nonErr;
    }
    if (scenario === 'auth') return jsonResponse({ error: 'unauthorized' }, 401);
    if (scenario === 'missing') return jsonResponse({ error: 'not found' }, 404);
    if (scenario === 'conflict') return jsonResponse({ error: 'conflict' }, 409);
    if (scenario === 'srv') return jsonResponse({ error: 'boom' }, 500);
    if (scenario === 'redirect') return new Response('', { status: 302, headers: { location: 'https://other.example.com' } });
    if (scenario === 'redirect-300') return new Response('', { status: 300 });
    if (scenario === 'bad-json') return new Response('not-json', { status: 200 });
    if (scenario === 'bad-list') return jsonResponse({ data: { opportunities: 'not-array' } });
    if (scenario === 'float-wire') {
      return jsonResponse({
        data: {
          opportunities: [{ id: 'deal-bad', name: 'Bad', stage: 'lead', amount: { amountMinor: '12.34', currency: 'USD' } }],
        },
      });
    }
    if (scenario === 'term-deal') {
      return jsonResponse({
        data: {
          opportunity: { id: 'deal-live-term', name: 'Closed', stage: 'closed_won', amount: { amountMinor: '100', currency: 'USD' } },
        },
      });
    }

    if (url.endsWith('/rest/companies') && init?.method === 'GET') {
      return jsonResponse({
        data: {
          companies: [{ id: 'cmp-live-1', name: 'Live Corp', domainName: { primaryLinkUrl: 'live.example.com' }, employeeCount: 12 }],
        },
      });
    }
    if (url.endsWith('/rest/companies') && init?.method === 'POST') {
      if (scenario === 'plain-co') return jsonResponse({ id: 'cmp-plain', name: 'Plain Corp' }, 201);
      return jsonResponse({ data: { createCompany: { id: 'cmp-live-2', name: 'New Corp' } } }, 201);
    }
    if (url.endsWith('/rest/companies/cmp-live-1') && init?.method === 'PATCH') {
      return jsonResponse({ data: { updateCompany: { id: 'cmp-live-1', name: 'Updated Corp' } } });
    }
    if (url.endsWith('/rest/people') && init?.method === 'GET') {
      return jsonResponse({
        data: {
          people: [{
            id: 'per-live-1',
            name: { firstName: 'Lin', lastName: 'Zhou' },
            emails: { primaryEmail: 'lin.zhou@example.com' },
            phones: { primaryPhoneNumber: '555-0199' },
            companyId: 'cmp-live-1',
          }],
        },
      });
    }
    if (url.endsWith('/rest/people') && init?.method === 'POST') {
      return jsonResponse({
        data: {
          createPerson: {
            id: 'per-live-2',
            name: { firstName: 'Nora', lastName: 'Kim' },
            emails: { primaryEmail: 'nora.kim@example.com' },
            companyId: 'cmp-live-1',
          },
        },
      }, 201);
    }
    if (url.endsWith('/rest/people/per-live-2') && init?.method === 'PATCH') {
      return jsonResponse({
        data: {
          updatePerson: {
            id: 'per-live-2',
            name: { firstName: 'Nora', lastName: 'Kim' },
            emails: { primaryEmail: 'nora.kim@example.com' },
            companyId: 'cmp-live-1',
          },
        },
      });
    }
    if (url.includes('/rest/opportunities?')) {
      return jsonResponse({
        data: {
          opportunities: [{
            id: 'deal-live-1',
            name: 'Live Deal',
            companyId: 'cmp-live-1',
            pointOfContactId: 'per-live-1',
            stage: dealStage,
            amount: { amountMinor: '250000', currency: 'USD' },
          }],
        },
      });
    }
    if (url.endsWith('/rest/opportunities') && init?.method === 'GET') {
      return jsonResponse({
        data: {
          opportunities: [{
            id: 'deal-live-1',
            name: 'Live Deal',
            companyId: 'cmp-live-1',
            pointOfContactId: 'per-live-1',
            stage: dealStage,
            amount: { amountMinor: '250000', currency: 'USD' },
          }],
        },
      });
    }
    if (url.endsWith('/rest/opportunities') && init?.method === 'POST') {
      return jsonResponse({
        data: {
          createOpportunity: {
            id: 'deal-live-2',
            name: 'Created Deal',
            stage: 'lead',
            amount: { amountMinor: '500000', currency: 'EUR' },
          },
        },
      }, 201);
    }
    if (url.endsWith('/rest/opportunities/deal-live-1') && init?.method === 'GET') {
      return jsonResponse({
        data: {
          opportunity: {
            id: 'deal-live-1',
            name: 'Live Deal',
            companyId: 'cmp-live-1',
            pointOfContactId: 'per-live-1',
            stage: dealStage,
            amount: { amountMinor: '250000', currency: 'USD' },
          },
        },
      });
    }
    if (url.endsWith('/rest/opportunities/deal-live-1') && init?.method === 'PATCH') {
      dealStage = 'qualified';
      return jsonResponse({
        data: {
          updateOpportunity: {
            id: 'deal-live-1',
            name: 'Live Deal',
            companyId: 'cmp-live-1',
            pointOfContactId: 'per-live-1',
            stage: dealStage,
            amount: { amountMinor: '250000', currency: 'USD' },
          },
        },
      });
    }
    return jsonResponse({ error: 'unexpected route' }, 404);
  });

  const events: CrmOutboxEvent[] = [];
  const live = createCrmAdapter({
    mode: 'live',
    liveBaseUrl: 'https://crm.example.com/',
    apiTokenEnv: tokenEnv,
    timeoutMs: 2_000,
    onOutboxEvent: (ev) => events.push(ev),
  });

  const companies = await live.listCompanies(READER);
  assert.equal(companies[0]?.domain, 'live.example.com');
  assert.equal(calls[0]?.url, 'https://crm.example.com/rest/companies');
  assert.equal(calls[0]?.contentType, 'application/json');
  assert.equal((await live.upsertCompany(WRITER, { name: 'New Corp', industry: 'Tech', city: 'London', employeeCount: 15 })).id, 'cmp-live-2');
  assert.deepEqual(JSON.parse(calls.at(-1)?.body ?? '{}'), {
    name: 'New Corp', domainName: null, industry: 'Tech', city: 'London', employeeCount: 15,
  });
  assert.equal((await live.upsertCompany(WRITER, { id: 'cmp-live-1', name: 'Updated Corp' })).name, 'Updated Corp');
  scenario = 'plain-co';
  assert.equal((await live.upsertCompany(WRITER, { name: 'Plain Corp' })).id, 'cmp-plain');
  scenario = 'normal';

  const liveContacts = await live.listContacts(READER);
  assert.equal(liveContacts[0]?.id, 'per-live-1');

  const p1 = await live.upsertContact(
    WRITER,
    { firstName: 'Nora', lastName: 'Kim', email: 'nora.kim@example.com', companyId: 'cmp-live-1' },
    'live-contact-1',
  );
  assert.equal(p1.id, 'per-live-2');
  assert.equal(calls.at(-1)?.idem, 'live-contact-1');
  assert.deepEqual(JSON.parse(calls.at(-1)?.body ?? '{}'), {
    name: { firstName: 'Nora', lastName: 'Kim' },
    emails: { primaryEmail: 'nora.kim@example.com' },
    phones: null,
    jobTitle: null,
    companyId: 'cmp-live-1',
  });
  const p1Replay = await live.upsertContact(
    WRITER,
    { firstName: 'Nora', lastName: 'Kim', email: 'nora.kim@example.com', companyId: 'cmp-live-1' },
    'live-contact-1',
  );
  assert.deepEqual(p1Replay, p1);
  assert.equal(events.filter((e) => e.topic === 'crm.contact.created').length, 1);
  assert.equal(events[0]?.idempotencyKey, 'live-contact-1');
  assert.deepEqual(events[0]?.payload, { contactId: 'per-live-2', companyId: 'cmp-live-1', email: 'nora.kim@example.com' });
  await live.upsertContact(
    WRITER,
    { id: 'per-live-2', firstName: 'Nora', lastName: 'Kim', email: 'nora.kim@example.com', companyId: 'cmp-live-1' },
    'live-contact-2',
  );
  assert.equal(events.filter((e) => e.topic === 'crm.contact.updated').length, 1);

  const createdDeal = await live.createDeal(
    WRITER,
    {
      id: 'deal-live-2',
      name: 'Created Deal',
      contactId: 'per-live-1',
      stage: 'qualified',
      amount: { amountMinor: '500000', currency: 'EUR' },
      closeDate: '2027-05-01',
    },
    'live-deal-1',
  );
  assert.equal(createdDeal.id, 'deal-live-2');
  assert.equal(calls.at(-1)?.idem, 'live-deal-1');
  assert.deepEqual(JSON.parse(calls.at(-1)?.body ?? '{}'), {
    id: 'deal-live-2',
    name: 'Created Deal',
    companyId: null,
    pointOfContactId: 'per-live-1',
    stage: 'qualified',
    amount: { amountMinor: '500000', currency: 'EUR' },
    closeDate: '2027-05-01',
  });

  await assert.rejects(() => live.moveDealStage(WRITER, '', 'qualified', 'live-bad-id'), isCrmErr('BAD_INPUT', 'dealId'));
  await assert.rejects(() => live.moveDealStage(WRITER, 'deal-live-1', 'nope' as DealStage, 'live-bad-st'), isCrmErr('BAD_INPUT', 'nextStage'));
  await assert.rejects(() => live.moveDealStage(WRITER, 'deal-live-1', 'closed_won', 'live-bad-move'), isCrmErr('INVALID_TRANSITION'));
  const moved = await live.moveDealStage(WRITER, 'deal-live-1', 'qualified', 'live-move-1');
  assert.equal(moved.stage, 'qualified');
  assert.equal(calls.at(-1)?.idem, 'live-move-1');
  assert.equal(calls.at(-1)?.body, JSON.stringify({ stage: 'qualified' }));
  const liveStageEv = events.find((e) => e.topic === 'crm.deal.stage_changed');
  assert.equal(liveStageEv?.idempotencyKey, 'live-move-1');
  assert.deepEqual(liveStageEv?.payload, {
    dealId: 'deal-live-1',
    fromStage: 'lead',
    toStage: 'qualified',
    amountMinor: '250000',
    currency: 'USD',
  });
  assert.equal((await live.listDeals(READER)).length, 1);
  assert.equal((await live.listDeals(READER, 'proposal')).length, 0);

  const exp = await live.exportPipeline(EXPORTER, { format: 'csv', stage: 'qualified' });
  assert.equal(exp.rowCount, 1);
  assert.deepEqual(exp.totalsByCurrency, { USD: '250000' });

  for (const c of calls) {
    assert.equal(c.auth, 'Bearer synthetic-secret-token');
    assert.equal(c.hasSignal, true);
    assert.equal(c.redirect, 'manual');
  }

  const noAuthLive = createCrmAdapter({
    mode: 'live',
    liveBaseUrl: 'https://crm.example.com',
    apiTokenEnv: 'SISO_CRM_UNSET_TOKEN_ENV',
  });
  await noAuthLive.listCompanies(READER);
  assert.equal(calls.at(-1)?.auth, null);

  scenario = 'term-deal';
  await assert.rejects(() => live.moveDealStage(WRITER, 'deal-live-term', 'proposal', 'live-term-1'), isCrmErr('INVALID_TRANSITION', 'terminal'));
  scenario = 'auth';
  await assert.rejects(() => live.listCompanies(READER), (err: unknown) => {
    return isCrmErr('DENIED', 'listCompanies', 401)(err) && err instanceof Error && !err.message.includes('synthetic-secret-token');
  });
  scenario = 'missing';
  await assert.rejects(() => live.moveDealStage(WRITER, 'deal-miss', 'qualified', 'live-miss'), isCrmErr('NOT_FOUND', 'getDeal', 404));
  scenario = 'conflict';
  await assert.rejects(() => live.listCompanies(READER), isCrmErr('IDEMPOTENCY_CONFLICT', 'listCompanies', 409));
  scenario = 'srv';
  await assert.rejects(() => live.listCompanies(READER), isCrmErr('UPSTREAM', 'listCompanies', 500));
  scenario = 'redirect';
  await assert.rejects(() => live.listCompanies(READER), isCrmErr('UPSTREAM', 'redirect', 302));
  scenario = 'redirect-300';
  await assert.rejects(() => live.listCompanies(READER), isCrmErr('UPSTREAM', 'redirect', 300));
  scenario = 'net-err';
  await assert.rejects(() => live.listCompanies(READER), isCrmErr('UPSTREAM', 'ECONNRESET'));
  scenario = 'non-err';
  await assert.rejects(() => live.listCompanies(READER), isCrmErr('UPSTREAM', 'network failure'));
  scenario = 'bad-json';
  await assert.rejects(() => live.listCompanies(READER), isCrmErr('UPSTREAM'));
  scenario = 'bad-list';
  assert.equal((await live.listDeals(READER)).length, 0);
  scenario = 'float-wire';
  await assert.rejects(() => live.listDeals(READER), isCrmErr('BAD_INPUT'));
  scenario = 'timeout';
  await assert.rejects(() => live.listCompanies(READER), isCrmErr('TIMEOUT'));
});
