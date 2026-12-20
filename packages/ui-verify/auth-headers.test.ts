// auth-headers.test: strict header/cookie parsing, 0600 enforcement, cross-origin stripping, and CLI --header/--cookie-file/--expect-status.
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { makeTmp } from '../../test-support/harness.ts';
import { createAgentBrowserDriver, type AgentBrowserRunner } from './agent-browser-driver.ts';
import { loadAuthHeaders, parseHeaderSpec, readCookieFileLines } from './auth-headers.ts';
import { apiGet, HttpDriver, runCli } from './siso-ui.ts';

async function serveAuth(t: TestContext): Promise<{ origin: string; seen: Array<Record<string, string | undefined>> }> {
  const seen: Array<Record<string, string | undefined>> = [];
  const srv = createServer((req, res) => {
    const auth = req.headers['authorization'];
    const cookie = req.headers['cookie'];
    const xRole = req.headers['x-role'];
    seen.push({ url: req.url, auth, cookie: Array.isArray(cookie) ? cookie.join('; ') : cookie, xRole: Array.isArray(xRole) ? xRole.join(',') : xRole });
    if (req.url === '/private') {
      if (auth !== 'Bearer secret-loopback-tok' || cookie !== 'sid=ok123') {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, role: xRole ?? 'user' }));
      return;
    }
    if (req.url === '/page') {
      if (auth !== 'Bearer secret-loopback-tok') {
        res.writeHead(401, { 'content-type': 'text/html' }).end('<html><body><h1>Denied</h1></body></html>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' }).end('<html><body><h1>Dashboard</h1><button>Refresh</button></body></html>');
      return;
    }
    res.writeHead(404).end('not found');
  });
  await new Promise<void>((ok) => { srv.listen(0, '127.0.0.1', ok); });
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  return { origin: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, seen };
}

test('parseHeaderSpec, readCookieFileLines and loadAuthHeaders validate syntax, 0600 perms and merge cookies', (t) => {
  assert.deepEqual(parseHeaderSpec('Authorization: Bearer abc=123'), { name: 'Authorization', value: 'Bearer abc=123' });
  assert.deepEqual(parseHeaderSpec('X-Role=admin'), { name: 'X-Role', value: 'admin' });
  for (const bad of ['', ':val', '=val', 'NoSep', 'Bad Name: 1', 'X-A: 1\r\nX-B: 2', 'X-A: 1\nX-B: 2']) {
    assert.throws(() => parseHeaderSpec(bad), /invalid --header/, JSON.stringify(bad));
  }

  const dir = makeTmp(t, 'auth-hdr');
  assert.throws(() => readCookieFileLines(join(dir, 'missing.txt')), /not found/);

  const wide = join(dir, 'wide.txt');
  writeFileSync(wide, 'sid=abc\n');
  chmodSync(wide, 0o644);
  assert.throws(() => readCookieFileLines(wide), /mode 0600/);

  const empty = join(dir, 'empty.txt');
  writeFileSync(empty, '# comment only\n\n');
  chmodSync(empty, 0o600);
  assert.throws(() => readCookieFileLines(empty), /no cookies/);

  const malformed = join(dir, 'bad.txt');
  writeFileSync(malformed, 'not-a-cookie-pair\n');
  chmodSync(malformed, 0o600);
  assert.throws(() => readCookieFileLines(malformed), /malformed cookie/);

  const good = join(dir, 'cookies.txt');
  writeFileSync(good, '# session\n  sid=ok123  \ntheme=dark\n');
  chmodSync(good, 0o600);
  assert.deepEqual(readCookieFileLines(good), ['sid=ok123', 'theme=dark']);

  const merged = loadAuthHeaders({
    headers: ['x-role: viewer', 'X-Role: admin', 'cookie: pre=1'],
    cookieFile: good,
  });
  assert.deepEqual(merged, { 'X-Role': 'admin', cookie: 'pre=1; sid=ok123; theme=dark' });

  const cookieOnly = loadAuthHeaders({ cookieFile: good });
  assert.deepEqual(cookieOnly, { Cookie: 'sid=ok123; theme=dark' });
});

test('siso-ui CLI forwards --header and 0600 --cookie-file to api-get, http driver and agent-browser; --expect-status checks 401', async (t) => {
  const { origin, seen } = await serveAuth(t);
  const dir = makeTmp(t, 'auth-cli');
  const cookieFile = join(dir, 'c.txt');
  writeFileSync(cookieFile, 'sid=ok123\n');
  chmodSync(cookieFile, 0o600);

  // Unauthenticated negative control: expects 401 -> exit 0; expecting 200 -> exit 1
  let outUnauth = '';
  const code401 = await runCli(['api-get', '/private', '--url', origin, '--expect-status', '401'], {
    out: (s) => { outUnauth += s; },
    err: () => {},
    makeDriver: () => Promise.reject(new Error('no driver')),
    fetch,
  });
  assert.equal(code401, 0, outUnauth);
  assert.match(outUnauth, /^HTTP 401/);

  const codeWrongExpect = await runCli(['api-get', '/private', '--url', origin, '--expect-status', '200'], {
    out: () => {},
    err: () => {},
    makeDriver: () => Promise.reject(new Error('no driver')),
    fetch,
  });
  assert.equal(codeWrongExpect, 1);

  const codeBadExpect = await runCli(['api-get', '/private', '--url', origin, '--expect-status', '999'], {
    out: () => {},
    err: () => {},
    makeDriver: () => Promise.reject(new Error('no driver')),
    fetch,
  });
  assert.equal(codeBadExpect, 2);

  // Authenticated api-get with both --header and --cookie-file -> 200
  let outAuth = '';
  const code200 = await runCli(
    ['api-get', '/private', '--url', origin, '--header', 'Authorization: Bearer secret-loopback-tok', '--header', 'X-Role=ops', '--cookie-file', cookieFile],
    {
      out: (s) => { outAuth += s; },
      err: () => {},
      makeDriver: () => Promise.reject(new Error('no driver')),
      fetch,
    },
  );
  assert.equal(code200, 0, outAuth);
  assert.match(outAuth, /"role": "ops"/);

  // Bad header fails closed exit 2 before network call
  const beforeCount = seen.length;
  let badErr = '';
  const badHdrCode = await runCli(['api-get', '/private', '--url', origin, '--header', 'Bad Header: x'], {
    out: () => {},
    err: (s) => { badErr += s; },
    makeDriver: () => Promise.reject(new Error('no driver')),
    fetch,
  });
  assert.equal(badHdrCode, 2);
  assert.match(badErr, /invalid --header/);
  assert.equal(seen.length, beforeCount);

  // HttpDriver carries auth headers
  const d = new HttpDriver(fetch, { Authorization: 'Bearer secret-loopback-tok' });
  await d.goto(`${origin}/page`);
  assert.match(await d.content(), /Dashboard/);

  // apiGet carries auth headers directly
  const direct = await apiGet(origin, '/private', fetch, { Authorization: 'Bearer secret-loopback-tok', Cookie: 'sid=ok123' });
  assert.equal(direct.status, 200);

  // agent-browser driver passes --headers JSON scoped to origin
  const abCalls: Array<readonly string[]> = [];
  const runner: AgentBrowserRunner = (_bin, args) => {
    abCalls.push(args);
    return Promise.resolve({ code: 0, stdout: 'ok', stderr: '' });
  };
  const ab = createAgentBrowserDriver({ runner, session: 'auth-s', headers: { Authorization: 'Bearer t1' } });
  await ab.goto('http://127.0.0.1:8790/board/');
  assert.deepEqual(abCalls[0], [
    '--session', 'auth-s', '--allowed-domains', '127.0.0.1',
    '--headers', '{"Authorization":"Bearer t1"}', 'open', 'http://127.0.0.1:8790/board/',
  ]);

  // --help advertises --header, --cookie-file, and --expect-status
  let helpOut = '';
  assert.equal(await runCli(['--help'], {
    out: (s) => { helpOut += s; },
    err: () => {},
    makeDriver: () => Promise.reject(new Error('no driver')),
    fetch,
  }), 0);
  assert.match(helpOut, /--expect-status/);

  // runCli forwards loaded authHeaders to makeDriver for both snapshot and smoke
  const driverHeaders: Array<Readonly<Record<string, string>> | undefined> = [];
  const snapCode = await runCli(
    ['snapshot', '--url', `${origin}/page`, '--header', 'Authorization: Bearer secret-loopback-tok'],
    {
      out: () => {},
      err: () => {},
      makeDriver: (_name, hdrs) => {
        driverHeaders.push(hdrs);
        return Promise.resolve(new HttpDriver(fetch, hdrs));
      },
      fetch,
    },
  );
  assert.equal(snapCode, 0);
  const smokeCode = await runCli(
    ['smoke', '--url', `${origin}/page`, '--header', 'Authorization: Bearer secret-loopback-tok', '--viewports', '1280x800'],
    {
      out: () => {},
      err: () => {},
      makeDriver: (_name, hdrs) => {
        driverHeaders.push(hdrs);
        return Promise.resolve(new HttpDriver(fetch, hdrs));
      },
      fetch,
    },
  );
  assert.equal(smokeCode, 0);
  assert.deepEqual(driverHeaders, [
    { Authorization: 'Bearer secret-loopback-tok' },
    { Authorization: 'Bearer secret-loopback-tok' },
  ]);
});

test('HttpDriver keeps headers on same-origin redirect and strips all custom headers on cross-origin 307 redirect', async () => {
  const seenHeaders: Array<{ url: string; auth: string | null; role: string | null }> = [];
  const fakeFetch = (url: string, init?: RequestInit): Promise<Response> => {
    const h = new Headers(init?.headers);
    seenHeaders.push({ url, auth: h.get('authorization'), role: h.get('x-role') });
    if (url === 'http://127.0.0.1:1001/start') {
      return Promise.resolve(new Response('', { status: 302, headers: { location: 'http://127.0.0.1:1001/same' } }));
    }
    if (url === 'http://127.0.0.1:1001/same') {
      return Promise.resolve(new Response('', { status: 307, headers: { location: 'http://127.0.0.1:1002/landed' } }));
    }
    return Promise.resolve(new Response('<html><body>ok</body></html>', { status: 200, headers: { 'content-type': 'text/html' } }));
  };
  const d = new HttpDriver(fakeFetch, { Authorization: 'Bearer keep-same-origin-only', 'X-Role': 'ops' });
  await d.goto('http://127.0.0.1:1001/start');
  assert.deepEqual(seenHeaders, [
    { url: 'http://127.0.0.1:1001/start', auth: 'Bearer keep-same-origin-only', role: 'ops' },
    { url: 'http://127.0.0.1:1001/same', auth: 'Bearer keep-same-origin-only', role: 'ops' },
    { url: 'http://127.0.0.1:1002/landed', auth: null, role: null },
  ]);
});
