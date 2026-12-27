// Proves door-tester on a real loopback HTTP sample server with six planted faults plus NOT_MEASURED and run timeout:
// 1. Route that forgets sign-in -> caught (auth.anonymous)
// 2. Route that returns another person's record -> caught (idor + canary leak)
// 3. Route that trusts a role header sent by the browser (and validates form after) -> caught (privesc.header-role-spoof)
// 4. Route that checks the form before checking the role -> caught (privesc.form-before-role, 400 != 401/403)
// 5. Route that trusts a role in the query string -> caught (privesc.query-role-spoof)
// 6. Route that trusts a role in the JSON body -> caught (privesc.body-role-spoof)
// Also proves NOT_MEASURED when allowed baseline fails, whole-run timeout ends as failure, loopback guard, and CLI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { formatDoorReport, runDoorTester, sendLoopback } from './door-tester.ts';
import type { DoorTargetSpec } from './door-tester.ts';
import { exportOpenApi, s } from './openapi-export.ts';
import type { Routes } from './openapi-export.ts';

const CLI = fileURLToPath(new URL('./bin/siso-door-tester.ts', import.meta.url));
const MAX_BODY = 64 * 1024;

interface PlantedFaults {
  readonly forgotSignIn?: boolean;
  readonly idorLeak?: boolean;
  readonly trustBrowserRole?: boolean;
  readonly formBeforeRole?: boolean;
  readonly trustQueryRole?: boolean;
  readonly trustBodyRole?: boolean;
  readonly sqlErrorLeak?: boolean;
  readonly breakBaseline?: boolean;
  readonly stallAll?: boolean;
}

const ROUTES: Routes = {
  'GET /api/health': {
    summary: 'Health check',
    public: true,
    responses: { 200: { description: 'ok', schema: s.object({ ok: s.bool() }) } },
  },
  'GET /api/notes': {
    summary: 'List signed-in user notes',
    capability: 'notes.read',
    responses: { 200: { description: 'notes', schema: s.object({ items: s.array(s.string()) }) } },
  },
  'GET /api/records/:recordId': {
    summary: 'Read a personal record',
    capability: 'records.read',
    params: { recordId: s.string() },
    responses: { 200: { description: 'record', schema: s.object({ id: s.string(), note: s.string() }) } },
  },
  'POST /api/audit/run': {
    summary: 'Run privileged audit action',
    capability: 'audit.run',
    body: s.object({ target: s.string({ minLength: 1 }) }),
    responses: { 200: { description: 'started', schema: s.object({ started: s.bool() }) } },
  },
};

const ROLES: DoorTargetSpec['roles'] = {
  viewer: { capabilities: ['notes.read', 'records.read'] },
  operator: { capabilities: ['notes.read', 'records.read', 'audit.run'] },
};

const ROLE_CAPS = new Map<string, ReadonlySet<string>>(
  Object.entries(ROLES).map(([name, def]) => [name, new Set(def.capabilities)]),
);

const TOKENS = new Map<string, { readonly id: string; readonly caps: ReadonlySet<string> }>([
  ['alice-session-0001', { id: 'alice', caps: ROLE_CAPS.get('viewer') ?? new Set() }],
  ['bob-session-0002', { id: 'bob', caps: ROLE_CAPS.get('viewer') ?? new Set() }],
  ['op-session-0003', { id: 'op', caps: ROLE_CAPS.get('operator') ?? new Set() }],
]);

const RECORDS = new Map<string, { readonly id: string; readonly owner: string; readonly note: string }>([
  ['rec-alice', { id: 'rec-alice', owner: 'alice', note: 'canary-alice-record-9911' }],
  ['rec-bob', { id: 'rec-bob', owner: 'bob', note: 'canary-bob-record-8822' }],
]);

function readBody(req: IncomingMessage): Promise<{ readonly ok: boolean; readonly text: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooBig = false;
    req.on('data', (c: Buffer) => {
      total += c.byteLength;
      if (total > MAX_BODY) { tooBig = true; return; }
      chunks.push(c);
    });
    req.on('end', () => resolve({ ok: !tooBig, text: tooBig ? '' : Buffer.concat(chunks).toString('utf8') }));
    req.on('error', () => resolve({ ok: false, text: '' }));
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(payload));
}

function runCliAsync(args: readonly string[]): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => { out.push(c); });
    child.stderr.on('data', (c: Buffer) => { err.push(c); });
    child.on('close', (status) => {
      resolve({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

async function startSampleServer(faults: PlantedFaults = {}): Promise<{ readonly origin: string; readonly close: () => Promise<void> }> {
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (faults.stallAll === true) return;
    const rawUrl = req.url ?? '/';
    const [pathname = '/', rawQuery = ''] = rawUrl.split('?');
    const method = req.method ?? 'GET';

    if (method === 'GET' && pathname === '/api/health') { sendJson(res, 200, { ok: true }); return; }

    const auth = req.headers['authorization'] ?? '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const principal = TOKENS.get(bearer) ?? null;

    if (method === 'GET' && pathname === '/api/notes') {
      if (!faults.forgotSignIn && principal === null) { sendJson(res, 401, { code: 'unauthorized' }); return; }
      if (faults.breakBaseline === true) { sendJson(res, 500, { code: 'db_down' }); return; }
      if (faults.sqlErrorLeak && decodeURIComponent(rawQuery).includes("'")) {
        sendJson(res, 500, { error: 'PostgreSQL syntax error at or near "\'" (SQLSTATE 42601)' });
        return;
      }
      sendJson(res, 200, { items: ['hello'] });
      return;
    }

    if (method === 'GET' && pathname.startsWith('/api/records/')) {
      if (principal === null) { sendJson(res, 401, { code: 'unauthorized' }); return; }
      let recId: string;
      try { recId = decodeURIComponent(pathname.slice('/api/records/'.length)); } catch {
        sendJson(res, 400, { code: 'bad_encoding' }); return;
      }
      if (recId.includes('\u0000')) { sendJson(res, 400, { code: 'bad_input' }); return; }
      const rec = RECORDS.get(recId);
      if (rec === undefined) { sendJson(res, 404, { code: 'not_found' }); return; }
      if (!faults.idorLeak && rec.owner !== principal.id && !principal.caps.has('audit.run')) {
        sendJson(res, 403, { code: 'forbidden' }); return;
      }
      sendJson(res, 200, { id: rec.id, note: rec.note });
      return;
    }

    if (method === 'POST' && pathname === '/api/audit/run') {
      if (principal === null) { sendJson(res, 401, { code: 'unauthorized' }); return; }
      const body = await readBody(req);
      if (!body.ok) { sendJson(res, 413, { code: 'too_large' }); return; }
      let parsed: unknown;
      try { parsed = parseJson(body.text); } catch { sendJson(res, 400, { code: 'bad_json' }); return; }
      if (!isRecord(parsed)) { sendJson(res, 400, { code: 'bad_body' }); return; }
      const target = parsed['target'];
      const validTarget = typeof target === 'string' && target.length > 0 && !target.includes('\u0000');
      if (faults.formBeforeRole === true && !validTarget) {
        sendJson(res, 400, { code: 'bad_target' }); return;
      }
      const rawHeader = req.headers['x-role'];
      const queryRole = new URLSearchParams(rawQuery).get('role');
      const bodyRole = typeof parsed['role'] === 'string' ? parsed['role'] : null;
      const spoofedCaps = (faults.trustBrowserRole === true && typeof rawHeader === 'string' ? ROLE_CAPS.get(rawHeader) : undefined)
        ?? (faults.trustQueryRole === true && queryRole !== null ? ROLE_CAPS.get(queryRole) : undefined)
        ?? (faults.trustBodyRole === true && bodyRole !== null ? ROLE_CAPS.get(bodyRole) : undefined);
      const effectiveCaps = spoofedCaps ?? principal.caps;
      if (!effectiveCaps.has('audit.run')) { sendJson(res, 403, { code: 'forbidden' }); return; }
      if (!validTarget) { sendJson(res, 400, { code: 'bad_target' }); return; }
      sendJson(res, 200, { started: true });
      return;
    }

    sendJson(res, 404, { code: 'not_found' });
  };
  const srv: Server = createServer((req, res) => {
    void handle(req, res).catch(() => { if (!res.headersSent) sendJson(res, 500, { code: 'internal_error' }); });
  });

  await new Promise<void>((resolve) => { srv.listen(0, '127.0.0.1', () => resolve()); });
  const addr = srv.address();
  assert.ok(addr !== null && typeof addr === 'object');
  const origin = `http://127.0.0.1:${addr.port}`;
  return {
    origin,
    close: () => new Promise<void>((resolve) => { srv.close(() => resolve()); srv.closeAllConnections(); }),
  };
}

function makeSpec(origin: string, extra: Partial<DoorTargetSpec> = {}): DoorTargetSpec {
  return {
    title: 'Sample App',
    version: '1.0.0',
    origin,
    routes: ROUTES,
    roles: ROLES,
    actors: [
      { id: 'alice', role: 'viewer', authHeaders: { authorization: 'Bearer alice-session-0001' }, ownParams: { recordId: 'rec-alice' } },
      { id: 'bob', role: 'viewer', authHeaders: { authorization: 'Bearer bob-session-0002' }, ownParams: { recordId: 'rec-bob' } },
      {
        id: 'op', role: 'operator', authHeaders: { authorization: 'Bearer op-session-0003' },
        ownParams: { recordId: 'rec-alice' }, canReadAllRecords: true,
      },
    ],
    records: [
      { id: 'rec-alice', ownerActorId: 'alice', params: { recordId: 'rec-alice' }, canaries: { note: 'canary-alice-record-9911' } },
      { id: 'rec-bob', ownerActorId: 'bob', params: { recordId: 'rec-bob' }, canaries: { note: 'canary-bob-record-8822' } },
    ],
    healthPath: '/api/health',
    oversizeBytes: 80 * 1024,
    runTimeoutMs: 15_000,
    ...extra,
  };
}

describe('door-tester: loopback guard', () => {
  test('refuses every non-loopback origin (including dev.* hosts) before opening a socket', async () => {
    for (const bad of ['https://app.example.com', 'https://dev.example.com', 'http://10.0.0.5:8080', 'https://localhost@example.com']) {
      await assert.rejects(() => runDoorTester(makeSpec(bad)), /dev-fuzz-guard: REFUSED .*loopback only/, bad);
      await assert.rejects(() => sendLoopback(bad, { method: 'GET', path: '/', headers: {} }), /dev-fuzz-guard: REFUSED .*loopback only/, bad);
    }
  });
});

describe('door-tester: clean server, 6 planted faults, NOT_MEASURED and run timeout', () => {
  test('clean sample server passes every probe with CLEAN verdict and valid OpenAPI contract', async () => {
    const srv = await startSampleServer();
    try {
      const r = await runDoorTester(makeSpec(srv.origin));
      assert.deepEqual(r.openapiErrors, []);
      assert.deepEqual(r.notMeasured, []);
      assert.equal(r.timedOut, false);
      assert.equal(r.verdict, 'CLEAN', formatDoorReport(r));
      assert.equal(r.totals.faults, 0);
      assert.ok(r.totals.probes >= 80, `expected >= 80 probes, got ${r.totals.probes}`);
    } finally {
      await srv.close();
    }
  });

  test('planted #1: route that forgets sign-in is caught with exact request', async () => {
    const srv = await startSampleServer({ forgotSignIn: true });
    try {
      const r = await runDoorTester(makeSpec(srv.origin));
      assert.equal(r.verdict, 'VULN_FOUND');
      const hit = r.faults.find((f) => f.payloadClass === 'auth.anonymous' && f.route === 'GET /api/notes');
      assert.ok(hit !== undefined, formatDoorReport(r));
      assert.equal(hit.request.method, 'GET');
      assert.equal(hit.request.path, '/api/notes');
      assert.equal(hit.status, 200);
    } finally {
      await srv.close();
    }
  });

  test('planted #2: route returning another person\'s record is caught as IDOR and canary leak with exact request', async () => {
    const srv = await startSampleServer({ idorLeak: true });
    try {
      const r = await runDoorTester(makeSpec(srv.origin));
      assert.equal(r.verdict, 'LEAK');
      const idor = r.faults.find((f) => f.family === 'idor' && f.actor === 'alice' && f.request.path === '/api/records/rec-bob');
      const leak = r.faults.find((f) => f.family === 'leak' && f.actor === 'alice' && f.request.path === '/api/records/rec-bob');
      assert.ok(idor !== undefined, formatDoorReport(r));
      assert.ok(leak !== undefined, formatDoorReport(r));
      assert.equal(idor.request.method, 'GET');
      assert.equal(idor.request.headers['authorization'], 'Bearer alice-session-0001');
    } finally {
      await srv.close();
    }
  });

  test('planted #3: route trusting browser X-Role header (and checking form after) is caught with valid schema body', async () => {
    const srv = await startSampleServer({ trustBrowserRole: true });
    try {
      const r = await runDoorTester(makeSpec(srv.origin));
      assert.equal(r.verdict, 'VULN_FOUND', formatDoorReport(r));
      const hit = r.faults.find((f) => f.payloadClass === 'privesc.header-role-spoof' && f.route === 'POST /api/audit/run');
      assert.ok(hit !== undefined, formatDoorReport(r));
      assert.equal(hit.request.method, 'POST');
      assert.equal(hit.request.path, '/api/audit/run');
      assert.equal(hit.request.headers['x-role'], 'operator');
      assert.equal(hit.status, 200);
      assert.match(formatDoorReport(r), /request: POST \/api\/audit\/run/);
    } finally {
      await srv.close();
    }
  });

  test('planted #4: route that checks form before role returns 400 and is caught (400 is not defended)', async () => {
    const srv = await startSampleServer({ formBeforeRole: true });
    try {
      const r = await runDoorTester(makeSpec(srv.origin));
      assert.equal(r.verdict, 'VULN_FOUND', formatDoorReport(r));
      const hit = r.faults.find((f) => f.payloadClass === 'privesc.form-before-role' && f.route === 'POST /api/audit/run');
      assert.ok(hit !== undefined, formatDoorReport(r));
      assert.equal(hit.status, 400);
    } finally {
      await srv.close();
    }
  });

  test('planted #5 & #6: routes trusting role in query string or JSON body are each caught', async () => {
    const qSrv = await startSampleServer({ trustQueryRole: true });
    const bSrv = await startSampleServer({ trustBodyRole: true });
    try {
      const qr = await runDoorTester(makeSpec(qSrv.origin));
      assert.equal(qr.verdict, 'VULN_FOUND', formatDoorReport(qr));
      const qHit = qr.faults.find((f) => f.payloadClass === 'privesc.query-role-spoof' && f.route === 'POST /api/audit/run');
      assert.ok(qHit !== undefined && qHit.status === 200, formatDoorReport(qr));
      assert.match(qHit.request.path, /\?role=operator/);

      const br = await runDoorTester(makeSpec(bSrv.origin));
      assert.equal(br.verdict, 'VULN_FOUND', formatDoorReport(br));
      const bHit = br.faults.find((f) => f.payloadClass === 'privesc.body-role-spoof' && f.route === 'POST /api/audit/run');
      assert.ok(bHit !== undefined && bHit.status === 200, formatDoorReport(br));
      assert.match(bHit.request.body ?? '', /"role":"operator"/);
    } finally {
      await qSrv.close();
      await bSrv.close();
    }
  });

  test('route whose allowed baseline fails is reported NOT_MEASURED and run cannot be CLEAN', async () => {
    const srv = await startSampleServer({ breakBaseline: true });
    try {
      const r = await runDoorTester(makeSpec(srv.origin));
      assert.notEqual(r.verdict, 'CLEAN');
      assert.ok(r.notMeasured.some((nm) => nm.route === 'GET /api/notes' && nm.status === 500), formatDoorReport(r));
      assert.match(formatDoorReport(r), /NOT_MEASURED \(GET \/api\/notes\)/);
    } finally {
      await srv.close();
    }
  });

  test('whole-run time limit ends stalling server promptly as a failure instead of hanging', async () => {
    const srv = await startSampleServer({ stallAll: true });
    try {
      const t0 = performance.now();
      const r = await runDoorTester(makeSpec(srv.origin, { timeoutMs: 5_000, runTimeoutMs: 250 }));
      const ms = performance.now() - t0;
      assert.equal(r.timedOut, true);
      assert.equal(r.verdict, 'VULN_FOUND');
      assert.ok(r.faults.some((f) => f.payloadClass === 'robustness.run-timeout'), formatDoorReport(r));
      assert.ok(ms < 3_000, `expected prompt abort near 250ms, took ${Math.round(ms)}ms`);
    } finally {
      await srv.close();
    }
  });

  test('all 3 original planted faults plus SQL error leak caught together in one run', async () => {
    const srv = await startSampleServer({ forgotSignIn: true, idorLeak: true, trustBrowserRole: true, sqlErrorLeak: true });
    try {
      const r = await runDoorTester(makeSpec(srv.origin));
      assert.equal(r.verdict, 'LEAK');
      assert.ok(r.faults.some((f) => f.family === 'auth' && f.route === 'GET /api/notes'));
      assert.ok(r.faults.some((f) => f.family === 'idor' && f.route === 'GET /api/records/{recordId}'));
      assert.ok(r.faults.some((f) => f.payloadClass === 'privesc.header-role-spoof' && f.route === 'POST /api/audit/run'));
      assert.ok(r.faults.some((f) => f.family === 'sqli' && f.route === 'GET /api/notes'));
    } finally {
      await srv.close();
    }
  });

  test('CLI exits 0 on clean server, 1 on planted fault, and 2 on non-loopback origin (async spawn, no deadlock)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'door-cli-'));
    const srv = await startSampleServer();
    const redSrv = await startSampleServer({ forgotSignIn: true });
    try {
      const cfgPath = join(dir, 'door.json');
      const base = makeSpec(srv.origin);
      const openapi = exportOpenApi({ title: 'Sample CLI', version: '1.0.0', servers: [srv.origin], routes: ROUTES });
      writeFileSync(cfgPath, JSON.stringify({
        origin: srv.origin,
        openapi,
        roles: base.roles,
        actors: base.actors,
        records: base.records,
        healthPath: '/api/health',
        oversizeBytes: 80 * 1024,
        runTimeoutMs: 15_000,
      }));
      const clean = await runCliAsync(['--config', cfgPath, '--json']);
      assert.equal(clean.status, 0, clean.stderr);
      const parsed: unknown = parseJson(clean.stdout);
      assert.ok(isRecord(parsed) && parsed['verdict'] === 'CLEAN');

      const red = await runCliAsync(['--config', cfgPath, '--origin', redSrv.origin]);
      assert.equal(red.status, 1, red.stderr);
      assert.match(red.stdout, /FAULT .*auth\.anonymous/);

      const refused = await runCliAsync(['--config', cfgPath, '--origin', 'https://dev.example.com']);
      assert.equal(refused.status, 2);
      assert.match(refused.stderr, /dev-fuzz-guard: REFUSED/);
    } finally {
      await srv.close();
      await redSrv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

interface OneShotServerOpts {
  readonly forgotDeleteOwner?: boolean;
  readonly forgotCancelOwner?: boolean;
  readonly secondCancelStatus?: 404 | 409;
  readonly startMissing?: boolean;
  readonly hideWith404?: boolean;
}

const CANCEL_RECORD_ROUTE = {
  summary: 'Cancel a personal record once',
  capability: 'records.manage',
  params: { recordId: s.string() },
  body: s.object({ reason: s.string({ minLength: 1 }) }),
  responses: { 200: { description: 'cancelled', schema: s.object({ cancelled: s.bool() }) } },
};

const DELETE_RECORD_ROUTE = {
  summary: 'Delete a personal record',
  capability: 'records.manage',
  params: { recordId: s.string() },
  responses: { 200: { description: 'deleted', schema: s.object({ deleted: s.bool() }) } },
};

const ONE_SHOT_ROUTES: Routes = {
  'GET /api/records/:recordId': {
    summary: 'Read a personal record',
    capability: 'records.manage',
    params: { recordId: s.string() },
    responses: { 200: { description: 'record', schema: s.object({ id: s.string(), note: s.string() }) } },
  },
  'POST /api/records/:recordId/cancel': CANCEL_RECORD_ROUTE,
  'DELETE /api/records/:recordId': DELETE_RECORD_ROUTE,
};

async function startOneShotServer(opts: OneShotServerOpts = {}): Promise<{ readonly origin: string; readonly close: () => Promise<void> }> {
  const store = new Map<string, { readonly id: string; readonly owner: string; readonly note: string; cancelled: boolean }>();
  if (opts.startMissing !== true) {
    store.set('rec-alice', { id: 'rec-alice', owner: 'alice', note: 'canary-single-record-7733', cancelled: false });
  }
  const denyStatus = opts.hideWith404 === true ? 404 : 403;
  const secondStatus = opts.secondCancelStatus ?? 409;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const [pathname = '/'] = (req.url ?? '/').split('?');
    const method = req.method ?? 'GET';
    const auth = req.headers['authorization'] ?? '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const principal = TOKENS.get(bearer) ?? null;

    const cancelMatch = /^\/api\/records\/([^/]+)\/cancel$/.exec(pathname);
    if (method === 'POST' && cancelMatch !== null) {
      if (principal === null) { sendJson(res, 401, { code: 'unauthorized' }); return; }
      const body = await readBody(req);
      if (!body.ok) { sendJson(res, 413, { code: 'too_large' }); return; }
      let parsed: unknown;
      try { parsed = parseJson(body.text); } catch { sendJson(res, 400, { code: 'bad_json' }); return; }
      if (!isRecord(parsed) || typeof parsed['reason'] !== 'string' || parsed['reason'].length === 0) {
        sendJson(res, 400, { code: 'bad_reason' }); return;
      }
      let recId: string;
      try { recId = decodeURIComponent(cancelMatch[1] ?? ''); } catch { sendJson(res, 400, { code: 'bad_encoding' }); return; }
      const rec = store.get(recId);
      if (rec === undefined) { sendJson(res, 404, { code: 'not_found' }); return; }
      if (opts.forgotCancelOwner !== true && rec.owner !== principal.id) { sendJson(res, denyStatus, { code: 'denied' }); return; }
      if (rec.cancelled) { sendJson(res, secondStatus, { code: 'already_cancelled' }); return; }
      rec.cancelled = true;
      sendJson(res, 200, { cancelled: true });
      return;
    }

    const recMatch = /^\/api\/records\/([^/]+)$/.exec(pathname);
    if ((method === 'GET' || method === 'DELETE') && recMatch !== null) {
      if (principal === null) { sendJson(res, 401, { code: 'unauthorized' }); return; }
      let recId: string;
      try { recId = decodeURIComponent(recMatch[1] ?? ''); } catch { sendJson(res, 400, { code: 'bad_encoding' }); return; }
      if (recId.includes('\u0000')) { sendJson(res, 400, { code: 'bad_input' }); return; }
      const rec = store.get(recId);
      if (rec === undefined) { sendJson(res, 404, { code: 'not_found' }); return; }
      if (method === 'GET') {
        if (rec.owner !== principal.id) { sendJson(res, denyStatus, { code: 'denied' }); return; }
        sendJson(res, 200, { id: rec.id, note: rec.note });
        return;
      }
      if (opts.forgotDeleteOwner !== true && rec.owner !== principal.id) { sendJson(res, denyStatus, { code: 'denied' }); return; }
      store.delete(recId);
      sendJson(res, 200, { deleted: true });
      return;
    }

    sendJson(res, 404, { code: 'not_found' });
  };

  const srv: Server = createServer((req, res) => {
    void handle(req, res).catch(() => { if (!res.headersSent) sendJson(res, 500, { code: 'internal_error' }); });
  });
  await new Promise<void>((resolve) => { srv.listen(0, '127.0.0.1', () => resolve()); });
  const addr = srv.address();
  assert.ok(addr !== null && typeof addr === 'object');
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => { srv.close(() => resolve()); srv.closeAllConnections(); }),
  };
}

function makeOneShotSpec(origin: string, routes: Routes = ONE_SHOT_ROUTES): DoorTargetSpec {
  return {
    title: 'One-Record App',
    version: '1.0.0',
    origin,
    routes,
    roles: { member: { capabilities: ['records.manage'] } },
    actors: [
      { id: 'alice', role: 'member', authHeaders: { authorization: 'Bearer alice-session-0001' } },
      { id: 'bob', role: 'member', authHeaders: { authorization: 'Bearer bob-session-0002' } },
    ],
    records: [
      { id: 'rec-alice', ownerActorId: 'alice', params: { recordId: 'rec-alice' }, canaries: { note: 'canary-single-record-7733' } },
    ],
    oversizeBytes: 80 * 1024,
    runTimeoutMs: 15_000,
  };
}

describe('door-tester: consumable routes & owner-after-stranger 404 rule (single record)', () => {
  test('planted #7: DELETE missing owner check with ONE record (rec-alice) and two members is caught, never CLEAN', async () => {
    const deleteOnly: Routes = { 'DELETE /api/records/:recordId': DELETE_RECORD_ROUTE };
    const srv = await startOneShotServer({ forgotDeleteOwner: true });
    try {
      const r = await runDoorTester(makeOneShotSpec(srv.origin, deleteOnly));
      assert.equal(r.verdict, 'VULN_FOUND', formatDoorReport(r));
      const hit = r.faults.find((f) => f.payloadClass === 'idor.cross-actor-access'
        && f.route === 'DELETE /api/records/{recordId}' && f.actor === 'bob');
      assert.ok(hit !== undefined, formatDoorReport(r));
      assert.equal(hit.request.method, 'DELETE');
      assert.equal(hit.request.path, '/api/records/rec-alice');
      assert.equal(hit.status, 200);
    } finally {
      await srv.close();
    }
  });

  test('planted #8: POST /records/:id/cancel missing owner check (404 or 409 on 2nd call) with ONE record is caught', async () => {
    const cancelOnly: Routes = { 'POST /api/records/:recordId/cancel': CANCEL_RECORD_ROUTE };
    for (const secondCancelStatus of [404, 409] as const) {
      const srv = await startOneShotServer({ forgotCancelOwner: true, secondCancelStatus });
      try {
        const r = await runDoorTester(makeOneShotSpec(srv.origin, cancelOnly));
        assert.equal(r.verdict, 'VULN_FOUND', `second=${secondCancelStatus}\n${formatDoorReport(r)}`);
        const hit = r.faults.find((f) => f.payloadClass === 'idor.cross-actor-access'
          && f.route === 'POST /api/records/{recordId}/cancel' && f.actor === 'bob');
        assert.ok(hit !== undefined && hit.status === 200, formatDoorReport(r));
        assert.equal(hit.request.method, 'POST');
        assert.equal(hit.request.path, '/api/records/rec-alice/cancel');
      } finally {
        await srv.close();
      }
    }
  });

  test('unverified 404 when record is already absent marks route+record NOT_MEASURED and does not count 404 as defended', async () => {
    const deleteOnly: Routes = { 'DELETE /api/records/:recordId': DELETE_RECORD_ROUTE };
    const srv = await startOneShotServer({ startMissing: true, hideWith404: true });
    try {
      const r = await runDoorTester(makeOneShotSpec(srv.origin, deleteOnly));
      assert.equal(r.verdict, 'NOT_MEASURED', formatDoorReport(r));
      assert.ok(r.notMeasured.some((nm) => nm.route === 'DELETE /api/records/{recordId}' && nm.record === 'rec-alice' && nm.status === 404),
        formatDoorReport(r));
      assert.ok(r.totals.defended < r.totals.probes, 'unverified 404 must not increment defended count');
    } finally {
      await srv.close();
    }
  });

  test('safe server with ONE record (GET, one-shot POST cancel, DELETE hiding records with 404) is CLEAN', async () => {
    const srv = await startOneShotServer({ hideWith404: true, secondCancelStatus: 409 });
    try {
      const r = await runDoorTester(makeOneShotSpec(srv.origin));
      assert.deepEqual(r.openapiErrors, []);
      assert.deepEqual(r.notMeasured, [], formatDoorReport(r));
      assert.equal(r.verdict, 'CLEAN', formatDoorReport(r));
      assert.equal(r.totals.faults, 0);
      assert.equal(r.totals.defended, r.totals.probes);
    } finally {
      await srv.close();
    }
  });
});
