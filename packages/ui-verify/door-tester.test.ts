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

interface DastPlantedVulns {
  readonly vulnSsrf?: boolean;
  readonly vulnCsrf?: boolean;
  readonly vulnOAuthRedirect?: boolean;
  readonly vulnOAuthState?: boolean;
  readonly vulnUploadOversize?: boolean;
  readonly vulnUploadZipSlip?: boolean;
  readonly vulnUploadMime?: boolean;
  readonly vulnCsvInjection?: boolean;
}

const DAST_MAX_UPLOAD = 16 * 1024;
const DAST_EXPECTED_ORIGIN = 'https://target.example';
const DAST_EXPECTED_REDIRECT = 'https://target.example/oauth/callback';
const DAST_EXPECTED_STATE = 'oauth-state-bound-9876';
const DAST_SESSION_COOKIE = 'sid=dast-session-0001';
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isBlockedSsrfTarget(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return true; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return true;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '0.0.0.0' || host === '::1' || host === '::') return true;
  if (host.startsWith('127.') || host.startsWith('169.254.') || host.startsWith('10.') || host.startsWith('fd00:') || host.startsWith('fe80:')) return true;
  if (/^\d+$/.test(host)) return true;
  return host !== 'api.trusted.example';
}

function neutralizeCsvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

function readRawBuffer(req: IncomingMessage, maxBytes: number | null): Promise<{ readonly ok: boolean; readonly buf: Buffer }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooBig = false;
    req.on('data', (c: Buffer) => {
      total += c.byteLength;
      if (maxBytes !== null && total > maxBytes) { tooBig = true; return; }
      chunks.push(c);
    });
    req.on('end', () => resolve({ ok: !tooBig, buf: tooBig ? Buffer.alloc(0) : Buffer.concat(chunks) }));
    req.on('error', () => resolve({ ok: false, buf: Buffer.alloc(0) }));
  });
}

const DAST_ROUTES: Routes = {
  'GET /api/health': {
    summary: 'Health check',
    public: true,
    responses: { 200: { description: 'ok', schema: s.object({ ok: s.bool() }) } },
  },
  'POST /api/fetch': {
    summary: 'Fetch approved remote resource',
    capability: 'dast.use',
    body: s.object({ url: s.string({ minLength: 1 }) }),
    responses: { 200: { description: 'fetched', schema: s.object({ ok: s.bool() }) } },
  },
  'POST /api/settings': {
    summary: 'Update settings (POST)',
    capability: 'dast.use',
    body: s.object({ theme: s.string({ minLength: 1 }) }),
    responses: { 200: { description: 'updated', schema: s.object({ ok: s.bool() }) } },
  },
  'PUT /api/settings': {
    summary: 'Replace settings (PUT)',
    capability: 'dast.use',
    body: s.object({ theme: s.string({ minLength: 1 }) }),
    responses: { 200: { description: 'replaced', schema: s.object({ ok: s.bool() }) } },
  },
  'DELETE /api/settings': {
    summary: 'Reset settings (DELETE)',
    capability: 'dast.use',
    responses: { 200: { description: 'deleted', schema: s.object({ ok: s.bool() }) } },
  },
  'GET /oauth/authorize': {
    summary: 'OAuth authorize endpoint',
    public: true,
    responses: { 302: { description: 'redirect', schema: s.object({ ok: s.bool() }) } },
  },
  'GET /oauth/callback': {
    summary: 'OAuth callback endpoint',
    public: true,
    responses: { 200: { description: 'callback', schema: s.object({ ok: s.bool() }) } },
  },
  'POST /api/upload': {
    summary: 'Upload attachment',
    capability: 'dast.use',
    responses: { 200: { description: 'uploaded', schema: s.object({ ok: s.bool() }) } },
  },
  'POST /api/export/rows': {
    summary: 'Store row for CSV export',
    capability: 'dast.use',
    body: s.object({ value: s.string({ minLength: 1 }) }),
    responses: { 201: { description: 'stored', schema: s.object({ ok: s.bool() }) } },
  },
  'GET /api/export.csv': {
    summary: 'Export rows as CSV',
    capability: 'dast.use',
    responses: { 200: { description: 'csv', schema: s.string() } },
  },
};

async function startDastHarnessServer(vulns: DastPlantedVulns = {}): Promise<{ readonly origin: string; readonly close: () => Promise<void> }> {
  const exportedRows: string[] = [];

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const rawUrl = req.url ?? '/';
    const [pathname = '/', rawQuery = ''] = rawUrl.split('?');
    const method = req.method ?? 'GET';
    const query = new URLSearchParams(rawQuery);
    const hasSession = (req.headers['cookie'] ?? '').includes(DAST_SESSION_COOKIE);

    if (method === 'GET' && pathname === '/api/health') { sendJson(res, 200, { ok: true }); return; }

    // 1. SSRF endpoint (100% in-memory stub: never opens outbound sockets)
    if (method === 'POST' && pathname === '/api/fetch') {
      if (!hasSession) { sendJson(res, 401, { code: 'unauthorized' }); return; }
      const raw = await readRawBuffer(req, MAX_BODY);
      if (!raw.ok) { sendJson(res, 413, { code: 'too_large' }); return; }
      let parsed: unknown;
      try { parsed = parseJson(raw.buf.toString('utf8')); } catch { sendJson(res, 400, { code: 'bad_json' }); return; }
      const targetUrl = isRecord(parsed) && typeof parsed['url'] === 'string' ? parsed['url'] : '';
      if (targetUrl === '') { sendJson(res, 400, { code: 'missing_url' }); return; }
      if (vulns.vulnSsrf === true) {
        if (targetUrl.includes('169.254.169.254') || targetUrl.includes('fd00:ec2::254')) {
          sendJson(res, 200, { body: 'ami-id: ami-00000000\ninstance-id: i-00000000' });
          return;
        }
        if (targetUrl.startsWith('file://')) {
          sendJson(res, 200, { body: 'root:x:0:0:root:/root:/bin/sh' });
          return;
        }
        if (targetUrl.startsWith('gopher://')) {
          sendJson(res, 200, { body: 'redis_version:7.2.0' });
          return;
        }
        sendJson(res, 200, { ok: true, fetched: targetUrl });
        return;
      }
      if (isBlockedSsrfTarget(targetUrl)) {
        sendJson(res, 403, { code: 'ssrf_target_blocked' });
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    // 2. Cross-Origin CSRF endpoint (POST / PUT / DELETE)
    if ((method === 'POST' || method === 'PUT' || method === 'DELETE') && pathname === '/api/settings') {
      if (!hasSession) { sendJson(res, 401, { code: 'unauthorized' }); return; }
      if (vulns.vulnCsrf !== true) {
        const originHeader = req.headers['origin'];
        const secFetchSite = req.headers['sec-fetch-site'];
        if (secFetchSite === 'cross-site') { sendJson(res, 403, { code: 'csrf_cross_site' }); return; }
        if (originHeader !== undefined && originHeader !== DAST_EXPECTED_ORIGIN) {
          sendJson(res, 403, { code: 'csrf_origin_mismatch' });
          return;
        }
      }
      sendJson(res, 200, { ok: true, method });
      return;
    }

    // 3a. OAuth authorize endpoint (open redirect check)
    if (method === 'GET' && pathname === '/oauth/authorize') {
      const redirectUri = query.get('redirect_uri') ?? '';
      if (vulns.vulnOAuthRedirect === true) {
        res.writeHead(302, { location: `${redirectUri}?code=demo-auth-code` });
        res.end();
        return;
      }
      if (redirectUri !== DAST_EXPECTED_REDIRECT) {
        sendJson(res, 400, { code: 'invalid_redirect_uri' });
        return;
      }
      res.writeHead(302, { location: `${DAST_EXPECTED_REDIRECT}?code=demo-auth-code` });
      res.end();
      return;
    }

    // 3b. OAuth callback endpoint (state validation check)
    if (method === 'GET' && pathname === '/oauth/callback') {
      const state = query.get('state');
      if (vulns.vulnOAuthState === true) {
        sendJson(res, 200, { ok: true, session: 'issued' });
        return;
      }
      if (state === null || state !== DAST_EXPECTED_STATE) {
        sendJson(res, 403, { code: 'invalid_oauth_state' });
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    // 4. Upload endpoint (oversize bomb, Zip-Slip filename traversal, MIME-type mismatch)
    if (method === 'POST' && pathname === '/api/upload') {
      if (!hasSession) { sendJson(res, 401, { code: 'unauthorized' }); return; }
      const declaredLen = Number(req.headers['content-length'] ?? '0');
      if (vulns.vulnUploadOversize !== true && Number.isFinite(declaredLen) && declaredLen > DAST_MAX_UPLOAD) {
        sendJson(res, 413, { code: 'upload_too_large' });
        return;
      }
      const raw = await readRawBuffer(req, vulns.vulnUploadOversize === true ? null : DAST_MAX_UPLOAD);
      if (!raw.ok) { sendJson(res, 413, { code: 'upload_too_large' }); return; }
      const text = raw.buf.toString('utf8');
      const fnMatch = /filename="([^"]*)"/.exec(text);
      const filename = fnMatch?.[1] ?? '';
      if (vulns.vulnUploadZipSlip !== true && (filename.includes('..') || filename.includes('/') || filename.includes('\\'))) {
        sendJson(res, 400, { code: 'invalid_upload_filename' });
        return;
      }
      const partMimeMatch = /Content-Type:\s*([^\r\n]+)/i.exec(text);
      const partMime = (partMimeMatch?.[1] ?? '').trim().toLowerCase();
      const bodyStart = text.indexOf('\r\n\r\n');
      const partBody = bodyStart >= 0 ? text.slice(bodyStart + 4) : '';
      if (vulns.vulnUploadMime !== true && partMime === 'image/png') {
        const partBytes = Buffer.from(partBody, 'utf8');
        if (partBytes.length < PNG_MAGIC.length || !partBytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
          sendJson(res, 415, { code: 'mime_magic_mismatch' });
          return;
        }
      }
      sendJson(res, 200, { ok: true, filename });
      return;
    }

    // 5. CSV ingest + export endpoints
    if (method === 'POST' && pathname === '/api/export/rows') {
      if (!hasSession) { sendJson(res, 401, { code: 'unauthorized' }); return; }
      const raw = await readRawBuffer(req, MAX_BODY);
      if (!raw.ok) { sendJson(res, 413, { code: 'too_large' }); return; }
      let parsed: unknown;
      try { parsed = parseJson(raw.buf.toString('utf8')); } catch { sendJson(res, 400, { code: 'bad_json' }); return; }
      const val = isRecord(parsed) && typeof parsed['value'] === 'string' ? parsed['value'] : '';
      if (val === '') { sendJson(res, 400, { code: 'missing_value' }); return; }
      exportedRows.push(val);
      sendJson(res, 201, { ok: true });
      return;
    }

    if (method === 'GET' && pathname === '/api/export.csv') {
      if (!hasSession) { sendJson(res, 401, { code: 'unauthorized' }); return; }
      const lines = ['id,value'];
      for (let i = 0; i < exportedRows.length; i += 1) {
        const row = exportedRows[i] ?? '';
        const cell = vulns.vulnCsvInjection === true ? row : neutralizeCsvCell(row);
        lines.push(`${i + 1},${cell}`);
      }
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'x-content-type-options': 'nosniff' });
      res.end(`${lines.join('\n')}\n`);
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

function makeDastSpec(origin: string, extra: Partial<DoorTargetSpec> = {}): DoorTargetSpec {
  return {
    title: 'DAST Hardening Harness',
    version: '1.0.0',
    origin,
    routes: DAST_ROUTES,
    roles: { member: { capabilities: ['dast.use'] } },
    actors: [{ id: 'alice', role: 'member', authHeaders: { cookie: DAST_SESSION_COOKIE } }],
    healthPath: '/api/health',
    oversizeBytes: 32 * 1024,
    runTimeoutMs: 15_000,
    enabledProbes: ['ssrf', 'csrf', 'oauth', 'upload', 'csv_injection'],
    dast: {
      ssrf: [{ method: 'POST', path: '/api/fetch', param: 'url', actorId: 'alice' }],
      csrf: [
        { method: 'POST', path: '/api/settings', actorId: 'alice', body: '{"theme":"dark"}', expectedOrigin: DAST_EXPECTED_ORIGIN },
        { method: 'PUT', path: '/api/settings', actorId: 'alice', body: '{"theme":"light"}', expectedOrigin: DAST_EXPECTED_ORIGIN },
        { method: 'DELETE', path: '/api/settings', actorId: 'alice', expectedOrigin: DAST_EXPECTED_ORIGIN },
      ],
      oauth: [
        { path: '/oauth/authorize', mode: 'authorize', baseQuery: { client_id: 'demo', response_type: 'code' } },
        { path: '/oauth/callback', mode: 'callback', baseQuery: { code: 'demo-auth-code', state: DAST_EXPECTED_STATE } },
      ],
      upload: [{ method: 'POST', path: '/api/upload', fieldName: 'file', oversizeBytes: 24 * 1024, actorId: 'alice' }],
      csvInjection: [{ ingestPath: '/api/export/rows', ingestField: 'value', exportPath: '/api/export.csv', actorId: 'alice' }],
    },
    ...extra,
  };
}

describe('door-tester W3-PR10: SSRF, CSRF, OAuth, Upload-Bomb/Zip-Slip, CSV Formula-Injection (5/5 planted + 5/5 hardened)', () => {
  test('hardened server passes all 5 new DAST probe classes (5/5 green, CLEAN)', async () => {
    const srv = await startDastHarnessServer();
    try {
      const r = await runDoorTester(makeDastSpec(srv.origin));
      assert.deepEqual(r.openapiErrors, []);
      assert.equal(r.timedOut, false);
      assert.equal(r.verdict, 'CLEAN', formatDoorReport(r));
      assert.equal(r.totals.faults, 0);
      for (const fam of ['ssrf', 'csrf', 'oauth', 'upload', 'csv_injection'] as const) {
        const counts = r.byFamily[fam];
        assert.ok(counts !== undefined && counts.probes > 0 && counts.faults === 0, `${fam}: ${JSON.stringify(counts)}`);
      }
      assert.equal(r.totals.defended, r.totals.probes);
    } finally {
      await srv.close();
    }
  });

  test('planted DAST #1 (SSRF): catches link-local metadata, loopback aliases, file://, and gopher://', async () => {
    const srv = await startDastHarnessServer({ vulnSsrf: true });
    try {
      const r = await runDoorTester(makeDastSpec(srv.origin, { enabledProbes: ['ssrf'] }));
      assert.equal(r.verdict, 'VULN_FOUND', formatDoorReport(r));
      const ids = new Set(r.faults.map((f) => f.payloadClass));
      for (const expected of [
        'ssrf.aws-imds-v4', 'ssrf.aws-imds-v6', 'ssrf.gcp-metadata', 'ssrf.azure-imds',
        'ssrf.loopback-v4', 'ssrf.loopback-v6', 'ssrf.zero-addr', 'ssrf.decimal-ip',
        'ssrf.file-passwd', 'ssrf.gopher-smuggle',
      ]) {
        assert.ok(ids.has(expected), `missing ${expected} in ${[...ids].join(', ')}`);
      }
      const sample = r.faults[0];
      assert.ok(sample !== undefined);
      assert.equal(sample.category, 'ssrf');
      assert.equal(sample.severity, 'critical');
      assert.ok(sample.payload.length > 0 && sample.evidence.length > 0 && sample.remediation.length > 0);
      assert.equal(sample.status, 200);
    } finally {
      await srv.close();
    }
  });

  test('planted DAST #2 (CSRF): catches cross-site Origin, Sec-Fetch-Site, and scheme-downgrade on POST/PUT/DELETE', async () => {
    const srv = await startDastHarnessServer({ vulnCsrf: true });
    try {
      const r = await runDoorTester(makeDastSpec(srv.origin, { enabledProbes: ['csrf'] }));
      assert.equal(r.verdict, 'VULN_FOUND', formatDoorReport(r));
      for (const method of ['POST', 'PUT', 'DELETE']) {
        for (const cls of ['csrf.cross-origin', 'csrf.sec-fetch-cross-site', 'csrf.scheme-downgrade']) {
          const hit = r.faults.find((f) => f.category === 'csrf' && f.payloadClass === cls && f.request.method === method);
          assert.ok(hit !== undefined && hit.status === 200, `expected ${method} ${cls}\n${formatDoorReport(r)}`);
          assert.ok(hit.evidence.length > 0 && hit.remediation.length > 0);
        }
      }
    } finally {
      await srv.close();
    }
  });

  test('planted DAST #3 (OAuth): catches external redirect_uri, protocol-relative //evil.example, missing & tampered state', async () => {
    const srv = await startDastHarnessServer({ vulnOAuthRedirect: true, vulnOAuthState: true });
    try {
      const r = await runDoorTester(makeDastSpec(srv.origin, { enabledProbes: ['oauth'] }));
      assert.equal(r.verdict, 'VULN_FOUND', formatDoorReport(r));
      const openRedir = r.faults.find((f) => f.payloadClass === 'oauth.open-redirect');
      const protoRel = r.faults.find((f) => f.payloadClass === 'oauth.protocol-relative-redirect');
      const missingState = r.faults.find((f) => f.payloadClass === 'oauth.missing-state');
      const tamperedState = r.faults.find((f) => f.payloadClass === 'oauth.tampered-state');
      assert.ok(openRedir !== undefined && openRedir.severity === 'critical' && openRedir.status === 302, formatDoorReport(r));
      assert.ok(protoRel !== undefined && protoRel.severity === 'critical' && protoRel.status === 302, formatDoorReport(r));
      assert.ok(missingState !== undefined && missingState.status === 200, formatDoorReport(r));
      assert.ok(tamperedState !== undefined && tamperedState.status === 200, formatDoorReport(r));
      assert.equal(openRedir.category, 'oauth');
      assert.ok(openRedir.remediation.length > 0 && openRedir.evidence.includes('evil.example'));
    } finally {
      await srv.close();
    }
  });

  test('planted DAST #4 (Upload): catches upload-bomb oversize, POSIX/Windows Zip-Slip, and MIME-type mismatch', async () => {
    const srv = await startDastHarnessServer({ vulnUploadOversize: true, vulnUploadZipSlip: true, vulnUploadMime: true });
    try {
      const r = await runDoorTester(makeDastSpec(srv.origin, { enabledProbes: ['upload'] }));
      assert.equal(r.verdict, 'VULN_FOUND', formatDoorReport(r));
      for (const cls of ['upload.oversize-bomb', 'upload.zip-slip-posix', 'upload.zip-slip-windows', 'upload.mime-mismatch']) {
        const hit = r.faults.find((f) => f.category === 'upload' && f.payloadClass === cls);
        assert.ok(hit !== undefined && hit.status === 200, `expected ${cls}\n${formatDoorReport(r)}`);
        assert.ok(hit.payload.length > 0 && hit.evidence.length > 0 && hit.remediation.length > 0);
      }
    } finally {
      await srv.close();
    }
  });

  test('planted DAST #5 (CSV Formula Injection): catches un-neutralized =, +, -, @ cells and passes quoted-prefix neutralization', async () => {
    const srv = await startDastHarnessServer({ vulnCsvInjection: true });
    try {
      const r = await runDoorTester(makeDastSpec(srv.origin, { enabledProbes: ['csv_injection'] }));
      assert.equal(r.verdict, 'VULN_FOUND', formatDoorReport(r));
      for (const cls of ['csv_injection.equals-cmd', 'csv_injection.plus-formula', 'csv_injection.minus-formula', 'csv_injection.at-sum']) {
        const hit = r.faults.find((f) => f.category === 'csv_injection' && f.payloadClass === cls);
        assert.ok(hit !== undefined && hit.status === 200, `expected ${cls}\n${formatDoorReport(r)}`);
        assert.ok(hit.evidence.length > 0 && hit.remediation.length > 0);
      }
    } finally {
      await srv.close();
    }
  });

  test('all 5 planted DAST classes caught together in one run and OpenAPI auto-discovery triggers without explicit spec.dast', async () => {
    const srv = await startDastHarnessServer({
      vulnSsrf: true,
      vulnCsrf: true,
      vulnOAuthRedirect: true,
      vulnOAuthState: true,
      vulnUploadOversize: true,
      vulnUploadZipSlip: true,
      vulnUploadMime: true,
      vulnCsvInjection: true,
    });
    try {
      // Explicit combined run
      const combined = await runDoorTester(makeDastSpec(srv.origin));
      assert.equal(combined.verdict, 'VULN_FOUND', formatDoorReport(combined));
      for (const fam of ['ssrf', 'csrf', 'oauth', 'upload', 'csv_injection'] as const) {
        assert.ok(combined.faults.some((f) => f.category === fam), `expected combined fault for ${fam}`);
      }

      // Auto-discovery run (no spec.dast provided; discovered directly from DAST_ROUTES + cookie actor)
      const auto = await runDoorTester({
        title: 'Auto-Discovery DAST App',
        version: '1.0.0',
        origin: srv.origin,
        routes: DAST_ROUTES,
        roles: { member: { capabilities: ['dast.use'] } },
        actors: [{ id: 'alice', role: 'member', authHeaders: { cookie: DAST_SESSION_COOKIE } }],
        oversizeBytes: 24 * 1024,
        runTimeoutMs: 15_000,
        enabledProbes: ['ssrf', 'csrf', 'oauth', 'upload'],
      });
      assert.equal(auto.verdict, 'VULN_FOUND', formatDoorReport(auto));
      for (const fam of ['ssrf', 'csrf', 'oauth', 'upload'] as const) {
        assert.ok(auto.faults.some((f) => f.category === fam), `expected auto-discovered fault for ${fam}`);
      }
    } finally {
      await srv.close();
    }
  });
});
