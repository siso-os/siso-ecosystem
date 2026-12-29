import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { checkRouteWire, checkRouteWireAt, clientCalls, manifestRoutes, normalizePath, serverRoutes } from './client-route-wire-gate.ts';
import { codes, tempTree, tree } from './test-util.ts';

const opts = { clientRoots: ['web'], serverRoots: ['server'], manifests: ['server/openapi.json'], ignorePrefixes: ['/static/'] };
const server = [
  "app.get('/api/items', list);",
  "app.post('/api/items', create);",
  "router.delete('/api/items/:id', remove);",
  "export const table = [{ method: 'PATCH', path: '/api/items/:id' }, { path: '/api/me', method: 'GET' }];",
  "const extra = [['GET', '/api/health'], 'POST /api/login'];",
].join('\n');
const openapi = JSON.stringify({ openapi: '3.1.0', paths: { '/api/reports/{week}': { get: {}, parameters: [] } } });

describe('client-route-wire-gate', () => {
  test('normalizes template, colon and brace params and drops query strings', () => {
    assert.equal(normalizePath('/api/items/$X?full=1'), '/api/items/:p');
    assert.equal(normalizePath('/api/items/:id/'), '/api/items/:p');
    assert.equal(normalizePath('/api/reports/{week}'), '/api/reports/:p');
  });

  test('reads server registrations, route tables and manifests', () => {
    const r = serverRoutes(server).map((x) => `${x.method} ${x.path}`).toSorted();
    assert.deepEqual(r, [
      'DELETE /api/items/:p', 'GET /api/health', 'GET /api/items', 'GET /api/me', 'PATCH /api/items/:p', 'POST /api/items', 'POST /api/login',
    ]);
    assert.deepEqual(manifestRoutes(JSON.parse(openapi)), [{ method: 'GET', path: '/api/reports/:p' }]);
    assert.deepEqual(manifestRoutes({ routes: [{ method: 'get', path: '/x' }] }), [{ method: 'GET', path: '/x' }]);
  });

  test('reads client calls with methods from the init object or the helper name', () => {
    const src = "await fetch(`/api/items/${id}`, { method: 'PATCH' });\nawait api.post('/api/login', body);\nfetch('/api/me');\n";
    assert.deepEqual(clientCalls('web/a.ts', src).map((c) => `${c.method} ${c.path} ${c.subject}`), [
      'PATCH /api/items/:p web/a.ts:1', 'POST /api/login web/a.ts:2', 'GET /api/me web/a.ts:3',
    ]);
  });

  test('passes when every client call is a registered route', () => {
    const r = checkRouteWire(tree({
      'server/routes.ts': server,
      'server/openapi.json': openapi,
      'web/app.tsx': "fetch('/api/items');\nfetch(`/api/reports/${w}`);\nfetch('/api/items/7', { method: 'DELETE' });\nfetch('/static/logo.svg');\n",
    }), opts);
    assert.deepEqual(codes(r), []);
    assert.equal(r.stats['clientCalls'], 4);
  });

  test('FAILS on a guessed frontend endpoint and on a wrong method', () => {
    const r = checkRouteWire(tree({
      'server/routes.ts': server,
      'web/app.tsx': "fetch('/api/item');\nfetch('/api/me', { method: 'POST' });\n",
    }), opts);
    assert.equal(r.ok, false);
    assert.deepEqual(codes(r), ['method-mismatch', 'unknown-route']);
    assert.deepEqual(r.findings.map((f) => f.subject).toSorted(), ['web/app.tsx:1', 'web/app.tsx:2']);
  });

  test('warns softly when there are no routes at all', () => {
    const r = checkRouteWire(tree({ 'web/app.tsx': "fetch('/api/x');\n" }), opts);
    assert.deepEqual(codes(r), ['no-routes']);
    assert.equal(r.ok, true);
  });

  test('reads a real tree and ignores test files', () => {
    const t = tempTree({ 'server/routes.ts': server, 'web/a.test.ts': "fetch('/nope');\n", 'web/b.ts': "fetch('/api/missing');\n" });
    after(() => t.cleanup());
    assert.deepEqual(checkRouteWireAt(t.dir, opts).findings.map((f) => f.subject), ['web/b.ts:1']);
  });
});

describe('client-route-wire-gate manifests', () => {
  test('FAILS on a manifest that is not valid JSON', () => {
    const r = checkRouteWire(tree({ 'server/routes.ts': server, 'server/openapi.json': '{ nope' }), opts);
    assert.deepEqual(codes(r), ['bad-manifest', 'no-client-calls']);
  });
});

describe('client-route-wire-gate app helpers and hand-written servers', () => {
  const app = { ...opts, helpers: { get: 'GET', send: 'POST', call: 'GET' }, clientPrefixes: ['/api'], routeVariables: ['path'], routeMatchers: ['is'] };
  const handWritten = [
    "if (method === 'GET' && path === '/apps') return list();",
    "if (method === 'POST' && path === '/apps') return make();",
    "const past = method === 'GET' ? /^\\/steps\\/([^/]{1,200})$/.exec(path)?.[1] : undefined;",
    "if (path.startsWith('/modules/')) return modules(path);",
    "if (method === 'DELETE' && path === '/way') return forget();",
    "if (is('GET', '/boot')) return boot();",
    "const chat = WAYS.find((one) => path === `/chats/${one}`);",
    "const bank = /^\\/banks\\/([\\w-]{9})(\\/try)?$/.exec(path);",
  ].join('\n');
  const screen = [
    "const get = async <T>(path: string) => (await call(path)).json();",
    "await get<{ all: App[]; at: string | null }>('/apps');",
    "await send<{ to: string }>('/apps', { what });",
    "await get(`/steps/${id}`);",
    "await get('/modules/stock/list');",
    "await call('/way', { method: 'DELETE' });",
    "await fetch('/api/apps', { method: 'POST' });",
    "new Map().get('/not-a-call');",
    "await get('/boot');",
    "await get(`/chats/${way}`);",
    "await send(`/banks/${id}/try`);",
  ].join('\n');

  test('a clean app passes: helpers, a mount, compared and pattern routes', () => {
    const r = checkRouteWire(tree({ 'server/s.ts': handWritten, 'web/a.ts': screen }), app);
    assert.deepEqual(r.findings, []);
    assert.equal(r.stats['clientCalls'], 9);
    assert.equal(r.stats['notFollowed'], 1);
    assert.equal(r.stats['prefixOnly'], 1);
  });

  test('planted fault: a helper call to no route, and one with the wrong method', () => {
    const r = checkRouteWire(tree({ 'server/s.ts': handWritten, 'web/a.ts': "await get('/aps');\nawait send('/way', {}, 'PUT');\n" }), app);
    assert.deepEqual(codes(r), ['method-mismatch', 'unknown-route']);
  });

  test('says so when no screen call was seen', () => {
    const r = checkRouteWire(tree({ 'server/s.ts': handWritten, 'web/a.ts': 'export const nothing = 1;\n' }), app);
    assert.deepEqual(codes(r), ['no-client-calls']);
  });
});

test('strict screen checks require concrete HTTP and RPC doors for every call', () => {
  const check = (extra: string) => checkRouteWire(tree({
    'server/doors.ts': "server.rpc('orders.list', list); app.get('/orders', list); // app.get('/typo', list)",
    'web/page.tsx': "client.rpc('orders.list'); fetch('/orders'); " + extra,
  }), { ...opts, strict: true });
  assert.equal(check("/* fetch(bad) */ const note = \"rpc('missing')\";").ok, true);
  assert.deepEqual(codes(check("rpc('orders.lits')")), ['unknown-rpc']);
  assert.deepEqual(codes(check("fetch('/typo')")), ['unknown-route']);
  assert.deepEqual(codes(check("fetch('/orders', {method:'DELETE'})")), ['method-mismatch']);
  for (const call of ['rpc(name)', 'fetch(url)', "fetch('/orders' + suffix)", "fetch('/orders', {method: verb})"]) {
    assert.deepEqual(codes(check(call)), ['unresolved-call'], call);
  }
  const empty = checkRouteWire(tree({ 'server/routes.ts': server, 'web/page.ts': "fetch('/static/logo')" }), { ...opts, strict: true });
  assert.equal(empty.ok, false);
  assert.deepEqual(codes(empty), ['no-client-calls']);
});

test('screen-calls CLI fails closed on unproven paths and an empty inventory', (t) => {
  const run = (screen: string) => {
    const app = tempTree({
      'config.json': JSON.stringify({ routeWire: { ...opts, helpers: { invoke: 'RPC' }, routeVariables: ['path'] } }),
      'server/openapi.json': JSON.stringify([{ method: 'RPC', path: 'orders.read' }]),
      'server/routes.ts': "app.get('/orders', list); if (path.startsWith('/admin/')) forward(); // path === '/gone'",
      'web/page.ts': screen,
    });
    t.after(() => app.cleanup());
    const command = join(import.meta.dirname, '../bin/screen-calls.ts');
    return spawnSync(process.execPath, [command, '--repo', app.dir, '--config', join(app.dir, 'config.json'), '--json'],
      { encoding: 'utf8', timeout: 10000 });
  };
  const green = run("invoke('orders.read'); fetch('/orders');");
  assert.equal(green.status, 0, green.stdout + green.stderr);
  assert.match(green.stdout, /"checked": 2/);
  const red = run("invoke('orders.red'); fetch('/admin/missing'); fetch('/gone'); fetch(target);");
  assert.equal(red.status, 1);
  for (const code of ['unknown-rpc', 'unknown-route', 'prefix-only', 'unresolved-call']) assert.ok(red.stdout.includes(code), red.stdout);
  assert.equal(run("fetch('/static/icon')").status, 2);
});
