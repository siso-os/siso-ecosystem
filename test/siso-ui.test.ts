import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { KIT_ROOT, makeTmp } from '../test-support/support.ts';
import { FROZEN_ISO, HarMissError, HarRecorder, HarReplay, diffAria, entryFrom, findHarSecrets, frozenClockScript, responseOf, routeFromHar, type Har, type RouteLike } from '../packages/ui-verify/route-har-replay.ts';
import { HttpDriver, apiGet, ariaSnapshot, createPlaywrightDriver, findControls, listControls, runCli, type CliDeps, type PwModule, type PwPage, type PwRoute } from '../packages/ui-verify/siso-ui.ts';
import { lockFeature, verifyLock, type FeatureMap } from '../packages/ui-verify/ui-structure-lock.ts';

const run = promisify(execFile);

// ---- a realistic server: HTML UI + JSON, on 127.0.0.1:0 ----------------------------------------------------------------------
const CSS = Array.from({ length: 60 }, (_, i) => `.card-${i}{padding:${i % 9}px ${i % 7}px;margin:0 auto;border:1px solid #${(i * 99991).toString(16).padStart(6, '0').slice(0, 6)};border-radius:${i % 6}px;transition:all .2s ease-in-out}`).join('\n');
const SCRIPT = `window.__APP__={build:"2026-12-09",flags:{${Array.from({ length: 40 }, (_, i) => `f${i}:${i % 2 === 0}`).join(',')}}};document.addEventListener('DOMContentLoaded',function(){var el=document.querySelector('[data-cancel]');if(el){el.addEventListener('click',function(){window.history.back()})}});`;
/** A planted secret, built at run time so the committed source carries no credential-shaped literal. */
const planted = (tag: string): string => `planted-${tag}`;

const PAGE = (extra = ''): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Orders | Acme Operator</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/assets/app.css"><style>${CSS}</style><script>${SCRIPT}</script></head>
<body class="theme-dark layout-wide" data-build="2026-12-09">
<header class="top-bar card-1" role="banner"><div class="brand card-2"><span class="logo-text">Acme</span></div>
<nav class="primary-nav card-3" aria-label="Primary"><ul class="nav-list">
<li class="nav-item"><a class="nav-link active" href="/">Orders</a></li><li class="nav-item"><a class="nav-link" href="/creators">Creators</a></li><li class="nav-item"><a class="nav-link" href="/payouts">Payouts</a></li></ul></nav></header>
<main class="content card-4" id="main"><div class="page-head card-5"><h1 class="title">Orders</h1><p class="lead">Review and create orders for today's shows.</p></div>
${extra}
<table class="data-table card-6" aria-label="Recent orders"><thead><tr><th class="c1">Order</th><th class="c2">Customer</th><th class="c3">Total</th></tr></thead><tbody>
${Array.from({ length: 12 }, (_, i) => `<tr class="row row-${i}" data-id="${i}"><td class="cell"><a class="order-link" href="/orders/${i}">#${1000 + i}</a></td><td class="cell customer">Drill Creator ${i}</td><td class="cell money">$${(i * 13.37).toFixed(2)}</td></tr>`).join('\n')}
</tbody></table>
<form class="create-form card-7" aria-label="Create order" action="/orders" method="post">
<input type="hidden" name="csrf" value="tok-123"><div class="field"><label for="cust" class="lbl">Customer</label><input id="cust" class="input" name="customer" type="text" value="Drill Creator 1" required></div>
<div class="field"><label for="cur" class="lbl">Currency</label><select id="cur" class="select" name="currency"><option value="USD" selected>USD</option><option value="VND">VND</option></select></div>
<label class="check"><input type="checkbox" name="notify" checked> Notify the creator</label>
<div class="actions"><button type="submit" class="btn btn-primary" name="intent" value="create">Submit</button><button type="button" class="btn btn-secondary" data-cancel>Cancel</button>
<button type="button" class="btn btn-danger" style="display:none">Delete everything</button><button hidden>Admin override</button></div></form></main>
<footer class="foot card-8"><a class="foot-link" href="/legal">Legal</a> <span class="copy">© 2026 Acme</span></footer></body></html>`;

interface Seen { method: string; path: string; headers: Record<string, string | string[] | undefined>; body: string }
async function startServer(t: TestContext): Promise<{ origin: string; seen: Seen[]; server: Server; stop: () => Promise<void> }> {
  const seen: Seen[] = [];
  const read = (req: IncomingMessage): Promise<string> => new Promise((res) => { let b = ''; req.on('data', (c: Buffer) => { b += c.toString(); }); req.on('end', () => res(b)); });
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    {
      const body = await read(req);
      const path = req.url ?? '/';
      seen.push({ method: req.method ?? 'GET', path, headers: req.headers, body });
      res.setHeader('date', new Date(Date.UTC(2026, 0, 1) + seen.length * 1000).toUTCString()); // every response a second later than the last
      if (path === '/' ) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(PAGE()); return; }
      if (path === '/orders' && req.method === 'POST') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<main><h1>Order created</h1><p>For ${new URLSearchParams(body).get('customer') ?? '?'}</p><a href="/">Back to orders</a></main>`); return; }
      if (path === '/orders/3') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<main><h1>Order #1003</h1></main>'); return; }
      if (path === '/api/orders') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ orders: [{ id: 1, total: 1337 }], count: 1 })); return; }
      if (path.startsWith('/api/session')) { res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': `sid=${planted('set-cookie-777')}; HttpOnly`, 'x-api-key': planted('resp-key-888'), etag: 'W/"v1"' }); res.end(JSON.stringify({ user: 'drill-creator-1', access_token: planted('body-token-999'), note: `Bearer ${planted('bearer-in-body-555')} was issued`, cookiePresent: req.headers.cookie !== undefined })); return; }
      if (path === '/redirect-live') { res.writeHead(302, { location: 'https://app.example.com/x' }); res.end(); return; }
      res.writeHead(404, { 'content-type': 'text/plain' }); res.end('nope');
    }
  };
  const server = createServer((req, res) => { void handle(req, res); });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let stopped = false;
  const stop = async (): Promise<void> => { if (stopped) return; stopped = true; await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }); };
  t.after(stop);
  return { origin, seen, server, stop };
}

const cli = async (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
  try {
    const r = await run(process.execPath, [join(KIT_ROOT, 'packages/ui-verify/siso-ui.ts'), ...args], { encoding: 'utf8' });
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (e) {
    const x = e as { code: number; stdout: string; stderr: string };
    return { code: x.code, stdout: x.stdout, stderr: x.stderr };
  }
};

// ---- snapshot --------------------------------------------------------------------------------------------------------------
test('snapshot: compact ARIA YAML at least 5x smaller than the raw HTML, only what a user can perceive', async (t) => {
  const { origin } = await startServer(t);
  const r = await cli(['snapshot', '--url', `${origin}/`, '--json']);
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout) as { bytesHtml: number; bytesAria: number; aria: string };
  assert.ok(j.bytesHtml / j.bytesAria >= 5, `${j.bytesHtml} B html vs ${j.bytesAria} B aria = ${(j.bytesHtml / j.bytesAria).toFixed(1)}x`);
  for (const want of ['- banner:', '- navigation "Primary":', '- link "Creators" [href=/creators]', '- heading "Orders" [level=1]', '- table "Recent orders":', '- columnheader "Customer"', '- form "Create order":',
    '- textbox "Customer" [field=customer, value=Drill Creator 1, required]', '- combobox "Currency" [field=currency, options=2]', '- checkbox "Notify the creator" [field=notify, checked]', '- button "Submit" [field=intent]', '- button "Cancel"', '- contentinfo:']) {
    assert.ok(j.aria.includes(want), `missing ${want}\n${j.aria}`);
  }
  for (const gone of ['Delete everything', 'Admin override', 'csrf', 'tok-123', '__APP__', 'card-1', 'DOMContentLoaded', 'theme-dark', 'Orders | Acme']) assert.ok(!j.aria.includes(gone), `${gone} must not appear`);
  // plain mode: a comment line with the url, then the YAML; --html is the raw page
  const plain = await cli(['snapshot', '--url', `${origin}/`]);
  assert.ok(plain.stdout.startsWith(`# ${origin}/\n- banner:`));
  assert.equal((await cli(['snapshot', '--url', `${origin}/`, '--html'])).stdout, PAGE());
});

test('snapshot serializer is deterministic and fast (< 50 ms on a realistic page, no browser)', () => {
  const html = PAGE();
  assert.equal(ariaSnapshot(html), ariaSnapshot(html));
  let best = Infinity;
  for (let i = 0; i < 6; i++) { const t0 = performance.now(); ariaSnapshot(html); best = Math.min(best, performance.now() - t0); }
  assert.ok(best < 50, `best of 6 = ${best.toFixed(1)} ms`);
});

test('snapshot feeds ui-structure-lock: its controls verify the page and a renamed button FAILS the lock', async (t) => {
  const { origin } = await startServer(t);
  const j = JSON.parse((await cli(['snapshot', '--url', `${origin}/`, '--json'])).stdout) as { controls: FeatureMap['features'][number]['controls'] };
  const map: FeatureMap = { version: 1, features: [{ id: 'orders.create', title: 'Create an order', screen: 'orders', controls: j.controls }] };
  assert.equal(verifyLock(map, { orders: PAGE() }).ok, true);
  assert.deepEqual(lockFeature('orders.create', 'Create an order', 'orders', PAGE()).controls, j.controls);
  const renamed = verifyLock(map, { orders: PAGE().replace('>Submit</button>', '>Place order</button>') });
  assert.equal(renamed.ok, false);
  assert.match(renamed.report, /RENAMED label of field "intent": locked "Submit", now "Place order"/);
});

// ---- aria-click ------------------------------------------------------------------------------------------------------------
test('aria-click --name "Submit" resolves the exact control and submits its form; a missing control exits 1 and lists what exists', async (t) => {
  const { origin, seen } = await startServer(t);
  const ok = await cli(['aria-click', '--url', `${origin}/`, '--name', 'Submit']);
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /^clicked button "Submit" -> http:\/\/127\.0\.0\.1:\d+\/orders\n/);
  assert.match(ok.stdout, /^> +- heading "Order created" \[level=1\]$/m);
  const post = seen.find((s) => s.method === 'POST');
  assert.ok(post !== undefined);
  const form = new URLSearchParams(post.body);
  assert.equal(form.get('customer'), 'Drill Creator 1');
  assert.equal(form.get('currency'), 'USD');
  assert.equal(form.get('notify'), 'on');
  assert.equal(form.get('csrf'), 'tok-123');
  assert.equal(form.get('intent'), 'create', 'the clicked button is part of the submission');

  const missing = await cli(['aria-click', '--url', `${origin}/`, '--name', 'Nope']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /no control named exactly "Nope"/);
  assert.match(missing.stderr, /button "Submit"/);
  assert.match(missing.stderr, /link "Creators"/);
  // exact only: a substring or a different case is not the control; a hidden control cannot be clicked
  for (const n of ['Sub', 'submit', 'Submit order', 'Delete everything', 'Admin override']) assert.equal((await cli(['aria-click', '--url', `${origin}/`, '--name', n])).code, 1, n);
  assert.equal(seen.filter((s) => s.method === 'POST').length, 1, 'only the one real click posted');
});

test('aria-click: links navigate, a JS-only button is refused honestly, ambiguity needs --role/--nth', async (t) => {
  const { origin } = await startServer(t);
  const link = await cli(['aria-click', '--url', `${origin}/`, '--name', '#1003']);
  assert.equal(link.code, 0, link.stderr);
  assert.match(link.stdout, /-> http:\/\/127\.0\.0\.1:\d+\/orders\/3\n/);
  assert.match(link.stdout, /^> +- heading "Order #1003" \[level=1\]$/m);
  const js = await cli(['aria-click', '--url', `${origin}/`, '--name', 'Cancel']);
  assert.equal(js.code, 1);
  assert.match(js.stderr, /runs page JavaScript.*--driver playwright/);
  const twin = ariaSnapshot('<main><button>Go</button><a href="/x">Go</a></main>');
  assert.match(twin, /button "Go"/);
  const d = new HttpDriver(() => Promise.resolve(new Response('<main><button>Go</button><a href="/x">Go</a></main>', { headers: { 'content-type': 'text/html' } })));
  await d.goto('http://127.0.0.1:9/');
  assert.equal(findControls(await d.content(), 'Go').length, 2);
  assert.equal(findControls(await d.content(), 'Go', 'link').length, 1);
  assert.equal(listControls('<input type="submit" value="Save"><input type="image" alt="Go"><button disabled>Off</button>').map((h) => h.name).join('|'), 'Save|Go|Off');
});

// ---- the DEV-only blocklist ------------------------------------------------------------------------------------------------
const LIVE_URLS = ['https://app.example.com/', 'https://streaming.example.com/model/', 'https://stream.example.com/', 'https://models.example.com/', 'https://example.com/', 'https://www.example.com/',
  'http://app.example.com./', 'HTTPS://APP.EXAMPLE.COM/', 'http://dev.example.com@app.example.com/', 'https://dev.example.com.evil.com/', 'https://example.org/', 'https://crm.siso.example/', 'ftp://127.0.0.1/', 'not a url'];

test('LIVE refusal: every live / prod / unknown host exits 1 with REFUSED before any driver or fetch starts', async () => {
  for (const cmd of ['snapshot', 'aria-click', 'screenshot', 'api-get']) {
    for (const url of LIVE_URLS) {
      const calls = { drivers: 0, fetches: 0, out: '', err: '' };
      const deps: CliDeps = { out: (s) => { calls.out += s; }, err: (s) => { calls.err += s; }, makeDriver: () => { calls.drivers++; return Promise.reject(new Error('must not start')); }, fetch: () => { calls.fetches++; return Promise.reject(new Error('must not fetch')); } };
      const code = await runCli(cmd === 'api-get' ? [cmd, '/v2/board', '--url', url] : [cmd, '--url', url, '--name', 'x', '--out', '/tmp/never.png'], deps);
      assert.equal(code, 1, `${cmd} ${url}`);
      assert.match(calls.err, /REFUSED/, `${cmd} ${url}: ${calls.err}`);
      assert.deepEqual([calls.drivers, calls.fetches, calls.out], [0, 0, ''], `${cmd} ${url} touched something`);
    }
  }
  // and through the real process, for the headline case
  const r = await cli(['snapshot', '--url', 'https://app.example.com/']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /REFUSED https:\/\/app\.example\.com\/.*LIVE/);
  assert.equal(r.stdout, '');
});

test('LIVE refusal: loopback and dev.example.com are allowed through the guard (so the blocklist is not just "refuse everything")', async () => {
  for (const url of ['http://127.0.0.1:1/', 'http://localhost:1/', 'https://dev.example.com/board/', 'https://x.dev.example.com/']) {
    let fetched = 0;
    const deps: CliDeps = { out: () => undefined, err: () => undefined, makeDriver: () => Promise.resolve(new HttpDriver((u) => { fetched++; return Promise.resolve(new Response(`<main><h1>${u}</h1></main>`, { headers: { 'content-type': 'text/html' } })); })), fetch: () => Promise.reject(new Error('unused')) };
    assert.equal(await runCli(['snapshot', '--url', url], deps), 0, url);
    assert.equal(fetched, 1);
  }
});

test('LIVE refusal: a redirect INTO live is refused on the hop, and api-get cannot be pointed at a second host', async (t) => {
  const { origin, seen } = await startServer(t);
  const hops: string[] = [];
  const spy = (u: string, i?: RequestInit): Promise<Response> => { hops.push(u); return fetch(u, { ...i, signal: AbortSignal.timeout(10_000) }); };
  await assert.rejects(new HttpDriver(spy).goto(`${origin}/redirect-live`), /REFUSED https:\/\/app\.example\.com\/x/);
  assert.deepEqual(hops, [`${origin}/redirect-live`], 'the live hop was never requested');
  const viaCli = await cli(['snapshot', '--url', `${origin}/redirect-live`]);
  assert.equal(viaCli.code, 1);
  assert.match(viaCli.stderr, /REFUSED/);
  for (const p of ['//app.example.com/x', 'https://app.example.com/x', '\\\\app.example.com', 'api/orders', '/redirect-live']) {
    await assert.rejects(apiGet(origin, p), /REFUSED/, p);
  }
  assert.deepEqual(seen.map((s) => s.path), ['/redirect-live', '/redirect-live', '/redirect-live'], 'only redirect probes reached the server; nothing else left it');
  const ok = await cli(['api-get', '/api/orders', '--url', origin]);
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /^HTTP 200 application\/json\n\{\n  "orders": \[/);
  assert.equal((await cli(['api-get', '/missing', '--url', origin])).code, 1);
});

test('screenshot: the http driver says so plainly (exit 1); usage errors exit 2', async (t) => {
  const { origin } = await startServer(t);
  const s = await cli(['screenshot', '--url', `${origin}/`, '--out', '/tmp/never-written.png']);
  assert.equal(s.code, 1);
  assert.match(s.stderr, /needs a real browser.*--driver playwright/);
  assert.equal((await cli(['snapshot'])).code, 2);
  assert.equal((await cli(['frobnicate', '--url', origin])).code, 2);
  assert.equal((await cli(['aria-click', '--url', `${origin}/`])).code, 2);
  assert.equal((await cli(['snapshot', '--url', `${origin}/`, '--bogus'])).code, 2);
});

// ---- the Playwright adapter, against a fake module -------------------------------------------------------------------------
test('playwright adapter: exact getByRole clicks, a live-origin goto is refused, sub-requests to live hosts are aborted, missing control throws', async (t) => {
  const calls: string[] = [];
  let handler: ((r: PwRoute) => Promise<void>) | null = null;
  const loc = (n: number) => ({ click: () => { calls.push('click'); return Promise.resolve(); }, count: () => Promise.resolve(n), nth: (i: number) => { calls.push(`nth${i}`); return loc(n); } });
  const page: PwPage = {
    goto: (u) => { calls.push(`goto ${u}`); return Promise.resolve(); }, content: () => Promise.resolve('<main><h1>Hi</h1></main>'), url: () => 'http://127.0.0.1:1/',
    getByRole: (role, o) => { calls.push(`role ${role} ${o.name} exact=${String(o.exact)}`); return loc(o.name === 'Ghost' ? 0 : 1); },
    screenshot: (o) => { calls.push(`shot ${o.path} full=${String(o.fullPage)}`); return Promise.resolve(); },
    route: (_g, h) => { handler = h; return Promise.resolve(); },
  };
  const mod: PwModule = { chromium: { launch: () => Promise.resolve({ newPage: () => Promise.resolve(page), close: () => { calls.push('close'); return Promise.resolve(); } }) } };
  const d = await createPlaywrightDriver(() => Promise.resolve(mod));
  await d.goto('http://127.0.0.1:1/');
  await assert.rejects(d.goto('https://app.example.com/'), /REFUSED/);
  await d.click({ role: 'button', name: 'Submit', index: 0 });
  await assert.rejects(d.click({ role: 'button', name: 'Ghost', index: 0 }), /no button "Ghost"/);
  const outDir = makeTmp(t, 'ui');
  await d.screenshot(join(outDir, 'a.png'));
  await d.close();
  assert.ok(calls.includes('role button Submit exact=true') && calls.includes('click') && calls.includes('close'));
  assert.ok(!calls.some((c) => c.includes('app.example.com')), 'the live goto never reached the page');
  assert.ok(calls.some((c) => c.startsWith('shot ') && c.endsWith('full=true')));
  const verdicts: string[] = [];
  const route = (url: string): PwRoute => ({ request: () => ({ url: () => url }), abort: (c) => { verdicts.push(`abort ${c} ${url}`); return Promise.resolve(); }, continue: () => { verdicts.push(`continue ${url}`); return Promise.resolve(); } });
  const h = handler as ((r: PwRoute) => Promise<void>) | null;
  assert.ok(h !== null);
  for (const u of ['http://127.0.0.1:1/app.js', 'https://dev.example.com/a', 'data:text/plain,hi', 'https://app.example.com/track.js', 'https://cdn.evil.example/x.js']) await h(route(u));
  assert.deepEqual(verdicts, ['continue http://127.0.0.1:1/app.js', 'continue https://dev.example.com/a', 'continue data:text/plain,hi', 'abort blockedbyclient https://app.example.com/track.js', 'abort blockedbyclient https://cdn.evil.example/x.js']);
  await assert.rejects(createPlaywrightDriver(() => Promise.reject(new Error('Cannot find package'))), /Cannot find package/);
});

// ---- HAR: strip at record time -----------------------------------------------------------------------------------------------
const PLANTED = ['planted-bearer-token-123456', 'planted-cookie-abc', 'planted-key-xyz', 'planted-set-cookie-777', 'planted-resp-key-888', 'planted-body-token-999', 'planted-bearer-in-body-555', 'planted-query-secret-444'];
const SECRET_HEADERS = { authorization: `Bearer ${planted('bearer-token-123456')}`, cookie: `sid=${planted('cookie-abc')}`, 'x-api-key': planted('key-xyz'), accept: 'application/json' };

test('HAR recording strips auth headers, cookies, secret query params and body tokens: no planted secret survives on disk', async (t) => {
  const { origin } = await startServer(t);
  const dir = makeTmp(t, 'har');
  const rec = new HarRecorder();
  const res = await rec.fetch(`${origin}/api/session?user=drill&access_token=planted-query-secret-444`, { headers: SECRET_HEADERS });
  assert.equal(res.status, 200);
  const live = (await res.json()) as { cookiePresent: boolean; access_token: string };
  assert.equal(live.cookiePresent, true, 'the live request DID carry the cookie: only the recording is stripped');
  assert.equal(live.access_token, 'planted-body-token-999', 'the caller still sees the real response');
  await rec.fetch(`${origin}/`, { headers: { accept: 'text/html' } });
  const file = join(dir, 'session.har.json');
  rec.save(file);
  const text = readFileSync(file, 'utf8');
  for (const s of PLANTED) assert.ok(!text.includes(s), `planted secret survived: ${s}`);
  for (const h of ['authorization', 'cookie', 'set-cookie', 'x-api-key']) assert.ok(!new RegExp(`"name": "${h}"`, 'i').test(text), `header ${h} survived`);
  assert.deepEqual(findHarSecrets(JSON.parse(text)), []);
  const har = JSON.parse(text) as Har;
  const e0 = har.log.entries[0];
  assert.ok(e0 !== undefined);
  assert.equal(e0.request.headers.find((h) => h.name === 'accept')?.value, 'application/json', 'harmless headers are kept');
  assert.equal(e0.response.headers.find((h) => h.name === 'etag')?.value, 'W/"v1"');
  assert.match(e0.request.url, /access_token=\[REDACTED\]/);
  assert.match(e0.response.content.text ?? '', /"access_token":"\[REDACTED\]"/);
  assert.match(e0.response.content.text ?? '', /Bearer \[REDACTED\] was issued/);
  assert.ok(har.log.entries.every((e) => e.startedDateTime === FROZEN_ISO && e.time === 0), 'every timestamp is the frozen instant');
  assert.equal(e0.response.headers.find((h) => h.name === 'date')?.value, new Date(FROZEN_ISO).toUTCString());
});

test('planted-fault proof: a naive recorder keeps every secret, and the scanner, the writer and the loader all catch it', async (t) => {
  const { origin } = await startServer(t);
  const res = await fetch(`${origin}/api/session`, { headers: SECRET_HEADERS, signal: AbortSignal.timeout(10_000) });
  const body = await res.text();
  const naive: Har = { log: { version: '1.2', creator: { name: 'naive', version: '0' }, entries: [{ startedDateTime: new Date().toISOString(), time: 3, request: { method: 'GET', url: `${origin}/api/session`, httpVersion: 'HTTP/1.1', headers: Object.entries(SECRET_HEADERS).map(([name, value]) => ({ name, value })), queryString: [], cookies: [], headersSize: -1, bodySize: 0 }, response: { status: 200, statusText: 'OK', httpVersion: 'HTTP/1.1', headers: [...res.headers.entries()].map(([name, value]) => ({ name, value })), cookies: [], content: { size: body.length, mimeType: 'application/json', text: body }, redirectURL: '', headersSize: -1, bodySize: body.length }, cache: {}, timings: { send: 0, wait: 0, receive: 0 } }] } };
  const found = findHarSecrets(naive);
  assert.ok(found.some((f) => /header "authorization"/.test(f)) && found.some((f) => /header "cookie"/.test(f)) && found.some((f) => /header "x-api-key"/.test(f)) && found.some((f) => /header "set-cookie"/.test(f)), found.join('\n'));
  assert.ok(found.some((f) => /bearer token/.test(f)) && found.some((f) => /response body carries a secret/.test(f)));
  assert.ok(PLANTED.slice(0, 3).every((s) => JSON.stringify(naive).includes(s)), 'the naive HAR really does hold the secrets');
  assert.throws(() => new HarReplay(naive), /REFUSED to load a HAR that carries secrets/);
  const rec = new HarRecorder();
  // a recorder that is poisoned to bypass sanitizing is caught by save(): it refuses to write a dirty file
  Object.defineProperty(rec, 'toHar', { value: (): Har => naive });
  assert.throws(() => rec.save(join(makeTmp(t, 'har'), 'dirty.json')), /secrets survived sanitizing/);
  assert.ok(findHarSecrets({}).length > 0 && findHarSecrets(null).length > 0);
  // an unsanitized entry sneaks nothing past entryFrom either
  const e = entryFrom({ method: 'POST', url: `${origin}/x?token=abc`, requestHeaders: [['Authorization', 'Bearer abcdefghij'], ['Content-Type', 'application/json']], requestBody: '{"password":"hunter2","a":1}', status: 200, statusText: 'OK', responseHeaders: [['Set-Cookie', 'sid=1'], ['Content-Type', 'application/json']], body: Buffer.from('{"token":"zzz"}') });
  assert.deepEqual(findHarSecrets({ log: { entries: [e] } }), []);
  assert.equal(e.request.postData?.text, '{"password":"[REDACTED]","a":1}');
});

test('replay with the server GONE: same bytes, frozen clock, stable recording; a miss throws and is logged', async (t) => {
  const { origin, stop, seen } = await startServer(t);
  const record = async (): Promise<string> => {
    const rec = new HarRecorder();
    await rec.fetch(`${origin}/api/orders`);
    await rec.fetch(`${origin}/`);
    await rec.fetch(`${origin}/orders`, { method: 'POST', body: 'customer=Drill+Creator+1', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    return JSON.stringify(rec.toHar(), null, 2);
  };
  const a = await record();
  // the server's Date header has moved on by three seconds: the recording must not notice
  const b = await record();
  assert.equal(a, b, 'two recordings of the same session are byte-identical (clock pinned, headers sorted)');
  const replay = new HarReplay(JSON.parse(a) as Har);
  const seenBefore = seen.length;
  await stop();
  const orders = await replay.fetch(`${origin}/api/orders`);
  assert.equal(orders.status, 200);
  assert.deepEqual(await orders.json(), { orders: [{ id: 1, total: 1337 }], count: 1 });
  assert.equal(await (await replay.fetch(`${origin}/`)).text(), PAGE().replace('name="csrf" value="tok-123"', 'name="csrf" value="[REDACTED]"'), 'byte-equal but for the scrubbed csrf token');
  const posted = await replay.fetch(`${origin}/orders`, { method: 'POST', body: 'customer=Drill+Creator+1' });
  assert.match(await posted.text(), /For Drill Creator 1/);
  await assert.rejects(replay.fetch(`${origin}/orders`, { method: 'POST', body: 'customer=Someone+Else' }), HarMissError);
  await assert.rejects(replay.fetch(`${origin}/api/other`), /no recorded GET/);
  assert.equal(replay.misses.length, 2);
  assert.equal(seen.length, seenBefore, 'replay made no request');
  // the replayed page snapshots exactly like the live one
  const html = await (await replay.fetch(`${origin}/`)).text();
  assert.equal(ariaSnapshot(html), ariaSnapshot(PAGE()));
  assert.equal(responseOf(JSON.parse(a).log.entries[0]).headers.get('date'), new Date(FROZEN_ISO).toUTCString());
});

test('frozen clock script pins Date.now() and new Date(); explicit dates still work; a bad ISO is refused', () => {
  const r = JSON.parse(runInNewContext(`${frozenClockScript()}; JSON.stringify([Date.now(), new Date().toISOString(), new Date(0).toISOString(), new Date(2020, 0, 1).getFullYear(), new Date() instanceof Date])`) as string) as unknown[];
  assert.deepEqual(r, [Date.parse(FROZEN_ISO), FROZEN_ISO, '1970-01-01T00:00:00.000Z', 2020, true]);
  assert.equal((runInNewContext(`${frozenClockScript('2030-02-03T04:05:06.000Z')}; new Date().toISOString()`) as string), '2030-02-03T04:05:06.000Z');
  assert.throws(() => frozenClockScript('yesterday'), /not an ISO instant/);
});

test('routeFromHar serves the page from the HAR, aborts live and unrecorded requests, and installs the frozen clock', async (t) => {
  const { origin } = await startServer(t);
  const rec = new HarRecorder();
  await rec.fetch(`${origin}/api/orders`);
  const replay = new HarReplay(rec.toHar());
  let handler: ((r: RouteLike) => Promise<void>) | null = null;
  const scripts: string[] = [];
  await routeFromHar({ addInitScript: (s) => { scripts.push(s); return Promise.resolve(); }, route: (_g, h) => { handler = h; return Promise.resolve(); } }, replay);
  assert.deepEqual(scripts, [frozenClockScript()]);
  const out: string[] = [];
  const route = (url: string, method = 'GET'): RouteLike => ({ request: () => ({ url: () => url, method: () => method }), fulfill: (o) => { out.push(`fulfill ${o.status} ${o.body.toString()}`); return Promise.resolve(); }, abort: (c) => { out.push(`abort ${c ?? ''}`); return Promise.resolve(); } });
  const h = handler as ((r: RouteLike) => Promise<void>) | null;
  assert.ok(h !== null);
  await h(route(`${origin}/api/orders`));
  await h(route(`${origin}/never-recorded`));
  await h(route('https://app.example.com/api'));
  assert.deepEqual(out, [`fulfill 200 ${JSON.stringify({ orders: [{ id: 1, total: 1337 }], count: 1 })}`, 'abort failed', 'abort blockedbyclient']);
  assert.equal(replay.misses.length, 1);
});

test('a recorder refuses live origins, and never follows a redirect', async (t) => {
  const { origin } = await startServer(t);
  const rec = new HarRecorder({ fetch: () => Promise.reject(new Error('must not fetch')) });
  await assert.rejects(rec.fetch('https://app.example.com/v2/board'), /REFUSED/);
  assert.equal(rec.toHar().log.entries.length, 0);
  const r2 = new HarRecorder();
  const res = await r2.fetch(`${origin}/redirect-live`);
  assert.equal(res.status, 302, 'the redirect is recorded, not followed');
  assert.equal(r2.toHar().log.entries[0]?.response.redirectURL, 'https://app.example.com/x');
});

// ---- ARIA diff ----------------------------------------------------------------------------------------------------------------
test('diffAria: names the added / removed lines, is empty for identical snapshots, and catches a rename', () => {
  const before = ariaSnapshot(PAGE());
  assert.deepEqual(diffAria(before, before), { same: true, added: [], removed: [], text: '' });
  const after = ariaSnapshot(PAGE().replace('>Submit</button>', '>Place order</button>').replace('<h1 class="title">Orders</h1>', '<h1 class="title">Orders</h1><p>New banner</p>'));
  const d = diffAria(before, after);
  assert.equal(d.same, false);
  assert.deepEqual(d.removed.map((l) => l.trim()), ['- button "Submit" [field=intent]']);
  assert.ok(d.added.some((l) => l.trim() === '- button "Place order" [field=intent]'));
  assert.ok(d.added.some((l) => l.includes('New banner')));
  assert.match(d.text, /^> .*New banner|< .*Submit/m);
  assert.equal(diffAria('- a\n- b\n', '- a\n- b\n- c\n').text, '> - c');
});

test('U2 boundary: a 5-hop redirect chain is followed; the 6th hop throws before it is requested', async () => {
  const origin = 'http://127.0.0.1:9';
  const seen: string[] = [];
  const chain = async (input: string): Promise<Response> => {
    seen.push(input);
    const n = Number(new URL(input).pathname.split('/').at(-1));
    return n > 0 ? new Response(null, { status: 302, headers: { location: `/r/${n - 1}` } }) : new Response('<main><h1>end</h1></main>', { status: 200, headers: { 'content-type': 'text/html' } });
  };
  await new HttpDriver(chain).goto(`${origin}/r/5`);
  assert.equal(seen.length, 6, 'five redirects, six requests');
  seen.length = 0;
  await assert.rejects(new HttpDriver(chain).goto(`${origin}/r/6`), /more than 5 redirects/);
  assert.equal(seen.length, 6, 'the hop past the cap is never requested');
});

test('siso-ui --help exits 0 and documents smoke and --full', async () => {
  const r = await cli(['--help']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /snapshot\|smoke\|aria-click/);
  assert.match(r.stdout, /--full/);
});
