// Proves door-tester on a real loopback HTTP sample server with three planted faults:
// 1. A route that forgets the sign-in check -> caught (auth.anonymous)
// 2. A route that returns another person's record -> caught (idor + canary leak)
// 3. A route that trusts a role sent by the browser -> caught (privesc.header-role-spoof)
// Also proves loopback-only enforcement through dev-fuzz-guard (refuses dev.* and external hosts) and CLI exit codes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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

const CLI = fileURLToPath(new URL('../../bin/siso-door-tester.ts', import.meta.url));
const MAX_BODY = 64 * 1024;

interface PlantedFaults {
  readonly forgotSignIn?: boolean;
  readonly idorLeak?: boolean;
  readonly trustBrowserRole?: boolean;
  readonly sqlErrorLeak?: boolean;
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

async function startSampleServer(faults: PlantedFaults = {}): Promise<{ readonly origin: string; readonly close: () => Promise<void> }> {
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const rawUrl = req.url ?? '/';
    const [pathname = '/', rawQuery = ''] = rawUrl.split('?');
    const method = req.method ?? 'GET';

    if (method === 'GET' && pathname === '/api/health') { sendJson(res, 200, { ok: true }); return; }

    const auth = req.headers['authorization'] ?? '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const principal = TOKENS.get(bearer) ?? null;

    if (method === 'GET' && pathname === '/api/notes') {
      if (!faults.forgotSignIn && principal === null) { sendJson(res, 401, { code: 'unauthorized' }); return; }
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
      const rawHeader = req.headers['x-role'];
      const spoofedCaps = faults.trustBrowserRole && typeof rawHeader === 'string' ? ROLE_CAPS.get(rawHeader) : undefined;
      const effectiveCaps = spoofedCaps ?? principal.caps;
      if (!effectiveCaps.has('audit.run')) { sendJson(res, 403, { code: 'forbidden' }); return; }
      const target = parsed['target'];
      if (typeof target !== 'string' || target.length === 0 || target.includes('\u0000')) {
        sendJson(res, 400, { code: 'bad_target' }); return;
      }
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
    close: () => new Promise<void>((resolve) => { srv.close(() => resolve()); }),
  };
}

function makeSpec(origin: string): DoorTargetSpec {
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

describe('door-tester: clean server and 3 planted faults', () => {
  test('clean sample server passes every probe with CLEAN verdict and valid OpenAPI contract', async () => {
    const srv = await startSampleServer();
    try {
      const r = await runDoorTester(makeSpec(srv.origin));
      assert.deepEqual(r.openapiErrors, []);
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

  test('planted #3: route that trusts a role sent by the browser is caught with exact spoofed request', async () => {
    const srv = await startSampleServer({ trustBrowserRole: true });
    try {
      const r = await runDoorTester(makeSpec(srv.origin));
      assert.equal(r.verdict, 'VULN_FOUND');
      const hit = r.faults.find((f) => f.payloadClass === 'privesc.header-role-spoof' && f.route === 'POST /api/audit/run');
      assert.ok(hit !== undefined, formatDoorReport(r));
      assert.equal(hit.request.method, 'POST');
      assert.equal(hit.request.path, '/api/audit/run');
      assert.equal(hit.request.headers['x-role'], 'operator');
      assert.match(formatDoorReport(r), /request: POST \/api\/audit\/run/);
    } finally {
      await srv.close();
    }
  });

  test('all 3 planted faults plus SQL error leak caught together in one run', async () => {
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

  test('CLI exits 0 on clean server, 1 on planted fault, and 2 on non-loopback origin', async () => {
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
      }));
      const clean = spawnSync(process.execPath, [CLI, '--config', cfgPath, '--json'], { encoding: 'utf8' });
      assert.equal(clean.status, 0, clean.stderr);
      const parsed: unknown = parseJson(clean.stdout);
      assert.ok(isRecord(parsed) && parsed['verdict'] === 'CLEAN');

      const red = spawnSync(process.execPath, [CLI, '--config', cfgPath, '--origin', redSrv.origin], { encoding: 'utf8' });
      assert.equal(red.status, 1, red.stderr);
      assert.match(red.stdout, /FAULT .*auth\.anonymous/);

      const refused = spawnSync(process.execPath, [CLI, '--config', cfgPath, '--origin', 'https://dev.example.com'], { encoding: 'utf8' });
      assert.equal(refused.status, 2);
      assert.match(refused.stderr, /dev-fuzz-guard: REFUSED/);
    } finally {
      await srv.close();
      await redSrv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
