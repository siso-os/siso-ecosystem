import assert from 'node:assert/strict';
import http, { request as httpRequest } from 'node:http';
import https, { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import tls, { connect as tlsConnect } from 'node:tls';
import { test } from 'node:test';
import {
  EgressRefusedError,
  UNMAPPED_REFUSED,
  extractFetchTarget,
  extractHttpTarget,
  extractTlsTarget,
  installEgressTrap,
  isHostAllowed,
  isLoopbackHost,
  normalizeHost,
  runEgressTrapCli,
  withEgressTrap,
} from './index.ts';

test('normalizeHost and isLoopbackHost recognize loopback variants and reject non-loopback hosts', () => {
  assert.equal(normalizeHost('  LOCALHOST. '), 'localhost');
  assert.equal(normalizeHost('[::1]'), '::1');
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('api.localhost'), true);
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('127.255.0.42'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackHost('example.com'), false);
  assert.equal(isLoopbackHost('203.0.113.10'), false);
  assert.equal(isLoopbackHost('127.0.0.999'), false);
  assert.equal(isLoopbackHost(''), false);
});

test('isHostAllowed enforces exact and wildcard suffix allowlists fail-closed', () => {
  const policy = { allowLoopback: true, allowHosts: ['api.example.test', '*.sandbox.example.test', '.internal.test'] };
  assert.equal(isHostAllowed('127.0.0.1', policy), true);
  assert.equal(isHostAllowed('api.example.test', policy), true);
  assert.equal(isHostAllowed('sub.sandbox.example.test', policy), true);
  assert.equal(isHostAllowed('db.internal.test', policy), true);
  assert.equal(isHostAllowed('sandbox.example.test', policy), false);
  assert.equal(isHostAllowed('evil-sandbox.example.test', policy), false);
  assert.equal(isHostAllowed('example.com', policy), false);
  assert.equal(isHostAllowed('', policy), false);
  assert.equal(isHostAllowed('localhost', { allowLoopback: false }), false);
});

test('target extractors parse fetch, http/https, and tls overloads and fail closed on missing/invalid targets', () => {
  assert.equal(extractFetchTarget('https://api.example.com/v1').host, 'api.example.com');
  assert.equal(extractFetchTarget(new URL('https://example.org:8443/p')).host, 'example.org');
  assert.equal(extractFetchTarget('/relative/path').kind, 'invalid');
  assert.equal(extractFetchTarget('data:text/plain,hello').kind, 'data-url');

  assert.equal(extractHttpTarget([{ hostname: 'api.example.com', port: 443 }]).host, 'api.example.com');
  assert.equal(extractHttpTarget([{ host: '[::1]:8080' }]).host, '::1');
  assert.equal(extractHttpTarget([{ port: 3000 }]).host, 'localhost');
  assert.equal(extractHttpTarget([{ socketPath: '/tmp/local.sock' }]).kind, 'unix-socket');
  assert.equal(extractHttpTarget([{}]).kind, 'invalid');

  assert.equal(extractTlsTarget([{ host: 'tls.example.com', port: 443 }]).host, 'tls.example.com');
  assert.equal(extractTlsTarget([443, 'tls.example.org']).host, 'tls.example.org');
  assert.equal(extractTlsTarget(['/tmp/tls.sock']).kind, 'unix-socket');
  assert.equal(extractTlsTarget([{}]).kind, 'invalid');
});

test('egress trap refuses unmapped external calls across fetch, http.request/get, https.request/get, and tls.connect', async () => {
  await withEgressTrap({ allowLoopback: true, allowHosts: ['allowed.example.test'] }, async (trap) => {
    assert.equal(trap.active, true);

    // 1. globalThis.fetch refused with UNMAPPED_REFUSED
    await assert.rejects(
      () => fetch('https://blocked.example.com/secret', { signal: AbortSignal.timeout(500) }),
      (e: unknown) => e instanceof EgressRefusedError && e.code === UNMAPPED_REFUSED && e.channel === 'fetch' && e.host === 'blocked.example.com',
    );
    await assert.rejects(
      () => fetch('https://203.0.113.10/api', { signal: AbortSignal.timeout(500) }),
      (e: unknown) => e instanceof EgressRefusedError && e.code === UNMAPPED_REFUSED && e.host === '203.0.113.10',
    );

    // 2. http.request & http.get (both default export and live ESM named import)
    assert.throws(
      () => http.request({ hostname: 'blocked.example.com', port: 80 }),
      (e: unknown) => e instanceof EgressRefusedError && e.code === UNMAPPED_REFUSED && e.channel === 'http.request',
    );
    assert.throws(
      () => httpRequest('https://blocked.example.org/test'),
      (e: unknown) => e instanceof EgressRefusedError && e.code === UNMAPPED_REFUSED && e.channel === 'http.request',
    );
    assert.throws(
      () => http.get({ hostname: 'blocked.example.com', port: 80 }),
      (e: unknown) => e instanceof EgressRefusedError && e.code === UNMAPPED_REFUSED && e.channel === 'http.get',
    );

    // 3. https.request & https.get (both default export and live ESM named import)
    assert.throws(
      () => https.request({ hostname: 'api.example.com', port: 443 }),
      (e: unknown) => e instanceof EgressRefusedError && e.code === UNMAPPED_REFUSED && e.channel === 'https.request',
    );
    assert.throws(
      () => httpsRequest({ hostname: 'api.example.org', port: 443 }),
      (e: unknown) => e instanceof EgressRefusedError && e.code === UNMAPPED_REFUSED && e.channel === 'https.request',
    );
    assert.throws(
      () => https.get('https://api.example.com/health'),
      (e: unknown) => e instanceof EgressRefusedError && e.code === UNMAPPED_REFUSED && e.channel === 'https.get',
    );

    // 4. tls.connect (both default export, live ESM named import, and port/host overload)
    assert.throws(
      () => tls.connect({ host: 'db.example.com', port: 5432 }),
      (e: unknown) => e instanceof EgressRefusedError && e.code === UNMAPPED_REFUSED && e.channel === 'tls.connect',
    );
    assert.throws(
      () => tlsConnect(443, 'smtp.example.org'),
      (e: unknown) => e instanceof EgressRefusedError && e.code === UNMAPPED_REFUSED && e.channel === 'tls.connect',
    );

    const summary = trap.summary();
    assert.equal(summary.refusedCount, 10);
    assert.equal(summary.allowedCount, 0);
  });
});

test('egress trap permits loopback requests to a real local HTTP server and restores originals cleanly on uninstall', async (t) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok-loopback');
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => { resolve(); });
  });
  t.after(() => { server.close(); });
  const addr = server.address() as AddressInfo;
  const localUrl = `http://127.0.0.1:${addr.port}/ping`;

  const origFetch = Reflect.get(globalThis, 'fetch');
  const origHttpReq = http.request;
  const origHttpsReq = https.request;
  const origTlsConn = tls.connect;

  const trap = installEgressTrap({ allowLoopback: true });
  try {
    const resp = await fetch(localUrl, { signal: AbortSignal.timeout(2000) });
    assert.equal(resp.status, 200);
    assert.equal(await resp.text(), 'ok-loopback');

    const body = await new Promise<string>((resolve, reject) => {
      const req = http.get(localUrl, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => { data += chunk; });
        res.on('end', () => { resolve(data); });
      });
      req.on('error', reject);
    });
    assert.equal(body, 'ok-loopback');
    assert.equal(trap.allowed.length, 2);
    assert.equal(trap.refused.length, 0);
  } finally {
    trap.uninstall();
    // Idempotent second uninstall must not throw.
    trap.uninstall();
  }

  assert.equal(trap.active, false);
  assert.equal(Reflect.get(globalThis, 'fetch'), origFetch);
  assert.equal(http.request, origHttpReq);
  assert.equal(https.request, origHttpsReq);
  assert.equal(tls.connect, origTlsConn);
});

test('egress trap with allowLoopback:false refuses even localhost and 127.0.0.1', async () => {
  await withEgressTrap({ allowLoopback: false }, async (trap) => {
    await assert.rejects(
      () => fetch('http://127.0.0.1:9999/nope', { signal: AbortSignal.timeout(500) }),
      (e: unknown) => e instanceof EgressRefusedError && e.code === UNMAPPED_REFUSED,
    );
    assert.throws(
      () => http.request({ port: 9999 }),
      (e: unknown) => e instanceof EgressRefusedError && e.code === UNMAPPED_REFUSED && e.host === 'localhost',
    );
    assert.equal(trap.refused.length, 2);
  });
});

test('runEgressTrapCli exits 0 for allowed hosts, 1 for refused hosts, and 2 for invalid args', () => {
  const capture = (argv: readonly string[]) => {
    const out: string[] = [], err: string[] = [];
    const code = runEgressTrapCli(argv, { out: (l) => { out.push(l); }, err: (l) => { err.push(l); } });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  assert.equal(capture(['--check', 'http://127.0.0.1:8080', '--json']).code, 0);
  const refused = capture(['--check', 'https://blocked.example.com']);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /UNMAPPED_REFUSED/);
  assert.equal(capture([]).code, 2);
});
