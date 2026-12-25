// Unit & contract tests for the `audit-trail` native Bedrock Software Store business block.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AUDIT_CAPABILITIES,
  AUDIT_CONSUMED_TOPICS,
  AUDIT_EMITTED_TOPICS,
  AUDIT_LIMITS,
  AuditTrailError,
  GENESIS_HASH,
  REDACTED_VALUE,
  canonicalJson,
  computeEntryHash,
  createAuditTrailAdapter,
  createAuditTrailTwin,
  ingestDomainEvent,
  redactPayload,
  verifyAuditChain,
  type ActorContext,
  type AdapterMode,
  type AppendAuditEventInput,
  type AuditCapability,
  type AuditErrorCode,
  type AuditNdjsonExport,
  type AuditOutboxEvent,
  type AuditQuery,
  type AuditRecord,
  type AuditRecordBody,
  type AuditTrailConfig,
  type AuditTrailPort,
  type ChainVerificationResult,
  type DomainEventEnvelope,
} from './audit-trail-adapter.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');

const sha256Hex = (data: string): string => createHash('sha256').update(data).digest('hex');

const caps: readonly AuditCapability[] = AUDIT_CAPABILITIES;
const READER: ActorContext = { seatId: 'seat-reader', capabilities: ['audit.read'] };
const EXPORTER: ActorContext = { seatId: 'seat-exporter', capabilities: ['audit.export'] };
const AUDITOR: ActorContext = { seatId: 'seat-auditor', capabilities: caps };
const NOBODY: ActorContext = { seatId: 'seat-nobody', capabilities: [] };

const isCode = (expected: AuditErrorCode) => (err: unknown): boolean =>
  err instanceof AuditTrailError && err.code === expected;

function makeSampleInput(overrides: Partial<AppendAuditEventInput> = {}): AppendAuditEventInput {
  return {
    idempotencyKey: 'idem-001',
    actorId: 'seat-owner-01',
    action: 'rbac.grant.changed',
    resourceType: 'role_grant',
    resourceId: 'grant-01',
    occurredAt: '2026-12-10T09:00:00Z',
    payload: { capability: 'audit.read', targetSeat: 'seat-reader' },
    ...overrides,
  };
}

function readFixture(): {
  readonly schema: string;
  readonly block: string;
  readonly syntheticOnly: boolean;
  readonly fidelity: string;
  readonly genesisHash: string;
  readonly records: readonly AuditRecord[];
} {
  const raw = readFileSync(join(REPO_ROOT, 'twins', 'audit-trail', 'fixture.json'), 'utf8');
  return JSON.parse(raw) as {
    readonly schema: string;
    readonly block: string;
    readonly syntheticOnly: boolean;
    readonly fidelity: string;
    readonly genesisHash: string;
    readonly records: readonly AuditRecord[];
  };
}

function readCatalogAuditTrail(): {
  readonly capabilities: readonly string[];
  readonly edgBindings: { readonly emits: readonly string[]; readonly consumes: readonly string[] };
  readonly twinFixture: { readonly path: string; readonly syntheticOnly: boolean };
} {
  const raw = readFileSync(join(REPO_ROOT, 'corpus', 'store', 'starter-25-blocks.json'), 'utf8');
  const catalog = JSON.parse(raw) as {
    readonly blocks: ReadonlyArray<{
      readonly id: string;
      readonly capabilities: readonly string[];
      readonly edgBindings: { readonly emits: readonly string[]; readonly consumes: readonly string[] };
      readonly twinFixture: { readonly path: string; readonly syntheticOnly: boolean };
    }>;
  };
  const found = catalog.blocks.find((b) => b.id === 'audit-trail');
  assert.ok(found, 'starter-25-blocks.json must define audit-trail');
  return found;
}

test('contract constants match starter-25-blocks.json audit-trail entry', () => {
  const block = readCatalogAuditTrail();
  assert.deepEqual([...AUDIT_CAPABILITIES], [...block.capabilities]);
  assert.deepEqual([...AUDIT_EMITTED_TOPICS], [...block.edgBindings.emits]);
  assert.deepEqual([...AUDIT_CONSUMED_TOPICS], [...block.edgBindings.consumes]);
  assert.equal(block.twinFixture.path, 'twins/audit-trail/fixture.json');
  assert.equal(block.twinFixture.syntheticOnly, true);
  assert.equal(GENESIS_HASH, '0'.repeat(64));
  assert.equal(REDACTED_VALUE, '[REDACTED]');
  assert.equal(AUDIT_LIMITS.defaultQueryLimit <= AUDIT_LIMITS.maxQueryLimit, true);
});

test('canonicalJson sorts keys deterministically and rejects invalid values', () => {
  assert.equal(canonicalJson({ b: 1, a: { z: true, y: null, skip: undefined } }), '{"a":{"y":null,"z":true},"b":1}');
  assert.equal(canonicalJson([2, undefined, 1]), '[2,null,1]');
  assert.throws(() => canonicalJson({ bad: Number.NaN }), isCode('BAD_INPUT'));
  assert.throws(() => canonicalJson({ bad: Number.POSITIVE_INFINITY }), isCode('BAD_INPUT'));
  assert.throws(() => canonicalJson({ bad: 12n }), isCode('BAD_INPUT'));
  const cycle: Record<string, unknown> = {};
  cycle['self'] = cycle;
  assert.throws(() => canonicalJson(cycle), isCode('BAD_INPUT'));
});

test('redactPayload scrubs sensitive keys, nested arrays, and credential-shaped strings', () => {
  const fakeAwsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
  const rawInput: Record<string, unknown> = {
    note: `leaked ${fakeAwsKey}`,
    password: 'synthetic-password-value',
    token: 'synthetic-token-value',
    secret: 'synthetic-secret-value',
    authorization: 'Bearer synthetic-auth-header',
    apiKey: 'synthetic-api-key',
    ssn: '000-00-0000',
    cardNumber: '4111-1111-1111-1111',
    safeCount: 42,
    nested: {
      'X-Api-Key': 'nested-key-value',
      client_secret: 'nested-secret',
      tokenCount: 7,
      items: [{ accessToken: 'item-tok', label: 'kept' }],
    },
  };
  const result = redactPayload(rawInput);
  assert.equal(rawInput['password'], 'synthetic-password-value');
  assert.equal(result.payload['password'], REDACTED_VALUE);
  assert.equal(result.payload['token'], REDACTED_VALUE);
  assert.equal(result.payload['secret'], REDACTED_VALUE);
  assert.equal(result.payload['authorization'], REDACTED_VALUE);
  assert.equal(result.payload['apiKey'], REDACTED_VALUE);
  assert.equal(result.payload['ssn'], REDACTED_VALUE);
  assert.equal(result.payload['cardNumber'], REDACTED_VALUE);
  assert.equal(result.payload['note'], REDACTED_VALUE);
  assert.equal(result.payload['safeCount'], 42);
  assert.deepEqual(result.payload['nested'], {
    'X-Api-Key': REDACTED_VALUE,
    client_secret: REDACTED_VALUE,
    items: [{ accessToken: REDACTED_VALUE, label: 'kept' }],
    tokenCount: 7,
  });
  assert.deepEqual(result.redactedFields, [
    'apiKey',
    'authorization',
    'cardNumber',
    'nested.X-Api-Key',
    'nested.client_secret',
    'nested.items[0].accessToken',
    'note',
    'password',
    'secret',
    'ssn',
    'token',
  ]);
});

test('twin mode enforces capability RBAC matching audit-trail.capabilities', async () => {
  const mode: AdapterMode = 'twin';
  const cfg: AuditTrailConfig = { mode };
  const port: AuditTrailPort = createAuditTrailAdapter(cfg);
  await port.appendEvent(makeSampleInput());

  await assert.rejects(() => port.queryEvents(NOBODY), isCode('DENIED'));
  await assert.rejects(() => port.queryEvents(EXPORTER), isCode('DENIED'));
  await assert.rejects(() => port.verifyChain(NOBODY), isCode('DENIED'));
  await assert.rejects(() => port.verifyChain(EXPORTER), isCode('DENIED'));
  await assert.rejects(() => port.exportNdjson(NOBODY), isCode('DENIED'));
  await assert.rejects(() => port.exportNdjson(READER), isCode('DENIED'));

  assert.equal((await port.queryEvents(READER)).length, 1);
  assert.equal((await port.verifyChain(READER)).ok, true);
  assert.equal((await port.exportNdjson(EXPORTER)).count, 1);
});

test('appendEvent chains SHA-256 hashes monotonically, redacts before hashing, and emits audit.chain.sealed', async () => {
  const outbox: AuditOutboxEvent[] = [];
  const twin = createAuditTrailTwin({ onOutboxEvent: (ev) => outbox.push(ev) });

  const firstPayload: Record<string, unknown> = { password: 'secret-value-alpha', scope: 'read' };
  const rec1 = await twin.appendEvent(makeSampleInput({ idempotencyKey: 'idem-chain-1', payload: firstPayload }));
  firstPayload['scope'] = 'mutated-after-append';

  const rec2 = await twin.appendEvent(makeSampleInput({
    idempotencyKey: 'idem-chain-2',
    actorId: 'seat-ops-02',
    action: 'approval.request.approved',
    resourceType: 'approval_request',
    resourceId: 'apr-01',
    occurredAt: '2026-12-10T09:01:00Z',
    payload: { ssn: '000-00-0001', decision: 'approved' },
  }));

  assert.equal(rec1.sequence, 1);
  assert.equal(rec1.id, 'aud-000001');
  assert.equal(rec1.prevHash, GENESIS_HASH);
  assert.equal(rec1.payload['password'], REDACTED_VALUE);
  assert.equal(rec1.payload['scope'], 'read');
  assert.deepEqual(rec1.redactedFields, ['password']);

  assert.equal(rec2.sequence, 2);
  assert.equal(rec2.id, 'aud-000002');
  assert.equal(rec2.prevHash, rec1.entryHash);
  assert.equal(rec2.payload['ssn'], REDACTED_VALUE);
  assert.deepEqual(rec2.redactedFields, ['ssn']);

  const twinAlt = createAuditTrailTwin();
  const rec1Alt = await twinAlt.appendEvent(makeSampleInput({
    idempotencyKey: 'idem-chain-1',
    payload: { password: 'secret-value-beta', scope: 'read' },
  }));
  assert.equal(rec1Alt.entryHash, rec1.entryHash);

  const body1: AuditRecordBody = {
    sequence: rec1.sequence,
    id: rec1.id,
    idempotencyKey: rec1.idempotencyKey,
    actorId: rec1.actorId,
    action: rec1.action,
    resourceType: rec1.resourceType,
    resourceId: rec1.resourceId,
    occurredAt: rec1.occurredAt,
    payload: rec1.payload,
    redactedFields: rec1.redactedFields,
    prevHash: rec1.prevHash,
  };
  assert.equal(rec1.entryHash, computeEntryHash(body1));

  assert.equal(outbox.length, 2);
  assert.deepEqual(outbox[0], {
    topic: 'audit.chain.sealed',
    idempotencyKey: 'idem-chain-1',
    payload: {
      sequence: 1,
      auditRecordId: 'aud-000001',
      action: 'rbac.grant.changed',
      resourceType: 'role_grant',
      resourceId: 'grant-01',
      prevHash: GENESIS_HASH,
      entryHash: rec1.entryHash,
      redactedCount: 1,
    },
  });
  assert.equal(JSON.stringify(outbox).includes('secret-value-alpha'), false);
  assert.equal(JSON.stringify(outbox).includes('000-00-0001'), false);

  const verified: ChainVerificationResult = await twin.verifyChain(READER);
  assert.deepEqual(verified, { ok: true, checked: 2 });
});

test('idempotency replays return existing record without duplicate outbox event; conflicts fail closed', async () => {
  const outbox: AuditOutboxEvent[] = [];
  let tick = 0;
  const twin = createAuditTrailTwin({
    now: () => {
      tick += 1;
      return `2026-12-10T10:00:0${tick}Z`;
    },
    onOutboxEvent: (ev) => outbox.push(ev),
  });

  const input: AppendAuditEventInput = {
    idempotencyKey: 'idem-replay-1',
    actorId: 'seat-owner-01',
    action: 'deploy.release.applied',
    resourceType: 'release',
    resourceId: 'rel-99',
    payload: { version: '1.2.3' },
  };
  const first = await twin.appendEvent(input);
  const replay = await twin.appendEvent(input);
  assert.deepEqual(replay, first);
  assert.equal(outbox.length, 1);

  await assert.rejects(
    () => twin.appendEvent({ ...input, payload: { version: '1.2.4' } }),
    isCode('IDEMPOTENCY_CONFLICT'),
  );
  await assert.rejects(
    () => twin.appendEvent({ ...input, actorId: 'seat-other' }),
    isCode('IDEMPOTENCY_CONFLICT'),
  );
  assert.equal((await twin.queryEvents(READER)).length, 1);
});

test('ingestDomainEvent maps consumed and arbitrary domain topics cleanly', async () => {
  const twin = createAuditTrailTwin();
  const env: DomainEventEnvelope = {
    topic: AUDIT_CONSUMED_TOPICS[3],
    idempotencyKey: 'idem-evt-ledger-1',
    payload: { entryId: 'je-42', amountMinor: '5000', currency: 'USD', apiKey: 'must-redact' },
    occurredAt: '2026-12-10T11:00:00Z',
  };
  const rec = await ingestDomainEvent(twin, env);
  assert.equal(rec.action, 'ledger.entry.posted');
  assert.equal(rec.actorId, 'system');
  assert.equal(rec.resourceType, 'ledger');
  assert.equal(rec.resourceId, 'je-42');
  assert.equal(rec.payload['apiKey'], REDACTED_VALUE);

  const custom = await ingestDomainEvent(twin, {
    topic: 'custom.widget.archived',
    idempotencyKey: 'idem-evt-custom-1',
    actorId: 'seat-ops-01',
    payload: { widgetId: 'w-9' },
  });
  assert.equal(custom.sequence, 2);
  assert.equal(custom.action, 'custom.widget.archived');
  assert.equal(custom.resourceId, 'idem-evt-custom-1');
  assert.equal((await twin.verifyChain(READER)).checked, 2);
});

test('verifyAuditChain detects tampered payloads, deleted rows, altered hashes, and blocks appending to broken chains', async () => {
  assert.deepEqual(verifyAuditChain([]), { ok: true, checked: 0 });
  const twin = createAuditTrailTwin();
  await twin.appendEvent(makeSampleInput({ idempotencyKey: 't-1', occurredAt: '2026-12-10T08:00:00Z' }));
  await twin.appendEvent(makeSampleInput({ idempotencyKey: 't-2', occurredAt: '2026-12-10T08:01:00Z', resourceId: 'grant-02' }));
  await twin.appendEvent(makeSampleInput({ idempotencyKey: 't-3', occurredAt: '2026-12-10T08:02:00Z', resourceId: 'grant-03' }));
  const valid = await twin.queryEvents(READER);
  assert.deepEqual(verifyAuditChain(valid), { ok: true, checked: 3 });

  const [r1, r2, r3] = valid;
  assert.ok(r1 && r2 && r3);

  const tamperedPayload = [r1, { ...r2, payload: { ...r2.payload, capability: 'audit.export' } }, r3];
  const payloadCheck = verifyAuditChain(tamperedPayload);
  assert.equal(payloadCheck.ok, false);
  assert.equal(payloadCheck.brokenAtSequence, 2);
  assert.match(payloadCheck.reason ?? '', /entryHash mismatch/);

  const deletedMiddle = [r1, r3];
  const deleteCheck = verifyAuditChain(deletedMiddle);
  assert.equal(deleteCheck.ok, false);
  assert.equal(deleteCheck.brokenAtSequence, 3);
  assert.match(deleteCheck.reason ?? '', /expected sequence 2/);

  const deletedFirst = [r2, r3];
  const firstCheck = verifyAuditChain(deletedFirst);
  assert.equal(firstCheck.ok, false);
  assert.equal(firstCheck.brokenAtSequence, 2);

  const alteredPrevHash = [r1, { ...r2, prevHash: 'f'.repeat(64) }, r3];
  const prevCheck = verifyAuditChain(alteredPrevHash);
  assert.equal(prevCheck.ok, false);
  assert.equal(prevCheck.brokenAtSequence, 2);
  assert.match(prevCheck.reason ?? '', /prevHash mismatch/);

  const badDigest = [r1, { ...r2, entryHash: 'NOT-HEX' }, r3];
  const digestCheck = verifyAuditChain(badDigest);
  assert.equal(digestCheck.ok, false);
  assert.equal(digestCheck.brokenAtSequence, 2);

  const brokenTwin = createAuditTrailTwin({ seedRecords: tamperedPayload });
  assert.equal((await brokenTwin.verifyChain(READER)).ok, false);
  await assert.rejects(
    () => brokenTwin.appendEvent(makeSampleInput({ idempotencyKey: 't-4', occurredAt: '2026-12-10T08:03:00Z' })),
    isCode('CHAIN_BROKEN'),
  );
});

test('queryEvents filters accurately, paginates with afterSequence, and validates bounds', async () => {
  const twin = createAuditTrailTwin();
  const rows: AppendAuditEventInput[] = [
    makeSampleInput({
      idempotencyKey: 'q-1', actorId: 'a1', action: 'rbac.grant.changed', resourceType: 'role_grant', resourceId: 'g-1',
      occurredAt: '2026-12-10T08:00:00Z',
    }),
    makeSampleInput({
      idempotencyKey: 'q-2', actorId: 'a2', action: 'approval.request.approved', resourceType: 'approval_request', resourceId: 'ap-1',
      occurredAt: '2026-12-10T08:05:00Z',
    }),
    makeSampleInput({
      idempotencyKey: 'q-3', actorId: 'a1', action: 'rbac.grant.changed', resourceType: 'role_grant', resourceId: 'g-2',
      occurredAt: '2026-12-10T08:10:00Z',
    }),
    makeSampleInput({
      idempotencyKey: 'q-4', actorId: 'a1', action: 'deploy.release.applied', resourceType: 'release', resourceId: 'rel-1',
      occurredAt: '2026-12-10T08:15:00Z',
    }),
  ];
  for (const row of rows) await twin.appendEvent(row);

  const byActorAndAction: AuditQuery = { actorId: 'a1', action: 'rbac.grant.changed' };
  assert.deepEqual((await twin.queryEvents(READER, byActorAndAction)).map((r) => r.idempotencyKey), ['q-1', 'q-3']);
  assert.deepEqual((await twin.queryEvents(READER, { resourceType: 'role_grant', resourceId: 'g-2' })).map((r) => r.sequence), [3]);
  assert.deepEqual(
    (await twin.queryEvents(READER, { since: '2026-12-10T08:05:00Z', until: '2026-12-10T08:10:00Z' })).map((r) => r.sequence),
    [2, 3],
  );

  const page1 = await twin.queryEvents(READER, { limit: 2 });
  assert.deepEqual(page1.map((r) => r.sequence), [1, 2]);
  const page2 = await twin.queryEvents(READER, { afterSequence: 2, limit: 2 });
  assert.deepEqual(page2.map((r) => r.sequence), [3, 4]);

  await assert.rejects(() => twin.queryEvents(READER, { limit: 0 }), isCode('BAD_INPUT'));
  await assert.rejects(() => twin.queryEvents(READER, { limit: AUDIT_LIMITS.maxQueryLimit + 1 }), isCode('BAD_INPUT'));
  await assert.rejects(() => twin.queryEvents(READER, { limit: 1.5 }), isCode('BAD_INPUT'));
  await assert.rejects(() => twin.queryEvents(READER, { since: 'not-a-date' }), isCode('BAD_INPUT'));
  await assert.rejects(
    () => twin.queryEvents(READER, { since: '2026-12-10T09:00:00Z', until: '2026-12-10T08:00:00Z' }),
    isCode('BAD_INPUT'),
  );
  await assert.rejects(() => twin.queryEvents(READER, { afterSequence: -1 }), isCode('BAD_INPUT'));
});

test('exportNdjson emits deterministic NDJSON with verifiable header digest', async () => {
  const twin = createAuditTrailTwin();
  const emptyExport: AuditNdjsonExport = await twin.exportNdjson(EXPORTER);
  assert.equal(emptyExport.count, 0);
  assert.equal(emptyExport.firstSequence, null);
  assert.equal(emptyExport.lastSequence, null);
  assert.equal(emptyExport.headHash, GENESIS_HASH);
  assert.equal(emptyExport.digest, sha256Hex(''));

  const r1 = await twin.appendEvent(makeSampleInput({ idempotencyKey: 'e-1', payload: { token: 'drop-me', k: 1 } }));
  const r2 = await twin.appendEvent(makeSampleInput({
    idempotencyKey: 'e-2', occurredAt: '2026-12-10T09:02:00Z', resourceId: 'grant-02', payload: { k: 2 },
  }));

  const expA = await twin.exportNdjson(AUDITOR);
  const expB = await twin.exportNdjson(EXPORTER);
  assert.equal(expA.ndjson, expB.ndjson);
  assert.equal(expA.count, 2);
  assert.equal(expA.firstSequence, r1.sequence);
  assert.equal(expA.lastSequence, r2.sequence);
  assert.equal(expA.headHash, r2.entryHash);
  assert.equal(expA.ndjson.includes('drop-me'), false);

  const firstNl = expA.ndjson.indexOf('\n');
  assert.ok(firstNl > 0);
  const header = JSON.parse(expA.ndjson.slice(0, firstNl)) as Record<string, unknown>;
  const body = expA.ndjson.slice(firstNl + 1);
  assert.equal(header['schema'], 'siso.audit-export/1');
  assert.equal(header['digest'], sha256Hex(body));
  assert.equal(header['digest'], expA.digest);
  assert.equal(body.trim().split('\n').length, 2);
});

test('twins/audit-trail/fixture.json is valid synthetic seed data and extends cleanly', async () => {
  const fixture = readFixture();
  assert.equal(fixture.schema, 'siso.twin-fixture/1');
  assert.equal(fixture.block, 'audit-trail');
  assert.equal(fixture.syntheticOnly, true);
  assert.equal(fixture.fidelity, 'pure-model');
  assert.equal(fixture.genesisHash, GENESIS_HASH);
  assert.equal(fixture.records.length, 4);
  assert.deepEqual(fixture.records.map((r) => r.action), [...AUDIT_CONSUMED_TOPICS]);
  assert.deepEqual(verifyAuditChain(fixture.records), { ok: true, checked: 4 });

  const twin = createAuditTrailTwin({ seedRecords: fixture.records });
  assert.deepEqual(await twin.verifyChain(READER), { ok: true, checked: 4 });
  const fifth = await twin.appendEvent(makeSampleInput({
    idempotencyKey: 'seed-audit-0005',
    occurredAt: '2026-12-10T08:04:00Z',
    resourceId: 'grant-demo-05',
  }));
  assert.equal(fifth.sequence, 5);
  assert.equal(fifth.prevHash, fixture.records[3]?.entryHash);
  assert.deepEqual(await twin.verifyChain(READER), { ok: true, checked: 5 });
});

test('live mode validates config, enforces RBAC before fetch, redacts wire body, and handles errors/timeouts', async (t) => {
  assert.throws(() => createAuditTrailAdapter({ mode: 'live' }), isCode('MISCONFIGURED'));
  assert.throws(() => createAuditTrailAdapter({ mode: 'live', liveBaseUrl: 'not-a-url' }), isCode('MISCONFIGURED'));
  assert.throws(
    () => createAuditTrailAdapter({ mode: 'live', liveBaseUrl: ['http', '://audit.example.invalid'].join('') }),
    isCode('MISCONFIGURED'),
  );
  assert.throws(
    () => createAuditTrailAdapter({ mode: 'live', liveBaseUrl: 'https://audit.example.invalid', requestTimeoutMs: 0 }),
    isCode('MISCONFIGURED'),
  );

  const envKey = 'SISO_AUDIT_TEST_TOKEN';
  const prevEnv = process.env[envKey];
  process.env[envKey] = 'test-bearer-value';
  t.after(() => {
    if (prevEnv === undefined) delete process.env[envKey];
    else process.env[envKey] = prevEnv;
  });

  const fixture = readFixture();
  const sampleRec = fixture.records[0];
  assert.ok(sampleRec);
  const validExport = await createAuditTrailTwin({ seedRecords: fixture.records }).exportNdjson(EXPORTER);

  let mode: 'ok-201' | 'ok-200' | 'conflict' | 'server-error' | 'timeout' | 'abort' | 'bad-digest' = 'ok-201';
  const seenRequests: Array<{ readonly url: string; readonly method: string; readonly auth: string | null; readonly body: string }> = [];

  const fetchMock = t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const reqHeaders = new Headers(init?.headers);
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    seenRequests.push({ url, method: init?.method ?? 'GET', auth: reqHeaders.get('authorization'), body: bodyText });
    assert.ok(init?.signal instanceof AbortSignal, 'every live fetch must include an AbortSignal timeout');

    if (mode === 'timeout') {
      const err = new Error('timed out');
      err.name = 'TimeoutError';
      throw err;
    }
    if (mode === 'abort') {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    if (mode === 'conflict') return new Response('conflict', { status: 409 });
    if (mode === 'server-error') return new Response('boom', { status: 500 });
    if (url.includes('/api/v1/audit/events') && init?.method === 'POST') {
      return new Response(JSON.stringify(sampleRec), { status: mode === 'ok-200' ? 200 : 201 });
    }
    if (url.includes('/api/v1/audit/events')) {
      return new Response(JSON.stringify({ events: [sampleRec] }), { status: 200 });
    }
    if (url.includes('/api/v1/audit/verify')) {
      return new Response(JSON.stringify({ ok: true, checked: 4 }), { status: 200 });
    }
    if (url.includes('/api/v1/audit/export')) {
      const text = mode === 'bad-digest' ? `${validExport.ndjson}{"tampered":true}\n` : validExport.ndjson;
      return new Response(text, { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
    }
    return new Response('missing', { status: 404 });
  });

  const outbox: AuditOutboxEvent[] = [];
  const live = createAuditTrailAdapter({
    mode: 'live',
    liveBaseUrl: 'https://audit.example.invalid/',
    apiTokenEnv: envKey,
    requestTimeoutMs: 2_500,
    onOutboxEvent: (ev) => outbox.push(ev),
  });

  await assert.rejects(() => live.queryEvents(NOBODY), isCode('DENIED'));
  await assert.rejects(() => live.verifyChain(EXPORTER), isCode('DENIED'));
  await assert.rejects(() => live.exportNdjson(READER), isCode('DENIED'));
  assert.equal(fetchMock.mock.callCount(), 0);

  const appended = await live.appendEvent(makeSampleInput({ payload: { password: 'never-sent-on-wire', ok: true } }));
  assert.equal(appended.id, sampleRec.id);
  assert.equal(outbox.length, 1);
  assert.equal(seenRequests[0]?.auth, 'Bearer test-bearer-value');
  assert.equal(seenRequests[0]?.body.includes('never-sent-on-wire'), false);

  mode = 'ok-200';
  await live.appendEvent(makeSampleInput());
  assert.equal(outbox.length, 1, 'HTTP 200 replay must not emit a duplicate outbox event');

  mode = 'ok-201';
  assert.equal((await live.queryEvents(READER, { actorId: 'seat-owner-01', limit: 10 })).length, 1);
  assert.match(seenRequests[2]?.url ?? '', /actorId=seat-owner-01&limit=10/);
  assert.deepEqual(await live.verifyChain(READER), { ok: true, checked: 4 });
  assert.equal((await live.exportNdjson(EXPORTER, { afterSequence: 0 })).count, 4);

  mode = 'bad-digest';
  await assert.rejects(() => live.exportNdjson(EXPORTER), isCode('INTEGRITY'));
  mode = 'conflict';
  await assert.rejects(() => live.appendEvent(makeSampleInput()), isCode('IDEMPOTENCY_CONFLICT'));
  mode = 'server-error';
  await assert.rejects(() => live.queryEvents(READER), isCode('UPSTREAM'));
  mode = 'timeout';
  await assert.rejects(() => live.verifyChain(READER), isCode('TIMEOUT'));
  mode = 'abort';
  await assert.rejects(() => live.exportNdjson(EXPORTER), isCode('TIMEOUT'));
});
