import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  STAFF_SSO_BLOCK_ID,
  STAFF_SSO_CAPABILITIES,
  STAFF_SSO_DEFAULT_FIXTURE_PATH,
  STAFF_SSO_DEFAULT_TIMEOUT_MS,
  STAFF_SSO_UPSTREAM_OSS,
  StaffSsoAdapterError,
  createStaffSsoAdapter,
  createStaffSsoTwin,
  loadStaffSsoTwinFixture,
  type StaffSsoOutboxEvent,
  type StaffSsoTwinFixture,
} from './staff-sso-adapter.ts';

const READER = { seatId: 'actor-read', capabilities: ['seats.read'] };
const PROVISIONER = { seatId: 'actor-prov', capabilities: ['seats.read', 'seats.provision'] };
const REVOKER = { seatId: 'actor-rev', capabilities: ['seats.read', 'seats.revoke'] };
const ADMIN = { seatId: 'actor-all', capabilities: [...STAFF_SSO_CAPABILITIES] };
const NONE = { seatId: 'actor-none', capabilities: [] as readonly string[] };
const FIXED_NOW = Date.parse('2026-12-25T12:00:00Z');

const isErr = (code: string, status: number | null = null, msg?: RegExp) => (e: unknown): boolean => (
  e instanceof StaffSsoAdapterError
  && e.name === 'StaffSsoAdapterError'
  && e.code === code
  && (status === null || e.status === status)
  && (msg === undefined || msg.test(e.message))
);

const urlOf = (input: string | URL | Request): string => {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
};

const jsonRes = (body: unknown, status = 200): Response => (
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
);

function makeTempFixture(t: test.TestContext, data: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'staff-sso-fix-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'fixture.json');
  writeFileSync(file, JSON.stringify(data), 'utf8');
  return file;
}

const wireUser = (over: Record<string, unknown> = {}) => ({
  pk: 201,
  username: 'seat-live-01',
  email: 'live-01@example.com',
  name: 'Live One',
  is_active: true,
  groups: ['siso-staff', 'ops'],
  attributes: { role: 'ops' },
  date_joined: '2026-12-20T10:00:00Z',
  last_updated: '2026-12-20T10:00:00Z',
  ...over,
});

const wireSess = (over: Record<string, unknown> = {}) => ({
  uuid: 'sess-live-01',
  user: 'seat-live-01',
  is_active: true,
  created: '2026-12-24T08:00:00Z',
  expires: '2026-12-26T08:00:00Z',
  revoked_at: null,
  ...over,
});

test('exports, default fixture load, and synthetic-only fixture validation', (t) => {
  assert.equal(STAFF_SSO_BLOCK_ID, 'staff-sso');
  assert.equal(STAFF_SSO_UPSTREAM_OSS, 'goauthentik/authentik');
  assert.equal(STAFF_SSO_DEFAULT_TIMEOUT_MS, 5_000);
  assert.deepEqual(STAFF_SSO_CAPABILITIES, ['seats.read', 'seats.provision', 'seats.revoke']);
  assert.ok(STAFF_SSO_DEFAULT_FIXTURE_PATH.endsWith('twins/staff-sso/fixture.json'));

  const fix = loadStaffSsoTwinFixture();
  assert.equal(fix.schema, 'siso.twin-fixture/1');
  assert.equal(fix.block, 'staff-sso');
  assert.equal(fix.syntheticOnly, true);
  assert.equal(fix.upstreamOss, 'goauthentik/authentik');
  assert.equal(fix.seats.length, 3);
  assert.equal(fix.sessions.length, 2);
  assert.ok(fix.seats.every((s) => s.email.endsWith('@example.com')));
  assert.deepEqual(fix.seats[0]?.groups, ['ops-lead', 'siso-staff']);

  const badCases: Array<{ readonly data: unknown; readonly msg: RegExp }> = [
    { data: [], msg: /JSON object/ },
    { data: { ...fix, schema: 'wrong' }, msg: /schema/ },
    { data: { ...fix, block: 'crm' }, msg: /block/ },
    { data: { ...fix, syntheticOnly: false }, msg: /syntheticOnly/ },
    { data: { ...fix, upstreamOss: 'other/repo' }, msg: /upstreamOss/ },
    { data: { ...fix, seats: [] }, msg: /seats must be a non-empty array/ },
    { data: { ...fix, sessions: 'nope' }, msg: /sessions must be an array/ },
    { data: { ...fix, generatedAt: '' }, msg: /generatedAt/ },
    { data: { ...fix, seats: ['bad'] }, msg: /seats\[0\] must be an object/ },
    { data: { ...fix, seats: [{ ...fix.seats[0], email: 'user@example.org' }] }, msg: /@example\.com/ },
    { data: { ...fix, seats: [{ ...fix.seats[0], email: 'not-an-email' }] }, msg: /@example\.com/ },
    { data: { ...fix, seats: [{ ...fix.seats[0], status: 'paused' }] }, msg: /status/ },
    { data: { ...fix, seats: [{ ...fix.seats[0], groups: 'bad' }] }, msg: /groups must be an array/ },
    { data: { ...fix, seats: [{ ...fix.seats[0], groups: [''] }] }, msg: /groups entries/ },
    { data: { ...fix, seats: [{ ...fix.seats[0], revokedAt: 42 }] }, msg: /revokedAt/ },
    { data: { ...fix, seats: [fix.seats[0], fix.seats[0]] }, msg: /duplicate seatId/ },
    { data: { ...fix, sessions: ['bad'] }, msg: /sessions\[0\] must be an object/ },
    { data: { ...fix, sessions: [{ ...fix.sessions[0], seatId: 'missing' }] }, msg: /does not match/ },
    { data: { ...fix, sessions: [{ ...fix.sessions[0], status: 'idle' }] }, msg: /status/ },
    { data: { ...fix, sessions: [fix.sessions[0], fix.sessions[0]] }, msg: /duplicate sessionId/ },
  ];
  for (const c of badCases) {
    const file = makeTempFixture(t, c.data);
    assert.throws(() => loadStaffSsoTwinFixture(file), (e: unknown) => (
      e instanceof StaffSsoAdapterError && e.code === 'INVALID_FIXTURE' && c.msg.test(e.message)
    ));
  }
});

test('twin mode: RBAC, CRUD, validation, cloning, and idempotency replay/conflict', async () => {
  const events: StaffSsoOutboxEvent[] = [];
  const twin = createStaffSsoTwin({ now: () => FIXED_NOW, onOutboxEvent: (ev) => events.push(ev) });

  await assert.rejects(() => twin.listSeats(NONE), isErr('DENIED'));
  await assert.rejects(() => twin.getSeat(NONE, 'seat-sso-01'), isErr('DENIED'));
  await assert.rejects(() => twin.listSessions(NONE), isErr('DENIED'));
  await assert.rejects(() => twin.verifySession(NONE, 'sess-sso-01'), isErr('DENIED'));
  await assert.rejects(
    () => twin.provisionSeat(READER, { seatId: 'seat-x', email: 'x@example.com', displayName: 'X', role: 'r' }, 'k1'),
    isErr('DENIED'),
  );
  await assert.rejects(() => twin.revokeSeat(PROVISIONER, 'seat-sso-01', 'bye', 'k2'), isErr('DENIED'));

  const seats = await twin.listSeats(READER);
  assert.deepEqual(seats.map((s) => s.seatId), ['seat-sso-01', 'seat-sso-02', 'seat-sso-03']);
  assert.equal((await twin.getSeat(READER, 'seat-sso-02')).email, 'desk-agent@example.com');
  await assert.rejects(() => twin.getSeat(READER, 'seat-none'), isErr('NOT_FOUND'));
  await assert.rejects(() => twin.getSeat(READER, ' '), isErr('BAD_INPUT', null, /seatId/));

  const s01Sessions = await twin.listSessions(READER, 'seat-sso-01');
  assert.deepEqual(s01Sessions.map((s) => s.sessionId), ['sess-sso-01']);
  const firstSess = s01Sessions[0];
  assert.ok(firstSess !== undefined);
  (firstSess as { status: string }).status = 'revoked';
  assert.equal((await twin.listSessions(READER, 'seat-sso-01'))[0]?.status, 'active', 'listSessions must clone');
  const allSessions = await twin.listSessions(READER);
  assert.deepEqual(allSessions.map((s) => s.sessionId), ['sess-sso-01', 'sess-sso-02']);

  await assert.rejects(
    () => twin.provisionSeat(PROVISIONER, { seatId: 'bad id!', email: 'a@example.com', displayName: 'A', role: 'r' }, 'k-bad'),
    isErr('BAD_INPUT', null, /seatId/),
  );
  await assert.rejects(
    () => twin.provisionSeat(PROVISIONER, { seatId: 'seat-a', email: 'bad', displayName: 'A', role: 'r' }, 'k-bad'),
    isErr('BAD_INPUT', null, /email/),
  );
  await assert.rejects(
    () => twin.provisionSeat(PROVISIONER, { seatId: 'seat-a', email: ' ', displayName: 'A', role: 'r' }, 'k-bad'),
    isErr('BAD_INPUT', null, /email/),
  );
  await assert.rejects(
    () => twin.provisionSeat(PROVISIONER, { seatId: 'seat-a', email: 'a@example.com', displayName: ' ', role: 'r' }, 'k-bad'),
    isErr('BAD_INPUT', null, /displayName/),
  );
  await assert.rejects(
    () => twin.provisionSeat(PROVISIONER, { seatId: 'seat-a', email: 'a@example.com', displayName: 'A', role: ' ' }, 'k-bad'),
    isErr('BAD_INPUT', null, /role/),
  );
  await assert.rejects(
    () => twin.provisionSeat(PROVISIONER, { seatId: 'seat-a', email: 'a@example.com', displayName: 'A', role: 'r', groups: [''] }, 'k-bad'),
    isErr('BAD_INPUT', null, /group/),
  );
  await assert.rejects(
    () => twin.provisionSeat(PROVISIONER, { seatId: 'seat-a', email: 'a@example.com', displayName: 'A', role: 'r' }, ' '),
    isErr('BAD_INPUT', null, /idempotencyKey/),
  );
  await assert.rejects(() => twin.revokeSeat(REVOKER, ' ', 'bye', 'k-bad'), isErr('BAD_INPUT', null, /seatId/));
  await assert.rejects(() => twin.revokeSeat(REVOKER, 'seat-sso-01', '   ', 'k-bad'), isErr('BAD_INPUT', null, /reason/));
  await assert.rejects(() => twin.revokeSeat(REVOKER, 'seat-sso-01', 'bye', ' '), isErr('BAD_INPUT', null, /idempotencyKey/));
  await assert.rejects(() => twin.verifySession(READER, ' '), isErr('BAD_INPUT', null, /sessionId/));

  const created = await twin.provisionSeat(
    PROVISIONER,
    { seatId: 'seat-sso-04', email: 'NEW-USER@Example.com', displayName: 'Dev Example', role: 'ops', groups: ['z', 'a', 'z'] },
    'prov-k1',
  );
  assert.equal(created.email, 'new-user@example.com');
  assert.deepEqual(created.groups, ['a', 'z']);
  assert.equal(created.status, 'active');
  assert.equal(created.upstreamUserId, '104');
  assert.equal(created.createdAt, '2026-12-25T12:00:00.000Z');
  assert.equal(created.revokedAt, null);
  assert.deepEqual(await twin.getSeat(READER, 'seat-sso-04'), created);

  const replayed = await twin.provisionSeat(
    PROVISIONER,
    { seatId: 'seat-sso-04', email: 'new-user@example.com', displayName: 'Dev Example', role: 'ops', groups: ['a', 'z'] },
    'prov-k1',
  );
  assert.deepEqual(replayed, created);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    topic: 'auth.seat.provisioned',
    idempotencyKey: 'prov-k1',
    payload: { seatId: 'seat-sso-04', email: 'new-user@example.com', role: 'ops', groups: ['a', 'z'] },
  });

  await assert.rejects(
    () => twin.provisionSeat(
      PROVISIONER,
      { seatId: 'seat-sso-04', email: 'other@example.com', displayName: 'Dev Example', role: 'ops' },
      'prov-k1',
    ),
    isErr('IDEMPOTENCY_CONFLICT'),
  );
  await assert.rejects(
    () => twin.provisionSeat(
      PROVISIONER,
      { seatId: 'seat-sso-04', email: 'new-user@example.com', displayName: 'Dev Example', role: 'ops' },
      'prov-k2',
    ),
    isErr('CONFLICT'),
  );
});

test('twin mode: single-step revoke kills all active sessions and verifySession checks every state', async () => {
  const base = loadStaffSsoTwinFixture();
  const fixture: StaffSsoTwinFixture = {
    ...base,
    sessions: [
      {
        sessionId: 'sess-z',
        seatId: 'seat-sso-01',
        status: 'active',
        issuedAt: '2026-12-25T01:00:00Z',
        expiresAt: '2026-12-26T01:00:00Z',
        revokedAt: null,
      },
      {
        sessionId: 'sess-a',
        seatId: 'seat-sso-01',
        status: 'active',
        issuedAt: '2026-12-25T02:00:00Z',
        expiresAt: '2026-12-26T02:00:00Z',
        revokedAt: null,
      },
      {
        sessionId: 'sess-already-rev',
        seatId: 'seat-sso-01',
        status: 'revoked',
        issuedAt: '2026-12-20T01:00:00Z',
        expiresAt: '2026-12-26T01:00:00Z',
        revokedAt: '2026-12-21T01:00:00Z',
      },
      {
        sessionId: 'sess-expired',
        seatId: 'seat-sso-02',
        status: 'active',
        issuedAt: '2026-12-20T01:00:00Z',
        expiresAt: '2026-12-25T12:00:00Z',
        revokedAt: null,
      },
      {
        sessionId: 'sess-rev-seat',
        seatId: 'seat-sso-03',
        status: 'active',
        issuedAt: '2026-12-24T01:00:00Z',
        expiresAt: '2026-12-26T01:00:00Z',
        revokedAt: null,
      },
    ],
  };
  const events: StaffSsoOutboxEvent[] = [];
  const twin = createStaffSsoAdapter({ mode: 'twin', fixture, now: () => FIXED_NOW, onOutboxEvent: (ev) => events.push(ev) });

  assert.deepEqual((await twin.verifySession(READER, 'sess-missing')), {
    valid: false, reason: 'not_found', session: null, seat: null,
  });
  const ok = await twin.verifySession(READER, 'sess-a');
  assert.equal(ok.valid, true);
  assert.equal(ok.reason, 'active');
  assert.equal((await twin.verifySession(READER, 'sess-already-rev')).reason, 'session_revoked');
  assert.equal((await twin.verifySession(READER, 'sess-expired')).reason, 'session_expired');
  assert.equal((await twin.verifySession(READER, 'sess-rev-seat')).reason, 'seat_revoked');

  await assert.rejects(() => twin.revokeSeat(REVOKER, 'seat-missing', 'cleanup', 'rev-miss'), isErr('NOT_FOUND'));

  const revoked = await twin.revokeSeat(REVOKER, 'seat-sso-01', 'offboarded', 'rev-k1');
  assert.equal(revoked.seat.status, 'revoked');
  assert.deepEqual(revoked.seat.groups, []);
  assert.equal(revoked.seat.revokedReason, 'offboarded');
  assert.equal(revoked.seat.revokedAt, '2026-12-25T12:00:00.000Z');
  assert.deepEqual(revoked.revokedSessionIds, ['sess-a', 'sess-z']);
  assert.equal((await twin.verifySession(READER, 'sess-a')).reason, 'session_revoked');
  assert.equal((await twin.verifySession(READER, 'sess-z')).reason, 'session_revoked');

  const replay = await twin.revokeSeat(REVOKER, 'seat-sso-01', 'offboarded', 'rev-k1');
  assert.deepEqual(replay, revoked);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    topic: 'auth.seat.revoked',
    idempotencyKey: 'rev-k1',
    payload: { seatId: 'seat-sso-01', reason: 'offboarded', revokedSessionIds: ['sess-a', 'sess-z'] },
  });
  await assert.rejects(() => twin.revokeSeat(REVOKER, 'seat-sso-01', 'different', 'rev-k1'), isErr('IDEMPOTENCY_CONFLICT'));
});

test('twin mode: ingestRbacGrantChanged updates, skips unchanged, revokes on empty groups, and dedupes', async () => {
  const events: StaffSsoOutboxEvent[] = [];
  const twin = createStaffSsoTwin({ now: () => FIXED_NOW, onOutboxEvent: (ev) => events.push(ev) });

  await assert.rejects(
    () => twin.ingestRbacGrantChanged(ADMIN, {
      topic: 'wrong' as 'rbac.grant.changed', idempotencyKey: 'g0', seatId: 'seat-sso-02', role: 'r', groups: ['a'],
    }),
    isErr('BAD_INPUT', null, /unexpected topic/),
  );
  await assert.rejects(
    () => twin.ingestRbacGrantChanged(ADMIN, {
      topic: 'rbac.grant.changed', idempotencyKey: ' ', seatId: 'seat-sso-02', role: 'r', groups: ['a'],
    }),
    isErr('BAD_INPUT', null, /idempotencyKey/),
  );
  await assert.rejects(
    () => twin.ingestRbacGrantChanged(ADMIN, {
      topic: 'rbac.grant.changed', idempotencyKey: 'g0', seatId: ' ', role: 'r', groups: ['a'],
    }),
    isErr('BAD_INPUT', null, /seatId/),
  );
  await assert.rejects(
    () => twin.ingestRbacGrantChanged(ADMIN, {
      topic: 'rbac.grant.changed', idempotencyKey: 'g0', seatId: 'seat-sso-02', role: ' ', groups: ['a'],
    }),
    isErr('BAD_INPUT', null, /role/),
  );
  await assert.rejects(
    () => twin.ingestRbacGrantChanged(REVOKER, {
      topic: 'rbac.grant.changed', idempotencyKey: 'g1', seatId: 'seat-sso-02', role: 'lead', groups: ['lead'],
    }),
    isErr('DENIED'),
  );
  await assert.rejects(
    () => twin.ingestRbacGrantChanged(PROVISIONER, {
      topic: 'rbac.grant.changed', idempotencyKey: 'g2', seatId: 'seat-sso-02', role: 'lead', groups: [],
    }),
    isErr('DENIED'),
  );
  await assert.rejects(
    () => twin.ingestRbacGrantChanged(ADMIN, {
      topic: 'rbac.grant.changed', idempotencyKey: 'g3', seatId: 'seat-none', role: 'lead', groups: ['lead'],
    }),
    isErr('NOT_FOUND'),
  );

  const unchanged = await twin.ingestRbacGrantChanged(PROVISIONER, {
    topic: 'rbac.grant.changed', idempotencyKey: 'g-same', seatId: 'seat-sso-02',
    role: 'support-agent', groups: ['support-agent', 'siso-staff'],
  });
  assert.equal(unchanged.action, 'unchanged');
  assert.equal(events.length, 0);

  const updated = await twin.ingestRbacGrantChanged(PROVISIONER, {
    topic: 'rbac.grant.changed', idempotencyKey: 'g-upd', seatId: 'seat-sso-02',
    role: 'support-lead', groups: ['support-lead', 'siso-staff'],
  });
  assert.equal(updated.action, 'updated');
  assert.equal(updated.seat.role, 'support-lead');
  assert.deepEqual(updated.seat.groups, ['siso-staff', 'support-lead']);
  assert.equal(events.length, 1);

  const revUnchanged = await twin.ingestRbacGrantChanged(REVOKER, {
    topic: 'rbac.grant.changed', idempotencyKey: 'g-rev-old', seatId: 'seat-sso-03', role: 'clerk', groups: [],
  });
  assert.equal(revUnchanged.action, 'unchanged');

  const revoked = await twin.ingestRbacGrantChanged(REVOKER, {
    topic: 'rbac.grant.changed', idempotencyKey: 'g-rev', seatId: 'seat-sso-02',
    role: 'support-lead', groups: [], reason: 'role-removed',
  });
  assert.equal(revoked.action, 'revoked');
  assert.deepEqual(revoked.revokedSessionIds, ['sess-sso-02']);
  assert.equal(revoked.seat.revokedReason, 'role-removed');
  assert.equal(events.length, 2);
  assert.deepEqual(events[1], {
    topic: 'auth.seat.revoked',
    idempotencyKey: 'g-rev',
    payload: { seatId: 'seat-sso-02', reason: 'role-removed', revokedSessionIds: ['sess-sso-02'] },
  });

  const revDefault = await twin.ingestRbacGrantChanged(REVOKER, {
    topic: 'rbac.grant.changed', idempotencyKey: 'g-rev-def', seatId: 'seat-sso-01', role: 'ops-lead', groups: [],
  });
  assert.equal(revDefault.action, 'revoked');
  assert.equal(revDefault.seat.revokedReason, 'rbac_grants_cleared');
  assert.deepEqual(revDefault.revokedSessionIds, ['sess-sso-01']);

  const replay = await twin.ingestRbacGrantChanged(REVOKER, {
    topic: 'rbac.grant.changed', idempotencyKey: 'g-rev', seatId: 'seat-sso-02',
    role: 'support-lead', groups: [], reason: 'role-removed',
  });
  assert.deepEqual(replay, revoked);
  assert.equal(events.length, 3);
  await assert.rejects(
    () => twin.ingestRbacGrantChanged(REVOKER, {
      topic: 'rbac.grant.changed', idempotencyKey: 'g-rev', seatId: 'seat-sso-02', role: 'other', groups: [], reason: 'role-removed',
    }),
    isErr('IDEMPOTENCY_CONFLICT'),
  );

  const restored = await twin.ingestRbacGrantChanged(PROVISIONER, {
    topic: 'rbac.grant.changed', idempotencyKey: 'g-restore', seatId: 'seat-sso-02',
    role: 'support-agent', groups: ['siso-staff'],
  });
  assert.equal(restored.action, 'updated');
  assert.equal(restored.seat.status, 'active');
  assert.equal(restored.seat.revokedAt, null);
  assert.equal(restored.seat.revokedReason, null);
});

test('live mode: config guards, HTTPS-only rule, and env token check', () => {
  assert.throws(() => createStaffSsoAdapter({ mode: 'live' }), isErr('MISCONFIGURED'));
  assert.throws(() => createStaffSsoAdapter({ mode: 'live', liveBaseUrl: 'not-a-url' }), isErr('MISCONFIGURED'));
  assert.throws(
    () => createStaffSsoAdapter({ mode: 'live', liveBaseUrl: 'http://sso.example.com', apiTokenEnv: 'TEST_SSO_TOK' }),
    isErr('MISCONFIGURED'),
  );
  assert.throws(
    () => createStaffSsoAdapter({ mode: 'live', liveBaseUrl: 'ftp://sso.example.com', apiTokenEnv: 'TEST_SSO_TOK' }),
    isErr('MISCONFIGURED'),
  );
  assert.throws(
    () => createStaffSsoAdapter({ mode: 'live', liveBaseUrl: 'https://sso.example.com' }),
    isErr('MISCONFIGURED'),
  );
  delete process.env['TEST_SSO_MISSING'];
  assert.throws(
    () => createStaffSsoAdapter({ mode: 'live', liveBaseUrl: 'https://sso.example.com', apiTokenEnv: 'TEST_SSO_MISSING' }),
    isErr('MISCONFIGURED'),
  );
});

test('live mode: Authentik REST wire protocol, idempotency, revocation, RBAC events, errors, body cancel, and timeout', async (t) => {
  process.env['TEST_SSO_TOK'] = 'test-token-1';
  t.after(() => { delete process.env['TEST_SSO_TOK']; });
  const calls: Array<{
    readonly method: string; readonly url: string; readonly auth: string;
    readonly contentType: string; readonly key: string; readonly body: string | undefined;
  }> = [];
  const events: StaffSsoOutboxEvent[] = [];
  let noContentCancelled = 0;

  let nextHandler: (url: string, init: RequestInit | undefined) => Promise<Response> = async (url, init) => {
    const method = init?.method ?? 'GET';
    if (method === 'GET' && url.endsWith('/api/v3/core/users/')) {
      return jsonRes({ results: [wireUser({ pk: 201 }), wireUser({ pk: '202', username: 'seat-live-02', is_active: false, groups: 'bad' })] });
    }
    if (method === 'GET' && url === 'https://sso.example.com/api/v3/core/users/seat-live-01/') {
      return jsonRes(wireUser({
        attributes: { role: 'ops', revokedAt: '2026-12-20T01:00:00Z', revokedReason: 'old' },
      }));
    }
    if (method === 'POST' && url === 'https://sso.example.com/api/v3/core/users/') {
      return jsonRes(wireUser({ username: 'seat-live-03', email: 'live-03@example.com', groups: ['ops'] }), 201);
    }
    if (method === 'PATCH' && url === 'https://sso.example.com/api/v3/core/users/seat-live-01/') {
      return jsonRes(wireUser({
        is_active: false, groups: [], attributes: { role: 'ops', revokedAt: '2026-12-25T12:00:00.000Z', revokedReason: 'left' },
      }));
    }
    if (method === 'GET' && url === 'https://sso.example.com/api/v3/core/authenticated_sessions/?user=seat-live-01') {
      return jsonRes({ results: [wireSess({ uuid: 'sess-b' }), wireSess({ uuid: 'sess-a' }), wireSess({ uuid: 'sess-c', is_active: false })] });
    }
    if (method === 'GET' && url === 'https://sso.example.com/api/v3/core/authenticated_sessions/') {
      return jsonRes({ results: [wireSess({ revoked_at: '2026-12-24T12:00:00Z' })] });
    }
    if (method === 'DELETE' && url.includes('/api/v3/core/authenticated_sessions/')) {
      const stream = new ReadableStream<Uint8Array>({ cancel() { noContentCancelled += 1; } });
      return new Response(stream, { status: 200 });
    }
    if (method === 'GET' && url === 'https://sso.example.com/api/v3/core/authenticated_sessions/sess-live-01/') {
      return jsonRes(wireSess());
    }
    if (method === 'GET' && url === 'https://sso.example.com/api/v3/core/authenticated_sessions/sess-404/') {
      return jsonRes({}, 404);
    }
    if (method === 'GET' && url === 'https://sso.example.com/api/v3/core/authenticated_sessions/sess-orphan/') {
      return jsonRes(wireSess({ uuid: 'sess-orphan', user: 'seat-gone' }));
    }
    if (method === 'GET' && url === 'https://sso.example.com/api/v3/core/users/seat-gone/') {
      return jsonRes({}, 404);
    }
    return jsonRes({}, 404);
  };

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = urlOf(input);
    const hdr = init?.headers as Record<string, string> | undefined;
    calls.push({
      method: init?.method ?? 'GET',
      url,
      auth: hdr?.['authorization'] ?? '',
      contentType: hdr?.['content-type'] ?? '',
      key: hdr?.['idempotency-key'] ?? '',
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    assert.equal(init?.redirect, 'manual');
    assert.ok(init?.signal instanceof AbortSignal);
    return nextHandler(url, init);
  });

  const live = createStaffSsoAdapter({
    mode: 'live',
    liveBaseUrl: 'https://sso.example.com///',
    apiTokenEnv: 'TEST_SSO_TOK',
    timeoutMs: 120,
    now: () => FIXED_NOW,
    onOutboxEvent: (ev) => events.push(ev),
  });

  const seats = await live.listSeats(READER);
  assert.equal(seats.length, 2);
  assert.equal(seats[0]?.upstreamUserId, '201');
  assert.equal(seats[0]?.email, 'live-01@example.com');
  assert.equal(seats[0]?.createdAt, '2026-12-20T10:00:00Z');
  assert.equal(seats[0]?.revokedAt, null);
  assert.equal(seats[1]?.upstreamUserId, '202');
  assert.equal(seats[1]?.status, 'revoked');
  assert.deepEqual(seats[1]?.groups, []);
  assert.equal(calls[0]?.auth, 'Bearer test-token-1');
  assert.equal(calls[0]?.contentType, 'application/json');
  assert.equal(calls[0]?.body, undefined);

  await assert.rejects(() => live.getSeat(READER, ' '), isErr('BAD_INPUT', null, /seatId/));
  const fetched = await live.getSeat(READER, 'seat-live-01');
  assert.equal(fetched.role, 'ops');
  assert.equal(fetched.revokedAt, '2026-12-20T01:00:00Z');
  assert.equal(fetched.revokedReason, 'old');
  await assert.rejects(
    () => live.provisionSeat(PROVISIONER, { seatId: 's', email: 'a@example.com', displayName: 'A', role: 'r' }, ' '),
    isErr('BAD_INPUT', null, /idempotencyKey/),
  );
  const created = await live.provisionSeat(
    PROVISIONER,
    { seatId: 'seat-live-03', email: 'live-03@example.com', displayName: 'Live Three', role: 'ops', groups: ['ops'] },
    'live-prov-1',
  );
  assert.equal(created.seatId, 'seat-live-03');
  const postCall = calls.find((c) => c.method === 'POST');
  assert.equal(postCall?.key, 'live-prov-1');
  assert.deepEqual(JSON.parse(postCall?.body ?? '{}'), {
    username: 'seat-live-03',
    email: 'live-03@example.com',
    name: 'Live Three',
    is_active: true,
    groups: ['ops'],
    attributes: { seatId: 'seat-live-03', role: 'ops' },
  });
  const replayed = await live.provisionSeat(
    PROVISIONER,
    { seatId: 'seat-live-03', email: 'live-03@example.com', displayName: 'Live Three', role: 'ops', groups: ['ops'] },
    'live-prov-1',
  );
  assert.deepEqual(replayed, created);
  assert.equal(calls.filter((c) => c.method === 'POST').length, 1);
  await assert.rejects(
    () => live.provisionSeat(
      PROVISIONER,
      { seatId: 'seat-live-03', email: 'other@example.com', displayName: 'Live Three', role: 'ops', groups: ['ops'] },
      'live-prov-1',
    ),
    isErr('IDEMPOTENCY_CONFLICT'),
  );

  await assert.rejects(() => live.revokeSeat(REVOKER, ' ', 'left', 'k1'), isErr('BAD_INPUT', null, /seatId/));
  await assert.rejects(() => live.revokeSeat(REVOKER, 'seat-live-01', ' ', 'k1'), isErr('BAD_INPUT', null, /reason/));
  await assert.rejects(() => live.revokeSeat(REVOKER, 'seat-live-01', 'left', ' '), isErr('BAD_INPUT', null, /idempotencyKey/));
  const revoked = await live.revokeSeat(REVOKER, 'seat-live-01', 'left', 'live-rev-1');
  assert.deepEqual(revoked.revokedSessionIds, ['sess-a', 'sess-b']);
  assert.equal(revoked.seat.revokedReason, 'left');
  const revPatch = calls.find((c) => c.method === 'PATCH' && c.key === 'live-rev-1');
  assert.deepEqual(JSON.parse(revPatch?.body ?? '{}'), {
    is_active: false,
    groups: [],
    attributes: { seatId: 'seat-live-01', role: 'ops', revokedAt: '2026-12-25T12:00:00.000Z', revokedReason: 'left' },
  });
  const delCalls = calls.filter((c) => c.method === 'DELETE');
  assert.equal(delCalls.length, 2);
  assert.ok(delCalls.every((c) => c.auth === 'Bearer test-token-1'));
  assert.equal(noContentCancelled, 2);
  assert.deepEqual(events.find((e) => e.idempotencyKey === 'live-rev-1'), {
    topic: 'auth.seat.revoked',
    idempotencyKey: 'live-rev-1',
    payload: { seatId: 'seat-live-01', reason: 'left', revokedSessionIds: ['sess-a', 'sess-b'] },
  });
  const replayRev = await live.revokeSeat(REVOKER, 'seat-live-01', 'left', 'live-rev-1');
  assert.deepEqual(replayRev, revoked);
  assert.equal(calls.filter((c) => c.method === 'DELETE').length, 2);
  await assert.rejects(() => live.revokeSeat(REVOKER, 'seat-live-01', 'other', 'live-rev-1'), isErr('IDEMPOTENCY_CONFLICT'));

  const allLiveSessions = await live.listSessions(READER);
  assert.equal(allLiveSessions.length, 1);
  assert.equal(allLiveSessions[0]?.issuedAt, '2026-12-24T08:00:00Z');
  assert.equal(allLiveSessions[0]?.revokedAt, '2026-12-24T12:00:00Z');
  assert.equal((await live.listSessions(READER, 'seat-live-01')).length, 3);
  await assert.rejects(() => live.verifySession(READER, ' '), isErr('BAD_INPUT', null, /sessionId/));
  assert.equal((await live.verifySession(READER, 'sess-live-01')).valid, true);
  assert.equal(calls.find((c) => c.url.endsWith('/sess-live-01/'))?.method, 'GET');
  assert.deepEqual(await live.verifySession(READER, 'sess-404'), { valid: false, reason: 'not_found', session: null, seat: null });
  assert.equal((await live.verifySession(READER, 'sess-orphan')).reason, 'seat_missing');

  const grantUnchanged = await live.ingestRbacGrantChanged(PROVISIONER, {
    topic: 'rbac.grant.changed', idempotencyKey: 'lg-same', seatId: 'seat-live-01', role: 'ops', groups: ['ops', 'siso-staff'],
  });
  assert.equal(grantUnchanged.action, 'unchanged');

  const grantUpdated = await live.ingestRbacGrantChanged(PROVISIONER, {
    topic: 'rbac.grant.changed', idempotencyKey: 'lg-upd', seatId: 'seat-live-01', role: 'lead', groups: ['lead'],
  });
  assert.equal(grantUpdated.action, 'updated');
  const updPatch = calls.find((c) => c.method === 'PATCH' && c.key === 'lg-upd');
  assert.deepEqual(JSON.parse(updPatch?.body ?? '{}'), {
    is_active: true,
    groups: ['lead'],
    attributes: { seatId: 'seat-live-01', role: 'lead', revokedAt: null, revokedReason: null },
  });
  await assert.rejects(
    () => live.ingestRbacGrantChanged(PROVISIONER, {
      topic: 'rbac.grant.changed', idempotencyKey: 'lg-upd', seatId: 'seat-live-01', role: 'other', groups: ['lead'],
    }),
    isErr('IDEMPOTENCY_CONFLICT'),
  );

  const grantRevoked = await live.ingestRbacGrantChanged(REVOKER, {
    topic: 'rbac.grant.changed', idempotencyKey: 'lg-rev', seatId: 'seat-live-01', role: 'lead', groups: [], reason: 'cleared',
  });
  assert.equal(grantRevoked.action, 'revoked');
  assert.equal(events.filter((e) => e.topic === 'auth.seat.revoked').length, 2);
  assert.ok(events.some((e) => e.topic === 'auth.seat.revoked' && e.idempotencyKey === 'lg-rev'));

  const localLive = createStaffSsoAdapter({ mode: 'live', liveBaseUrl: 'http://127.0.0.1:9999', apiTokenEnv: 'TEST_SSO_TOK' });
  await localLive.listSeats(READER);
  assert.equal(calls.at(-1)?.url, 'http://127.0.0.1:9999/api/v3/core/users/');

  const localhostLive = createStaffSsoAdapter({ mode: 'live', liveBaseUrl: 'http://localhost:9999', apiTokenEnv: 'TEST_SSO_TOK' });
  await localhostLive.listSeats(READER);
  assert.equal(calls.at(-1)?.url, 'http://localhost:9999/api/v3/core/users/');

  let cancelled = 0;
  const cancellingRes = (status: number): Response => {
    const stream = new ReadableStream<Uint8Array>({
      cancel() { cancelled += 1; },
    });
    return new Response(stream, { status });
  };
  const matrix: Array<{ readonly status: number; readonly code: string; readonly msg?: RegExp }> = [
    { status: 300, code: 'UPSTREAM', msg: /redirect HTTP 300/ },
    { status: 302, code: 'UPSTREAM', msg: /redirect HTTP 302/ },
    { status: 401, code: 'DENIED' },
    { status: 403, code: 'DENIED' },
    { status: 404, code: 'NOT_FOUND' },
    { status: 409, code: 'CONFLICT' },
    { status: 422, code: 'BAD_INPUT' },
    { status: 500, code: 'UPSTREAM' },
    { status: 503, code: 'UPSTREAM' },
  ];
  for (const row of matrix) {
    nextHandler = async () => cancellingRes(row.status);
    await assert.rejects(() => live.listSeats(READER), isErr(row.code, row.status, row.msg));
  }
  assert.equal(cancelled, matrix.length, 'every non-ok response body must be cancelled');

  nextHandler = async () => cancellingRes(500);
  await assert.rejects(
    () => live.provisionSeat(PROVISIONER, { seatId: 'seat-err', email: 'e@example.com', displayName: 'E', role: 'ops' }, 'prov-err'),
    isErr('UPSTREAM', 500, /provision seat seat-err/),
  );
  await assert.rejects(
    () => live.ingestRbacGrantChanged(PROVISIONER, {
      topic: 'rbac.grant.changed', idempotencyKey: 'lg-err-sync', seatId: 'seat-err', role: 'lead', groups: ['lead'],
    }),
    isErr('UPSTREAM', 500),
  );
  nextHandler = async (url, init) => {
    if (init?.method === 'GET' && url.includes('/users/')) return jsonRes(wireUser({ username: 'seat-err' }));
    return cancellingRes(500);
  };
  await assert.rejects(
    () => live.revokeSeat(REVOKER, 'seat-err', 'oops', 'rev-err-msg'),
    isErr('UPSTREAM', 500, /revoke seat seat-err/),
  );
  await assert.rejects(
    () => live.ingestRbacGrantChanged(PROVISIONER, {
      topic: 'rbac.grant.changed', idempotencyKey: 'lg-err-patch', seatId: 'seat-err', role: 'lead', groups: ['lead'],
    }),
    isErr('UPSTREAM', 500, /sync seat seat-err/),
  );

  nextHandler = async () => jsonRes({ results: [] });
  const revErr = await (async () => {
    nextHandler = async (url, init) => {
      if (init?.method === 'GET' && url.includes('/users/')) return jsonRes(wireUser({ is_active: false }));
      return jsonRes({}, 500);
    };
    return live.ingestRbacGrantChanged(REVOKER, {
      topic: 'rbac.grant.changed', idempotencyKey: 'lg-already-rev', seatId: 'seat-live-01', role: 'ops', groups: [],
    });
  })();
  assert.equal(revErr.action, 'unchanged');

  nextHandler = async (url, init) => {
    if (init?.method === 'GET' && url.includes('/users/')) return jsonRes(wireUser());
    if (init?.method === 'PATCH') return jsonRes(wireUser({ is_active: false }));
    if (init?.method === 'GET' && url.includes('/authenticated_sessions/')) return jsonRes({ results: [wireSess()] });
    return cancellingRes(500);
  };
  await assert.rejects(() => live.revokeSeat(REVOKER, 'seat-live-01', 'boom', 'live-rev-fail'), isErr('UPSTREAM', 500));

  nextHandler = async () => jsonRes({ bad: true });
  await assert.rejects(() => live.listSeats(READER), isErr('UPSTREAM'));
  nextHandler = async () => jsonRes({ results: ['not-obj'] });
  await assert.rejects(() => live.listSeats(READER), isErr('UPSTREAM'));
  nextHandler = async () => jsonRes({ results: [{}] });
  await assert.rejects(() => live.listSeats(READER), isErr('UPSTREAM'));
  nextHandler = async () => jsonRes({ results: ['bad'] });
  await assert.rejects(() => live.listSessions(READER), isErr('UPSTREAM'));
  nextHandler = async () => jsonRes({ results: [{}] });
  await assert.rejects(() => live.listSessions(READER), isErr('UPSTREAM'));
  nextHandler = async () => jsonRes({}, 502);
  await assert.rejects(() => live.verifySession(READER, 'sess-502'), isErr('UPSTREAM', 502, /verify session sess-502/));
  nextHandler = async (url) => {
    if (url.includes('/authenticated_sessions/')) return jsonRes(wireSess({ uuid: 'sess-seat-500', user: 'seat-500' }));
    return cancellingRes(500);
  };
  await assert.rejects(() => live.verifySession(READER, 'sess-seat-500'), isErr('UPSTREAM', 500));

  nextHandler = async (_url, init) => new Promise<Response>((_resolve, reject) => {
    const keepAlive = createServer(() => {});
    keepAlive.listen(0, '127.0.0.1');
    const close = (): void => { keepAlive.closeAllConnections(); keepAlive.close(); };
    t.after(close);
    init?.signal?.addEventListener('abort', () => {
      close();
      reject(new DOMException('timed out', 'TimeoutError'));
    });
  });
  const t0 = Date.now();
  await assert.rejects(() => live.listSeats(READER), (e: unknown) => e instanceof Error && e.name === 'TimeoutError');
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 100 && elapsed < 1_500, `expected timeout near 120ms, got ${elapsed}ms`);
});
