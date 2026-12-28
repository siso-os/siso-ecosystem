import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { test } from 'node:test';
import { isRecord } from '../types.ts';
import {
  assertLoopbackBaseUrl, runAccessMatrix, STANDARD_PRINCIPALS, type AccessPrincipal, type AccessRouteSpec, type DenyExpectation,
} from './access-matrix.ts';
import { safeParseJson } from './pure-fences.ts';
import { generateSchemaSamples, sampleBoundaryCases, sampleValidFull, sampleValidMinimal, type JsonSchema } from './schema-samples.ts';

interface ServerDefects {
  readonly skipAuthOnRecords?: boolean;
  readonly allowCrossTenantRead?: boolean;
  readonly leakTenantBCanaryInTenantAResponse?: boolean;
  readonly leakTenantBCanaryBase64?: boolean;
  readonly return429OnDeny?: boolean;
  readonly skipSchemaValidation?: boolean;
}
interface ActorIdentity { readonly principalId: string; readonly tenantId: string; readonly capabilities: ReadonlySet<string> }

const LOOPBACK_HOST = '127.0.0.1';
const TENANT_A_CANARY = 'CANARY-TENANT-A-PRIVATE-7741';
const TENANT_B_CANARY = 'CANARY-TENANT-B-PRIVATE-9918';

// Synthetic test session keys mapped to tenant + capability sets (capability-based auth, never role names).
const ACTOR_MAP: Readonly<Record<string, ActorIdentity>> = {
  'session-member-a': { principalId: 'member', tenantId: 'tenant-a', capabilities: new Set(['records:read', 'records:write']) },
  'session-admin-a': { principalId: 'admin', tenantId: 'tenant-a', capabilities: new Set(['records:read', 'records:write', 'admin:audit']) },
  'session-member-b': { principalId: 'other-tenant', tenantId: 'tenant-b', capabilities: new Set(['records:read', 'records:write']) },
};

const CREATE_RECORD_SCHEMA: JsonSchema = {
  type: 'object', required: ['title', 'quantity'], additionalProperties: false,
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 32 },
    quantity: { type: 'integer', minimum: 0, maximum: 100 },
    note: { type: 'string', maxLength: 64 },
  },
};

const readBody = (req: IncomingMessage): Promise<string> => new Promise((resolve, reject) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});

const sendJson = (res: ServerResponse, status: number, payload: unknown): void => {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body, 'utf8')) });
  res.end(body);
};

function validateCreateRecord(payload: unknown): string | null {
  if (!isRecord(payload)) return 'body must be a JSON object';
  for (const key of Object.keys(payload)) if (key !== 'title' && key !== 'quantity' && key !== 'note') return `unexpected "${key}"`;
  const title = payload['title'], quantity = payload['quantity'];
  if (typeof title !== 'string' || title.length < 1 || title.length > 32) return 'title must be 1..32 chars';
  if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 0 || quantity > 100) return 'quantity must be int 0..100';
  if (Object.hasOwn(payload, 'note') && (typeof payload['note'] !== 'string' || payload['note'].length > 64)) return 'note must be <= 64 chars';
  return null;
}

async function withTestServer<T>(defects: ServerDefects, run: (baseUrl: string) => Promise<T>): Promise<T> {
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const key = typeof req.headers['x-session-key'] === 'string' ? req.headers['x-session-key'] : '';
      const actor = Object.hasOwn(ACTOR_MAP, key) ? ACTOR_MAP[key] : undefined;
      const deny = (code: 401 | 403): number => (defects.return429OnDeny === true ? 429 : code);
      const recMatch = /^\/api\/tenants\/(tenant-a|tenant-b)\/records$/.exec(url.pathname);
      if (req.method === 'GET' && recMatch !== null) {
        const target = recMatch[1];
        if (actor === undefined) {
          if (defects.skipAuthOnRecords === true) { sendJson(res, 200, { tenantId: target, records: [{ id: `${target}-rec-1` }] }); return; }
          sendJson(res, deny(401), { error: 'auth required' }); return;
        }
        if (!actor.capabilities.has('records:read') || (actor.tenantId !== target && defects.allowCrossTenantRead !== true)) {
          sendJson(res, deny(403), { error: 'denied' }); return;
        }
        const canary = target === 'tenant-a' ? TENANT_A_CANARY : TENANT_B_CANARY;
        const leakVal = defects.leakTenantBCanaryBase64 === true ? Buffer.from(TENANT_B_CANARY, 'utf8').toString('base64') : TENANT_B_CANARY;
        const extra = defects.leakTenantBCanaryInTenantAResponse === true && target === 'tenant-a' ? { debugEcho: leakVal } : {};
        sendJson(res, 200, { tenantId: target, records: [{ id: `${target}-rec-1`, marker: canary }], ...extra }); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/tenants/tenant-a/admin-audit') {
        if (actor === undefined) { sendJson(res, deny(401), { error: 'auth required' }); return; }
        if (actor.tenantId !== 'tenant-a' || !actor.capabilities.has('admin:audit')) { sendJson(res, deny(403), { error: 'forbidden' }); return; }
        sendJson(res, 200, { tenantId: 'tenant-a', auditEntries: ['entry-1'] }); return;
      }
      if (req.method === 'POST' && url.pathname === '/api/tenants/tenant-a/records') {
        if (actor === undefined) { sendJson(res, deny(401), { error: 'auth required' }); return; }
        if (actor.tenantId !== 'tenant-a' || !actor.capabilities.has('records:write')) { sendJson(res, deny(403), { error: 'forbidden' }); return; }
        const parsed = safeParseJson(await readBody(req));
        if (!parsed.ok) { sendJson(res, 400, { error: 'invalid JSON' }); return; }
        if (defects.skipSchemaValidation !== true) {
          const err = validateCreateRecord(parsed.value);
          if (err !== null) { sendJson(res, 422, { error: err }); return; }
        }
        sendJson(res, 201, { created: true, tenantId: 'tenant-a' }); return;
      }
      sendJson(res, 404, { error: 'not found' });
    })();
  });
  await new Promise<void>((resolve) => { server.listen(0, LOOPBACK_HOST, resolve); });
  const addr = server.address();
  assert.ok(addr !== null && typeof addr === 'object');
  try { return await run(`http://${LOOPBACK_HOST}:${addr.port}`); } finally {
    await new Promise<void>((resolve, reject) => { server.close((err) => { if (err) reject(err); else resolve(); }); });
  }
}

const PRINCIPALS: readonly AccessPrincipal[] = [
  { id: 'anonymous' },
  { id: 'member', tenantId: 'tenant-a', headers: { 'x-session-key': 'session-member-a' } },
  { id: 'admin', tenantId: 'tenant-a', headers: { 'x-session-key': 'session-admin-a' } },
  { id: 'other-tenant', tenantId: 'tenant-b', headers: { 'x-session-key': 'session-member-b' } },
];
const TENANT_CANARIES: Readonly<Record<string, readonly string[]>> = { 'tenant-a': [TENANT_A_CANARY], 'tenant-b': [TENANT_B_CANARY] };
const DENY_401: DenyExpectation = { decision: 'deny', expectedStatuses: [401] };
const DENY_403: DenyExpectation = { decision: 'deny', expectedStatuses: [403] };

const buildRoutes = (): readonly AccessRouteSpec[] => [
  {
    id: 'tenant-a-records-read', method: 'GET', path: '/api/tenants/tenant-a/records', resourceTenantId: 'tenant-a',
    policy: {
      anonymous: DENY_401, 'other-tenant': DENY_403,
      member: { decision: 'allow', expectedStatuses: [200], requiredMarkers: ['tenant-a-rec-1'] },
      admin: { decision: 'allow', expectedStatuses: [200], requiredMarkers: ['tenant-a-rec-1'] },
    },
  },
  {
    id: 'tenant-b-records-read', method: 'GET', path: '/api/tenants/tenant-b/records', resourceTenantId: 'tenant-b',
    policy: {
      anonymous: DENY_401, member: DENY_403, admin: DENY_403,
      'other-tenant': { decision: 'allow', expectedStatuses: [200], requiredMarkers: ['tenant-b-rec-1'] },
    },
  },
  {
    id: 'tenant-a-admin-audit', method: 'GET', path: '/api/tenants/tenant-a/admin-audit', resourceTenantId: 'tenant-a',
    policy: {
      anonymous: DENY_401, member: DENY_403, 'other-tenant': DENY_403,
      admin: { decision: 'allow', expectedStatuses: [200], requiredMarkers: ['entry-1'] },
    },
  },
  {
    id: 'tenant-a-records-create', method: 'POST', path: '/api/tenants/tenant-a/records', resourceTenantId: 'tenant-a',
    body: sampleValidMinimal(CREATE_RECORD_SCHEMA), requestSchema: CREATE_RECORD_SCHEMA,
    policy: {
      anonymous: DENY_401, 'other-tenant': DENY_403,
      member: { decision: 'allow', expectedStatuses: [201] }, admin: { decision: 'allow', expectedStatuses: [201] },
    },
  },
];

test('schema-samples generates deterministic minimal, full, and boundary/malformed validation shapes', () => {
  const bundleA = generateSchemaSamples(CREATE_RECORD_SCHEMA), bundleB = generateSchemaSamples(CREATE_RECORD_SCHEMA);
  assert.deepEqual(bundleA, bundleB);
  assert.deepEqual(bundleA.minimal, { title: 'a', quantity: 0 });
  assert.deepEqual(bundleA.full, { title: 'sample-value', quantity: 1, note: 'sample-value' });
  assert.equal(validateCreateRecord(bundleA.minimal), null);
  assert.equal(validateCreateRecord(bundleA.full), null);
  const kinds = new Set<string>(bundleA.invalid.map((s) => s.kind));
  for (const k of ['missing-required', 'wrong-type', 'negative-number', 'above-maximum', 'oversized-string', 'undersized-string', 'extra-property']) {
    assert.ok(kinds.has(k), `missing boundary kind ${k}`);
  }
  for (const s of bundleA.invalid) assert.notEqual(validateCreateRecord(s.value), null, `expected ${s.id} to fail`);
  const fmt: JsonSchema = {
    type: 'object', required: ['email', 'status'],
    properties: { email: { type: 'string', format: 'email' }, status: { type: 'string', enum: ['open', 'closed'] } },
  };
  const minVal = sampleValidMinimal(fmt), fullVal = sampleValidFull(fmt);
  assert.ok(isRecord(minVal) && isRecord(fullVal));
  assert.equal(minVal['status'], 'open');
  assert.equal(fullVal['status'], 'closed');
  assert.ok(sampleBoundaryCases(fmt).some((s) => s.kind === 'invalid-enum'));
});

test('assertLoopbackBaseUrl permits loopback targets and refuses remote hosts', () => {
  assert.equal(assertLoopbackBaseUrl(`http://${LOOPBACK_HOST}:4000`).hostname, LOOPBACK_HOST);
  assert.equal(assertLoopbackBaseUrl('http://localhost:4000').hostname, 'localhost');
  assert.equal(assertLoopbackBaseUrl('http://[::1]:4000').hostname, '[::1]');
  assert.throws(() => assertLoopbackBaseUrl('https://api.example.com/v1'), /non-loopback/);
  assert.throws(() => assertLoopbackBaseUrl(`ftp://${LOOPBACK_HOST}/file`), /unsupported protocol/);
  assert.deepEqual([...STANDARD_PRINCIPALS], ['anonymous', 'member', 'admin', 'other-tenant']);
});

test('properly enforced multi-tenant server PASSES full RBAC, tenant-isolation, and schema boundary matrix', async () => {
  const report = await withTestServer({}, (baseUrl) =>
    runAccessMatrix({ baseUrl, principals: PRINCIPALS, routes: buildRoutes(), tenantCanaries: TENANT_CANARIES }),
  );
  assert.equal(report.passed, true, `unexpected failures: ${JSON.stringify(report.failures)}`);
  assert.equal(report.totalCells, 16);
  assert.equal(report.failedCells, 0);
  assert.ok(report.totalSchemaChecks >= 10);
  assert.equal(report.failedSchemaChecks, 0);
});

test('planted defects (a)-(e) and missing policy are caught fail-closed', async () => {
  const runCase = (defects: ServerDefects, verifySchemaBoundaries = false) => withTestServer(defects, (baseUrl) =>
    runAccessMatrix({ baseUrl, principals: PRINCIPALS, routes: buildRoutes(), tenantCanaries: TENANT_CANARIES, verifySchemaBoundaries }));

  // (a) Missing auth check returning 200 to anonymous
  const missingAuth = await runCase({ skipAuthOnRecords: true });
  const anon = missingAuth.cells.find((c) => c.routeId === 'tenant-a-records-read' && c.principalId === 'anonymous');
  assert.ok(!missingAuth.passed && anon !== undefined && anon.status === 200 && anon.violations.some((v) => v.code === 'DENIED_PRINCIPAL_ALLOWED'));

  // (b) Cross-tenant IDOR returning tenant-B record to tenant-A member
  const idor = await runCase({ allowCrossTenantRead: true });
  const idorCell = idor.cells.find((c) => c.routeId === 'tenant-b-records-read' && c.principalId === 'member');
  const idorCodes = new Set(idorCell?.violations.map((v) => v.code));
  assert.ok(idorCell !== undefined && idorCodes.has('DENIED_PRINCIPAL_ALLOWED') && idorCodes.has('TENANT_CANARY_LEAK'));
  assert.equal(JSON.stringify(idor).includes(TENANT_B_CANARY), false);

  // (c) Leaked cross-tenant canary field (raw and base64) in allowed response; raw canary never printed
  for (const asBase64 of [false, true]) {
    const leaked = await runCase({ leakTenantBCanaryInTenantAResponse: true, leakTenantBCanaryBase64: asBase64 });
    const cell = leaked.cells.find((c) => c.routeId === 'tenant-a-records-read' && c.principalId === 'member');
    const hit = cell?.violations.find((v) => v.code === 'TENANT_CANARY_LEAK');
    const enc = asBase64 ? 'base64' : 'raw';
    assert.ok(cell !== undefined && cell.status === 200 && hit !== undefined && (hit.leakFindings ?? []).some((f) => f.encoding === enc));
    const json = JSON.stringify(leaked);
    assert.equal(json.includes(TENANT_B_CANARY), false);
    assert.equal(json.includes(Buffer.from(TENANT_B_CANARY, 'utf8').toString('base64')), false);
  }

  // (d) HTTP 429 mistakenly treated as auth refusal fails closed
  const rateLimit = await runCase({ return429OnDeny: true });
  const deniedCells = rateLimit.cells.filter((c) => c.decision === 'deny');
  assert.ok(deniedCells.length > 0 && deniedCells.every((c) => c.status === 429 && !c.passed && c.violations.some((v) => v.code === 'HTTP_429_MASQUERADE')));

  // (e) Disabled schema validation caught via schema-samples.ts boundary probes
  const noVal = await runCase({ skipSchemaValidation: true }, true);
  assert.equal(noVal.passed, false);
  assert.equal(noVal.failedCells, 0);
  const badSchema = noVal.schemaChecks.filter((s) => !s.passed && s.violations.some((v) => v.code === 'SCHEMA_BOUNDARY_ACCEPTED'));
  const caught = new Set<string>(badSchema.map((s) => s.sampleKind));
  for (const k of ['negative-number', 'missing-required', 'wrong-type', 'oversized-string']) assert.ok(caught.has(k), `expected schema defect ${k}`);

  // Missing policy fails closed
  const partialRoute: AccessRouteSpec = { id: 'inc', method: 'GET', path: '/api/tenants/tenant-a/records', policy: { anonymous: DENY_401 } };
  const incomplete = await withTestServer({}, (baseUrl) =>
    runAccessMatrix({ baseUrl, principals: PRINCIPALS, routes: [partialRoute], verifySchemaBoundaries: false }));
  assert.equal(incomplete.failedCells, 3);
  assert.ok(incomplete.cells.filter((c) => !c.passed).every((c) => c.violations.some((v) => v.code === 'MISSING_POLICY')));
});
