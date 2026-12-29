import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { must } from '../../test-support/support.ts';
import { field, parseJson } from '../contract/contract.api.ts';
import { CRUCIBLE_FAMILIES, runSecurityCrucible, SECURITY_CRUCIBLE_SCHEMA, type CrucibleReport, type CrucibleSpec } from './index.ts';

/** Each bug the shop can be built with, and exactly what the crucible must say about it. */
const BUGS = {
  'lets nobody in': ['auth/no-token'],
  'trusts alg none': ['auth/alg-none'],
  'ignores a wrong signature': ['auth/bad-signature', 'auth/changed-claims'],
  'ignores a missing signature': ['auth/no-signature'],
  'ignores expiry': ['auth/expired-token'],
  'shows any record': ['idor/record-exposed'],
  'answers strangers with 200': ['idor/not-refused'],
  'no csp': ['headers/csp'],
  'no nosniff': ['headers/nosniff'],
  'no frame options': ['headers/frame-options'],
  'no referrer policy': ['headers/referrer-policy'],
  'says what it runs on': ['headers/powered-by'],
  'shows its stack': ['leaks/stack-trace'],
  'breaks on bad json': ['leaks/unhandled-error'],
  'pastes values into sql': ['injection/sql-boolean', 'injection/sql-error'],
  'runs templates': ['injection/template'],
  'prints markup': ['injection/markup'],
  'opens any file': ['traversal/file-read'],
  'guards only get': ['verbs/method-opens-route', 'verbs/override-opens-route'],
  'believes the override header': ['verbs/override-opens-route'],
  'echoes trace': ['verbs/trace-echo'],
  'writes raw headers': ['crlf/header-planted'],
  'takes any size': ['oversize/accepted'],
  'dies of a large body': ['control/down-afterwards'],
} as const;
type Bug = keyof typeof BUGS;
const ALL = Object.keys(BUGS) as Bug[];

const MARKER = 'Mrs Owner, 12 Shop Street', LIMIT = 256 * 1024;
const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
const escape = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

interface Shop { readonly url: string; readonly spec: CrucibleSpec; readonly tokens: readonly string[] }
/** A small shop with a real database. Without bugs it is meant to be right; each bug is one line that a tired person could write. */
async function shop(t: TestContext, ...planted: readonly Bug[]): Promise<Shop> {
  const has = (bug: Bug): boolean => planted.includes(bug);
  const secret = randomBytes(32), db = new DatabaseSync(':memory:');
  let dead = false;
  db.exec(`CREATE TABLE item (name TEXT); INSERT INTO item VALUES ('tea'), ('salt')`);
  const mac = (text: string): Buffer => createHmac('sha256', secret).update(text).digest();
  const sign = (sub: string, exp: number): string => {
    const text = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, exp })}`;
    return `${text}.${mac(text).toString('base64url')}`;
  };
  const soon = Math.floor(Date.now() / 1000) + 3600;
  const [owner, stranger, expired] = [sign('acme', soon), sign('other', soon), sign('acme', soon - 7200)];

  const tenantOf = (req: IncomingMessage): string | null => {
    if (dead) return null;
    if (has('guards only get') && req.method !== 'GET') return 'acme';
    if (has('believes the override header') && req.headers['x-http-method-override']) return 'acme';
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (token === undefined) return has('lets nobody in') && req.method === 'GET' ? 'acme' : null;
    const [head = '', claims = '', signature = ''] = token.split('.');
    const read = (part: string, key: string): unknown => field(parseJson(Buffer.from(part, 'base64url').toString()), key);
    const none = has('trusts alg none') && String(read(head, 'alg')).toLowerCase() === 'none';
    if (!none) {
      if (read(head, 'alg') !== 'HS256') return null;
      const got = Buffer.from(signature, 'base64url'), want = mac(`${head}.${claims}`);
      const right = got.length === want.length && timingSafeEqual(got, want);
      if (!right && !(got.length === 0 ? has('ignores a missing signature') : has('ignores a wrong signature'))) return null;
    }
    if (!has('ignores expiry') && Number(read(claims, 'exp')) * 1000 < Date.now()) return null;
    return String(read(claims, 'sub'));
  };

  const answer = (req: IncomingMessage, res: ServerResponse, raw: Buffer | null): void => {
    const headers: Readonly<Record<string, string | false>> = {
      'content-security-policy': !has('no csp') && `default-src 'none'`, 'x-content-type-options': !has('no nosniff') && 'nosniff',
      'x-frame-options': !has('no frame options') && 'DENY', 'referrer-policy': !has('no referrer policy') && 'no-referrer',
      'x-powered-by': has('says what it runs on') && 'Shop 1.0',
    };
    for (const [k, v] of Object.entries(headers)) if (v !== false) res.setHeader(k, v);
    const reply = (status: number, body: unknown, type = 'application/json'): void => {
      res.writeHead(status, { 'content-type': type }).end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    if (raw === null) { dead = has('dies of a large body'); res.setHeader('connection', 'close'); reply(413, { error: 'too large' }); return; }
    const url = must(req.url), [path = '', query = ''] = url.split('?');
    if (req.method === 'TRACE') { if (has('echoes trace')) reply(200, req.rawHeaders.join('\n'), 'message/http'); else reply(405, { error: 'no' }); return; }
    if (path === '/') { reply(200, { shop: 'open' }); return; }
    if (!/^\/(?:me|orders|search|hello|files|go|import)\b/.test(path)) { reply(404, { error: 'not found' }); return; }
    const tenant = tenantOf(req);
    if (tenant === null) { reply(401, { error: 'sign in' }); return; }
    if (raw.length > 0) {
      try { parseJson(raw.toString()); } catch (e) {
        if (has('breaks on bad json')) reply(500, { error: 'oops' });
        else reply(400, { error: has('shows its stack') && e instanceof Error ? e.stack : 'not JSON' });
        return;
      }
    }
    const value = new URLSearchParams(query).get('q') ?? '';
    if (path === '/me' || path === '/import') reply(200, { tenant });
    else if (path === '/orders/1') {
      if (tenant === 'acme' || has('shows any record')) reply(200, { id: 1, to: MARKER });
      else reply(has('answers strangers with 200') ? 200 : 404, { error: 'not found' });
    } else if (path === '/search') {
      try {
        const rows = has('pastes values into sql') 
          ? db.prepare([`SELECT name FROM item WHERE name = '`, value, `'`].join('')).all()
          : db.prepare('SELECT name FROM item WHERE name = ?').all(value);
        reply(200, { q: value, at: 'search', rows });
      } catch (e) { reply(400, { error: String(e) }); }
    } else if (path === '/hello') {
      const text = has('runs templates') ? value.replace(/\{\{(\d+)\*(\d+)\}\}/g, (_, a: string, b: string) => String(Number(a) * Number(b))) : value;
      reply(200, `<p>Hello ${has('prints markup') ? text : escape(text)}</p>`, 'text/html');
    } else if (path.startsWith('/files/')) {
      const name = decodeURIComponent(path.slice('/files/'.length));
      if (has('opens any file') || name === 'crucible.test.ts') {
        try { reply(200, readFileSync(join(import.meta.dirname, name), 'utf8'), 'text/plain'); } catch { reply(404, { error: 'not found' }); }
      } else reply(404, { error: 'not found' });
    } else if (path === '/go') {
      if (has('writes raw headers')) must(res.socket).end(`HTTP/1.1 302 Found\r\nLocation: /${value}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      else res.writeHead(302, { location: `/${encodeURIComponent(value)}` }).end();
    } else reply(404, { error: 'not found' });
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    let size = 0, refused = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= LIMIT || has('takes any size')) chunks.push(c);
      else if (!refused) { refused = true; answer(req, res, null); }
    });
    // The large body is not JSON, and a service that takes any size here does not look.
    req.on('end', () => { if (!refused) answer(req, res, size > LIMIT ? Buffer.alloc(0) : Buffer.concat(chunks)); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); db.close(); });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, tokens: [owner, stranger, expired],
    spec: {
      tokens: { owner, stranger, expired }, protectedRoutes: [{ path: '/me' }], ownedRecords: [{ path: '/orders/1', marker: MARKER }], publicPath: '/',
      injection: [{ path: '/search?q={payload}' }, { path: '/hello?q={payload}' }],
      traversal: [{ path: '/files/{payload}' }], crlf: [{ path: '/go?q={payload}' }],
      oversize: [{ path: '/import' }], oversizeBytes: LIMIT * 4,
    },
  };
}
const ids = (r: CrucibleReport): string[] => [...new Set(r.findings.map((f) => f.id))].toSorted();

test('a hardened service passes every probe of every family', async (t) => {
  const s = await shop(t), r = await runSecurityCrucible(s.url, s.spec);
  assert.deepEqual(r.findings, []);
  assert.equal(r.schema, SECURITY_CRUCIBLE_SCHEMA);
  assert.equal(r.verdict, 'pass');
  assert.deepEqual([r.counts, r.notRun], [{ critical: 0, high: 0, medium: 0, low: 0 }, []]);
  for (const family of [...CRUCIBLE_FAMILIES, 'control'] as const) assert.ok(r.probes[family] > 0, family);
});

test('each planted bug alone gives exactly its own findings', async (t) => {
  for (const bug of ALL) {
    const s = await shop(t, bug), r = await runSecurityCrucible(s.url, s.spec);
    assert.deepEqual([r.verdict, ids(r)], ['fail', [...BUGS[bug]]], bug);
    assert.equal(Object.values(r.counts).reduce((a, b) => a + b, 0), r.findings.length);
  }
});

const run = promisify(execFile);
test('a service with every bug at once fails on every one, with commands that work and no token in the report', async (t) => {
  // Three cannot show next to the others: a stranger who is shown the record is not refused, bad JSON fails in one way only, and a service
  // that takes any size does not die of one. Each of them is proven alone, above.
  const hidden = new Set<Bug>(['answers strangers with 200', 'breaks on bad json', 'dies of a large body']);
  const planted = ALL.filter((b) => !hidden.has(b));
  const s = await shop(t, ...planted), r = await runSecurityCrucible(s.url, s.spec);
  assert.equal(r.verdict, 'fail');
  assert.deepEqual(ids(r), [...new Set(planted.flatMap((b) => [...BUGS[b]]))].toSorted());
  const order = r.findings.map((f) => ['critical', 'high', 'medium', 'low'].indexOf(f.severity));
  assert.deepEqual(order, order.toSorted((a, b) => a - b), 'the worst comes first');
  const text = JSON.stringify(r), [owner = '', stranger = ''] = s.tokens;
  for (const token of s.tokens) assert.ok(!text.includes(token) && !text.includes(must(token.split('.')[2])));

  const again = async (id: string): Promise<string> => {
    const command = must(r.findings.find((f) => f.id === id)).reproducer;
    return (await run('sh', ['-c', `${command} -s`], { env: { ...process.env, OWNER_TOKEN: owner, STRANGER_TOKEN: stranger } })).stdout;
  };
  assert.match(await again('idor/record-exposed'), /12 Shop Street/);
  assert.match(await again('traversal/file-read'), /root:/);
  assert.match(await again('crlf/header-planted'), /^x-crucible-planted: 1/m);
  assert.match(await again('injection/sql-boolean'), /salt/);
  assert.match(await again('oversize/accepted'), /200 OK/);
});

test('a service that refuses everybody, or is not there, does not pass', async (t) => {
  const s = await shop(t), wrong = (await shop(t)).spec;
  const refusing = await runSecurityCrucible(s.url, { ...s.spec, tokens: wrong.tokens });
  assert.equal(refusing.verdict, 'fail');
  assert.ok(['control/owner-refused', 'control/stranger-refused'].every((id) => ids(refusing).includes(id)));
  const noMarker = await runSecurityCrucible(s.url, { ...s.spec, ownedRecords: [{ path: '/orders/1', marker: 'not in there' }] });
  assert.deepEqual(ids(noMarker), ['control/marker-missing']);
  const gone = await runSecurityCrucible('http://127.0.0.1:1', s.spec);
  assert.equal(gone.verdict, 'fail');
  assert.ok(ids(gone).includes('control/no-answer'));
});

test('what was not looked at is named, and is not a pass without a reason', async (t) => {
  const { url, spec: { traversal: _t, crlf: _c, ...spec } } = await shop(t);
  const partly = await runSecurityCrucible(url, spec);
  assert.deepEqual([partly.verdict, partly.notRun, partly.findings], ['incomplete', ['traversal', 'crlf'], []]);
  const notApplicable = { traversal: 'serves no files', crlf: 'never redirects' };
  const excused = await runSecurityCrucible(url, { ...spec, notApplicable });
  assert.deepEqual([excused.verdict, excused.notRun, excused.notApplicable], ['pass', [], notApplicable]);
});

test('attacks nothing but loopback, and refuses a spec that could not prove anything', async (t) => {
  const { url, spec } = await shop(t);
  for (const target of ['http://example.com', 'https://10.0.0.8', 'http://0.0.0.0', 'http://127.0.0.1.example.com', 'http://[2001:db8::1]']) {
    await assert.rejects(runSecurityCrucible(target, spec), /is not loopback/, target);
  }
  for (const target of ['file:///etc/passwd', 'http://user@127.0.0.1', 'http://127.0.0.1/path']) {
    await assert.rejects(runSecurityCrucible(target, spec), /crucible:/, target);
  }
  const named = await runSecurityCrucible(url.replace('127.0.0.1', 'localhost'), spec);
  assert.equal(named.verdict, 'pass');
  const { owner } = spec.tokens;
  const useless: readonly Partial<CrucibleSpec>[] = [
    { tokens: { ...spec.tokens, stranger: owner } }, { tokens: { ...spec.tokens, expired: '' } }, { protectedRoutes: [] }, { ownedRecords: [] },
    { ownedRecords: [{ path: '/orders/1', marker: '' }] }, { injection: [{ path: '/search' }] },
    { publicPath: 'http://example.com/' }, { notApplicable: { crlf: ' ' } },
  ];
  for (const bad of useless) await assert.rejects(runSecurityCrucible(url, { ...spec, ...bad }), /crucible:/, JSON.stringify(Object.keys(bad)));
});
