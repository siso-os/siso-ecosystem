// browser-faults.test.ts: unit, CDP payload, and real 127.0.0.1 loopback HTTP proxy fault tests.
import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import {
  applyFaultToCdpPage,
  assertLoopbackUpstream,
  BROWSER_FAULTS_SCHEMA,
  buildCdpFailRequest,
  buildCdpFaultCommands,
  buildCdpFulfill503,
  buildCdpRestoreCommands,
  buildDeviceRevokedInitScript,
  createBrowserFaultProxy,
  createFaultController,
  faultMatchesUrl,
  runBrowserFaultsCli,
  runLoopbackSelfTest,
  type BrowserFault,
  type CdpFaultFields,
  type CdpFaultPage,
} from './browser-faults.api.ts';

async function startUpstream(handler?: (url: string, res: ServerResponse) => void): Promise<{
  readonly url: string;
  readonly hits: string[];
  close(): Promise<void>;
}> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    const reqUrl = req.url ?? '/';
    hits.push(reqUrl);
    if (handler !== undefined) {
      handler(reqUrl, res);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: reqUrl }));
  });
  await new Promise<void>((ok) => { server.listen(0, '127.0.0.1', ok); });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    hits,
    close: () => new Promise<void>((ok) => { server.close(() => { ok(); }); }),
  };
}

test('deterministic fault controller tracks injection, auto-expiry, jitter PRNG, and evidence', () => {
  let clock = 1000;
  const ctrl = createFaultController(() => clock);
  assert.equal(ctrl.active(), null);
  assert.equal(ctrl.nextDelayMs(), 0);

  ctrl.inject({ kind: 'slow-link', latencyMs: 100, jitterMs: 50, seed: 1337, durationMs: 500, urlPattern: '/api/*' });
  assert.equal(ctrl.matchRequest('/static/logo.png'), null);
  assert.equal(ctrl.matchRequest('/api/items')?.kind, 'slow-link');

  const d1 = ctrl.nextDelayMs();
  const d2 = ctrl.nextDelayMs();
  assert.ok(d1 >= 100 && d1 <= 150, `expected [100,150], got ${String(d1)}`);
  assert.ok(d2 >= 100 && d2 <= 150, `expected [100,150], got ${String(d2)}`);

  const ctrl2 = createFaultController(() => clock);
  ctrl2.inject({ kind: 'slow-link', latencyMs: 100, jitterMs: 50, seed: 1337 });
  assert.equal(ctrl2.nextDelayMs(), d1);
  assert.equal(ctrl2.nextDelayMs(), d2);

  ctrl.recordIntercept('/api/items', 'slow-link');
  clock = 1500;
  assert.equal(ctrl.active(), null, 'fault must auto-expire once durationMs elapses');
  const ev = ctrl.evidence();
  assert.equal(ev.schema, BROWSER_FAULTS_SCHEMA);
  assert.equal(ev.injectedCount, 1);
  assert.equal(ev.restoredCount, 1);
  assert.equal(ev.interceptedCount, 1);
});

test('URL matcher and loopback upstream fence enforce safety', () => {
  assert.equal(faultMatchesUrl('/api/v1/users', undefined), true);
  assert.equal(faultMatchesUrl('/api/v1/users', '/api/*'), true);
  assert.equal(faultMatchesUrl('/health', '/api/*'), false);
  assert.equal(faultMatchesUrl('http://127.0.0.1:8080/api/orders?id=1', '/api/orders*'), true);

  assert.doesNotThrow(() => assertLoopbackUpstream('http://127.0.0.1:8080'));
  assert.doesNotThrow(() => assertLoopbackUpstream('http://localhost:3000'));
  assert.throws(() => assertLoopbackUpstream('http://example.com:80'), /non-loopback/);
  assert.throws(() => assertLoopbackUpstream('https://127.0.0.1:8443'), /http:\/\//);
});

test('CDP payload builders produce exact activate/restore commands and drive CdpFaultPage cleanly', async () => {
  const cutCmds = buildCdpFaultCommands({ kind: 'cut-network' });
  assert.equal(cutCmds[1]?.method, 'Network.emulateNetworkConditions');
  assert.equal(cutCmds[1]?.params['offline'], true);
  assert.equal(buildCdpRestoreCommands({ kind: 'cut-network' })[0]?.params['offline'], false);

  const fulfill = buildCdpFulfill503('req-1', { kind: 'busy-503', retryAfterSeconds: 12, body: '{"busy":true}' });
  assert.equal(fulfill.method, 'Fetch.fulfillRequest');
  assert.equal(fulfill.params['responseCode'], 503);
  assert.equal(Buffer.from(String(fulfill.params['body']), 'base64').toString('utf8'), '{"busy":true}');

  const fail = buildCdpFailRequest('req-2');
  assert.equal(fail.method, 'Fetch.failRequest');
  assert.equal(fail.params['errorReason'], 'InternetDisconnected');

  const revokeFault: BrowserFault = { kind: 'device-revoked', devices: ['camera', 'microphone'], origin: 'http://127.0.0.1:3000' };
  const revokeCmds = buildCdpFaultCommands(revokeFault);
  assert.equal(revokeCmds.length, 2);
  assert.equal(revokeCmds[0]?.method, 'Browser.setPermission');
  assert.equal(revokeCmds[0]?.params['setting'], 'denied');
  assert.match(buildDeviceRevokedInitScript(revokeFault), /getUserMedia/);

  const sent: { readonly method: string; readonly params: CdpFaultFields | undefined }[] = [];
  const said: { readonly method: string; readonly params: CdpFaultFields | undefined }[] = [];
  const listeners = new Map<string, Set<(p: CdpFaultFields) => void>>();
  const fakePage: CdpFaultPage = {
    async send(method, params) { sent.push({ method, params }); return {}; },
    say(method, params) { said.push({ method, params }); },
    on(event, fn) {
      let set = listeners.get(event);
      if (set === undefined) { set = new Set(); listeners.set(event, set); }
      set.add(fn);
      return () => { set?.delete(fn); };
    },
  };
  const ctrl = createFaultController();
  const restore = await applyFaultToCdpPage(fakePage, { kind: 'busy-503', retryAfterSeconds: 9, urlPattern: '*/api/*' }, ctrl);
  for (const fn of listeners.get('Fetch.requestPaused') ?? []) {
    fn({ requestId: 'r-42', request: { url: 'http://127.0.0.1/api/session' } });
  }
  assert.equal(said.length, 1);
  assert.equal(said[0]?.method, 'Fetch.fulfillRequest');
  assert.equal(said[0]?.params?.['requestId'], 'r-42');
  assert.equal(ctrl.evidence().interceptedCount, 1);

  await restore();
  assert.equal(sent.some((c) => c.method === 'Fetch.disable'), true);
  assert.equal(ctrl.active(), null);
});

test('loopback proxy injects real HTTP 503 with Retry-After and bypasses upstream', async (t) => {
  const up = await startUpstream();
  const proxy = await createBrowserFaultProxy({ upstream: up.url });
  t.after(async () => { await proxy.close(); await up.close(); });

  const clean = await fetch(`${proxy.url}/ok`, { signal: AbortSignal.timeout(3_000) });
  assert.equal(clean.status, 200);
  await clean.text();
  assert.equal(up.hits.length, 1);

  proxy.inject({
    kind: 'busy-503',
    retryAfterSeconds: 11,
    body: '{"error":"overloaded"}',
    urlPattern: '/api/*',
  });

  const other = await fetch(`${proxy.url}/health`, { signal: AbortSignal.timeout(3_000) });
  assert.equal(other.status, 200);
  await other.text();
  assert.equal(up.hits.length, 2);

  const blocked = await fetch(`${proxy.url}/api/write`, { signal: AbortSignal.timeout(3_000) });
  assert.equal(blocked.status, 503);
  assert.equal(blocked.headers.get('retry-after'), '11');
  assert.equal(await blocked.text(), '{"error":"overloaded"}');
  assert.equal(up.hits.length, 2);
  assert.equal(proxy.evidence().interceptedCount, 1);

  proxy.restore();
  const recovered = await fetch(`${proxy.url}/api/write`, { signal: AbortSignal.timeout(3_000) });
  assert.equal(recovered.status, 200);
  await recovered.text();
  assert.equal(up.hits.length, 3);
});

test('loopback proxy drops in-flight and new connections on cut-network and auto-restores after durationMs', async (t) => {
  const heldResponses: ServerResponse[] = [];
  const up = await startUpstream((url, res) => {
    if (url === '/hang') {
      heldResponses.push(res);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  const proxy = await createBrowserFaultProxy({ upstream: up.url });
  t.after(async () => {
    for (const r of heldResponses) { if (!r.writableEnded) r.destroy(); }
    await proxy.close();
    await up.close();
  });

  const inFlightDropped = new Promise<boolean>((resolveDrop) => {
    const req = httpRequest(`${proxy.url}/hang`, () => { resolveDrop(false); });
    req.on('error', () => { resolveDrop(true); });
    req.end();
  });

  const waitStart = performance.now();
  while (up.hits.length === 0 && performance.now() - waitStart < 2_000) {
    await new Promise((ok) => { setTimeout(ok, 10); });
  }
  assert.equal(up.hits[0], '/hang');

  proxy.inject({ kind: 'cut-network', mode: 'drop', durationMs: 120 });
  assert.equal(await inFlightDropped, true, 'in-flight request must drop immediately on cut-network');

  let newDropped = false;
  try {
    const res = await fetch(`${proxy.url}/during-cut`, { signal: AbortSignal.timeout(1_000) });
    await res.text();
  } catch {
    newDropped = true;
  }
  assert.equal(newDropped, true);

  await new Promise((ok) => { setTimeout(ok, 180); });
  const back = await fetch(`${proxy.url}/after-cut`, { signal: AbortSignal.timeout(3_000) });
  assert.equal(back.status, 200);
  assert.equal(await back.text(), 'ok');
  assert.equal(proxy.evidence().active, null);
  assert.ok(proxy.evidence().interceptedCount >= 1);
});

test('loopback proxy injects deterministic slow-link latency over 127.0.0.1', async (t) => {
  const up = await startUpstream();
  const proxy = await createBrowserFaultProxy({ upstream: up.url });
  t.after(async () => { await proxy.close(); await up.close(); });

  proxy.inject({ kind: 'slow-link', latencyMs: 80, jitterMs: 20, seed: 7 });
  const start = performance.now();
  const res = await fetch(`${proxy.url}/slow`, { signal: AbortSignal.timeout(3_000) });
  const elapsed = performance.now() - start;
  assert.equal(res.status, 200);
  await res.text();
  assert.ok(elapsed >= 70, `expected slow-link delay >= 70ms, got ${String(Math.round(elapsed))}ms`);
  assert.equal(proxy.evidence().interceptedCount, 1);
});

test('CLI describe and self-test commands succeed cleanly', async () => {
  let out = '';
  let err = '';
  const describeCode = await runBrowserFaultsCli(['describe', 'busy-503', '--retry-after', '9', '--json'], {
    out: (s) => { out += s; },
    err: (s) => { err += s; },
  });
  assert.equal(describeCode, 0, err);
  assert.match(out, /Fetch\.enable/);
  assert.match(out, /"retryAfterSeconds": 9/);

  const report = await runLoopbackSelfTest();
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.busy503Status, 503);
  assert.equal(report.cutDropped, true);
  assert.equal(report.recoveredStatus, 200);
});
