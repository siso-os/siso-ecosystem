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

const isCrmErr = (code: CrmErrorCode) => (err: unknown): boolean => err instanceof CrmError && err.code === code;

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

  const c1 = await twin.upsertContact(
    WRITER,
    { firstName: 'Taylor', lastName: 'Ng', email: 'Taylor.Ng@Example.com', companyId: createdCompany.id },
    'idem-contact-1',
  );
  const c1Replay = await twin.upsertContact(
    WRITER,
    { firstName: 'Taylor', lastName: 'Ng', email: 'taylor.ng@example.com', companyId: createdCompany.id },
    'idem-contact-1',
  );
  assert.deepEqual(c1Replay, c1);
  assert.equal(events.length, 1);
  const createdTopic: CrmOutboxTopic = 'crm.contact.created';
  assert.equal(events[0]?.topic, createdTopic);

  await assert.rejects(
    () => twin.upsertContact(WRITER, { firstName: 'Other', lastName: 'Person', email: 'other@example.com' }, 'idem-contact-1'),
    isCrmErr('IDEMPOTENCY_CONFLICT'),
  );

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
  assert.equal(c2.jobTitle, 'VP Ops');
  assert.equal(events[1]?.topic, 'crm.contact.updated');

  // Strict money rejection + idempotent deal creation.
  await assert.rejects(
    () => twin.createDeal(WRITER, { name: 'Bad', amount: { amountMinor: '99.99', currency: 'USD' } }, 'idem-bad-deal'),
    isCrmErr('BAD_INPUT'),
  );
  const d1 = await twin.createDeal(
    WRITER,
    {
      name: 'Rooftop Array',
      companyId: createdCompany.id,
      contactId: c1.id,
      amount: { amountMinor: '900719925474099300', currency: 'USD' },
      closeDate: '2027-03-15',
    },
    'idem-deal-1',
  );
  const d1Replay = await twin.createDeal(
    WRITER,
    {
      name: 'Rooftop Array',
      companyId: createdCompany.id,
      contactId: c1.id,
      amount: { amountMinor: '900719925474099300', currency: 'USD' },
      closeDate: '2027-03-15',
    },
    'idem-deal-1',
  );
  assert.deepEqual(d1Replay, d1);
  await assert.rejects(
    () => twin.createDeal(WRITER, { name: 'Different', amount: { amountMinor: '100', currency: 'USD' } }, 'idem-deal-1'),
    isCrmErr('IDEMPOTENCY_CONFLICT'),
  );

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
  assert.ok(csv.body.includes("'+CMD|calc!A0"));
  assert.ok(csv.body.includes("'@SUM(A1)"));
  assert.ok(csv.body.includes("\"'=HYPERLINK(\"\"https://evil.example.com\"\",\"\"click\"\")\""));

  const json = await twin.exportPipeline(FULL, { format: 'json', stage: 'lead', companyId: evilCo.id });
  assert.equal(json.contentType, 'application/json; charset=utf-8');
  const parsed = JSON.parse(json.body) as {
    schema: string;
    ledgerSync: string;
    totalsByCurrency: Record<string, string>;
    deals: readonly { companyName: string }[];
  };
  assert.equal(parsed.schema, 'siso.crm-pipeline-export/1');
  assert.equal(parsed.ledgerSync, 'read-only');
  assert.deepEqual(parsed.totalsByCurrency, { USD: '9007199254740993007' });
  assert.equal(parsed.deals[0]?.companyName, '=HYPERLINK("https://evil.example.com","click")');
});

test('live mode config validation refuses missing URL, bad protocol, and out-of-range timeoutMs', () => {
  assert.throws(() => createCrmAdapter({ mode: 'live' }), isCrmErr('MISCONFIGURED'));
  assert.throws(() => createCrmAdapter({ mode: 'live', liveBaseUrl: 'ftp://crm.example.com' }), isCrmErr('MISCONFIGURED'));
  assert.throws(() => createCrmAdapter({ mode: 'live', liveBaseUrl: 'not-a-url' }), isCrmErr('MISCONFIGURED'));
  assert.throws(() => createCrmAdapter({ mode: 'live', liveBaseUrl: 'https://crm.example.com', timeoutMs: 0 }), isCrmErr('MISCONFIGURED'));
});

test('live mode uses Twenty REST endpoints with timeout, auth env, idempotency, and error mapping', async (t) => {
  const tokenEnv = 'CRM_ADAPTER_TEST_TOKEN';
  const prevToken = process.env[tokenEnv];
  process.env[tokenEnv] = 'synthetic-secret-token';
  t.after(() => {
    if (prevToken === undefined) delete process.env[tokenEnv];
    else process.env[tokenEnv] = prevToken;
  });

  const calls: { url: string; method: string; auth: string | null; idem: string | null; hasSignal: boolean; redirect: string | undefined }[] = [];
  let dealStage = 'lead';
  let scenario: 'normal' | 'auth' | 'missing' | 'conflict' | 'redirect' | 'bad-json' | 'float-wire' | 'timeout' = 'normal';

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const hdrs = new Headers(init?.headers);
    calls.push({
      url,
      method: init?.method ?? 'GET',
      auth: hdrs.get('authorization'),
      idem: hdrs.get('idempotency-key'),
      hasSignal: init?.signal !== undefined,
      redirect: init?.redirect,
    });

    if (scenario === 'timeout') {
      const err = new Error('signal timed out');
      err.name = 'TimeoutError';
      throw err;
    }
    if (scenario === 'auth') return jsonResponse({ error: 'unauthorized' }, 401);
    if (scenario === 'missing') return jsonResponse({ error: 'not found' }, 404);
    if (scenario === 'conflict') return jsonResponse({ error: 'conflict' }, 409);
    if (scenario === 'redirect') return new Response('', { status: 302, headers: { location: 'https://other.example.com' } });
    if (scenario === 'bad-json') return new Response('not-json', { status: 200 });
    if (scenario === 'float-wire') {
      return jsonResponse({
        data: {
          opportunities: [{ id: 'deal-bad', name: 'Bad', stage: 'lead', amount: { amountMinor: '12.34', currency: 'USD' } }],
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
      return jsonResponse({ data: { createCompany: { id: 'cmp-live-2', name: 'New Corp' } } }, 201);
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
  assert.equal((await live.upsertCompany(WRITER, { name: 'New Corp' })).id, 'cmp-live-2');

  const p1 = await live.upsertContact(
    WRITER,
    { firstName: 'Nora', lastName: 'Kim', email: 'nora.kim@example.com', companyId: 'cmp-live-1' },
    'live-contact-1',
  );
  const p1Replay = await live.upsertContact(
    WRITER,
    { firstName: 'Nora', lastName: 'Kim', email: 'nora.kim@example.com', companyId: 'cmp-live-1' },
    'live-contact-1',
  );
  assert.deepEqual(p1Replay, p1);
  assert.equal(events.filter((e) => e.topic === 'crm.contact.created').length, 1);

  const createdDeal = await live.createDeal(
    WRITER,
    { name: 'Created Deal', amount: { amountMinor: '500000', currency: 'EUR' } },
    'live-deal-1',
  );
  assert.equal(createdDeal.id, 'deal-live-2');

  await assert.rejects(() => live.moveDealStage(WRITER, 'deal-live-1', 'closed_won', 'live-bad-move'), isCrmErr('INVALID_TRANSITION'));
  const moved = await live.moveDealStage(WRITER, 'deal-live-1', 'qualified', 'live-move-1');
  assert.equal(moved.stage, 'qualified');
  assert.equal(events.filter((e) => e.topic === 'crm.deal.stage_changed').length, 1);

  const exp = await live.exportPipeline(EXPORTER, { format: 'csv', stage: 'qualified' });
  assert.equal(exp.rowCount, 1);
  assert.deepEqual(exp.totalsByCurrency, { USD: '250000' });

  for (const c of calls) {
    assert.equal(c.auth, 'Bearer synthetic-secret-token');
    assert.equal(c.hasSignal, true);
    assert.equal(c.redirect, 'manual');
  }

  scenario = 'auth';
  await assert.rejects(() => live.listCompanies(READER), (err: unknown) => {
    return isCrmErr('DENIED')(err) && err instanceof Error && !err.message.includes('synthetic-secret-token');
  });
  scenario = 'missing';
  await assert.rejects(() => live.listCompanies(READER), isCrmErr('NOT_FOUND'));
  scenario = 'conflict';
  await assert.rejects(() => live.listCompanies(READER), isCrmErr('IDEMPOTENCY_CONFLICT'));
  scenario = 'redirect';
  await assert.rejects(() => live.listCompanies(READER), isCrmErr('UPSTREAM'));
  scenario = 'bad-json';
  await assert.rejects(() => live.listCompanies(READER), isCrmErr('UPSTREAM'));
  scenario = 'float-wire';
  await assert.rejects(() => live.listDeals(READER), isCrmErr('BAD_INPUT'));
  scenario = 'timeout';
  await assert.rejects(() => live.listCompanies(READER), isCrmErr('TIMEOUT'));
});
