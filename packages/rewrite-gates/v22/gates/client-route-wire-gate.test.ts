import assert from 'node:assert/strict';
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
    assert.deepEqual(codes(r), ['bad-manifest']);
  });
});
