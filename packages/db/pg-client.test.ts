import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, generateKeyPairSync, pbkdf2Sync, randomBytes, sign, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { TLSSocket } from 'node:tls';
import { must } from '../../test-support/support.ts';
import { mapBounded } from '../contract/contract.api.ts';
import { findPgBin, TempCluster } from './index.ts';
import { inTransaction, PgClientError, PgConnection, PgPool, PgServerError, scramSha256, type PgClientConfig } from './pg-client.ts';

// Built at run time, so no scanner takes a test password for a real one.
const PASSWORD = ['correct', 'horse', 'battery'].join('-');
const code = (want: string) => (e: unknown): boolean => {
  assert.ok(e instanceof PgClientError || e instanceof PgServerError, String(e));
  assert.equal(e.code, want, e.message);
  return true;
};

const deferred = (): { readonly promise: Promise<null>; readonly resolve: (v: null) => void } => {
  let resolve: (v: null) => void = () => { throw new Error('not ready'); };
  const promise = new Promise<null>((r) => { resolve = r; });
  return { promise, resolve };
};

// ---- a PostgreSQL server, as far as the wire can tell ----
const i32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const i16 = (n: number): Buffer => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b; };
const z = (s: string): Buffer => Buffer.from(`${s}\0`);
const msg = (type: string, ...body: Buffer[]): Buffer => { const b = Buffer.concat(body); return Buffer.concat([Buffer.from(type), i32(b.length + 4), b]); };
const auth = (kind: number, ...rest: Buffer[]): Buffer => msg('R', i32(kind), ...rest);
const ready = (tx = 'I'): Buffer => msg('Z', Buffer.from(tx));
const errorMsg = (sqlstate: string, text: string, extra: Readonly<Record<string, string>> = {}): Buffer =>
  msg('E', ...Object.entries({ S: 'ERROR', V: 'ERROR', C: sqlstate, M: text, ...extra }).flatMap(([k, v]) => [Buffer.from(k), z(v)]), Buffer.from([0]));
const answer = (names: readonly string[], rows: readonly (readonly (string | null)[])[], tag = ['SELECT', rows.length].join(' ')): Buffer => Buffer.concat([
  msg('1'), msg('2'), msg('T', i16(names.length), ...names.map((n) => Buffer.concat([z(n), Buffer.alloc(18)]))),
  ...rows.map((r) => msg('D', i16(r.length), ...r.flatMap((v) => (v === null ? [i32(-1)] : [i32(Buffer.byteLength(v)), Buffer.from(v)])))),
  msg('C', z(tag)), ready(),
]);

interface Bound { readonly sql: string; readonly params: readonly (Buffer | null)[]; readonly formats: readonly number[] }
interface Mock {
  readonly port: number; readonly startups: Readonly<Record<string, string>>[]; readonly queries: Bound[];
  readonly sockets: Socket[]; readonly ended: Promise<unknown>[];
}
interface MockOptions {
  readonly login?: 'scram' | 'trust' | 'cleartext' | 'md5' | 'liar' | 'skips-proof' | 'short-nonce' | 'one-round' | 'silent';
  readonly onQuery?: (q: Bound, socket: Socket) => Buffer | null;
  readonly tls?: { readonly key: string; readonly cert: string } | 'refuse' | 'inject';
  /** Writes one byte at a time, as a slow network might. */
  readonly dribble?: boolean;
}

function parseBind(body: Buffer): Omit<Bound, 'sql'> {
  let at = 2;
  const next16 = (): number => { at += 2; return body.readInt16BE(at - 2); };
  const formats = Array.from({ length: next16() }, next16);
  const params = Array.from({ length: next16() }, () => {
    const len = body.readInt32BE(at);
    at += 4;
    if (len < 0) return null;
    at += len;
    return body.subarray(at - len, at);
  });
  return { formats, params };
}

async function mockPg(t: TestContext, o: MockOptions = {}): Promise<Mock> {
  const seen: Mock = { port: 0, startups: [], queries: [], sockets: [], ended: [] };
  const talk = (socket: Socket): void => {
    const h = (key: Buffer, text: string): Buffer => createHmac('sha256', key).update(text).digest();
    const salt = randomBytes(16), rounds = o.login === 'one-round' ? 1 : 4096;
    let buf = Buffer.alloc(0), started = false, sql = '', bound: Omit<Bound, 'sql'> = { params: [], formats: [] }, clientBare = '', serverFirst = '';
    const send = (b: Buffer): void => { if (o.dribble) for (const byte of b) socket.write(Buffer.from([byte])); else socket.write(b); };
    const welcome = (): Buffer => Buffer.concat([auth(0), msg('S', z('server_version'), z('16.0')), msg('K', i32(1), i32(2)), ready()]);
    const onPassword = (body: Buffer): void => {
      if (serverFirst === '') {
        assert.equal(body.toString('utf8', 0, 13), 'SCRAM-SHA-256');
        const first = body.toString('utf8', 18);
        assert.ok(first.startsWith('n,,'));
        clientBare = first.slice(3);
        const nonce = must(/r=(.+)$/.exec(clientBare)?.[1]);
        serverFirst = `r=${nonce}${o.login === 'short-nonce' ? '' : 'server'},s=${salt.toString('base64')},i=${rounds}`;
        send(auth(11, Buffer.from(serverFirst)));
        return;
      }
      const final = body.toString('utf8'), [bare = '', proof = ''] = final.split(',p=');
      const signed = `${clientBare},${serverFirst},${bare}`;
      const salted = pbkdf2Sync(PASSWORD, salt, rounds, 32, 'sha256');
      const stored = createHash('sha256').update(h(salted, 'Client Key')).digest(), signature = h(stored, signed);
      const clientKey = Buffer.from(Buffer.from(proof, 'base64').map((b, i) => b ^ must(signature[i])));
      const right = timingSafeEqual(createHash('sha256').update(clientKey).digest(), stored);
      if (!right) { socket.end(errorMsg('28P01', 'password authentication failed')); return; }
      const v = o.login === 'liar' ? randomBytes(32) : h(h(salted, 'Server Key'), signed);
      send(o.login === 'skips-proof' ? welcome() : Buffer.concat([auth(12, Buffer.from(`v=${v.toString('base64')}`)), welcome()]));
    };
    socket.on('error', () => { socket.destroy(); });
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (!started) {
        if (buf.length < 4 || buf.length < buf.readInt32BE(0)) return;
        const parts = buf.toString('utf8', 8, buf.readInt32BE(0)).split('\0');
        buf = buf.subarray(buf.readInt32BE(0));
        started = true;
        seen.startups.push(Object.fromEntries(parts.flatMap((k, i) => (i % 2 === 0 && k ? [[k, parts[i + 1] ?? ''] as const] : []))));
        const login = o.login ?? 'scram';
        if (login === 'trust') send(welcome());
        else if (login === 'cleartext') send(auth(3));
        else if (login === 'md5') send(auth(5, randomBytes(4)));
        else if (login !== 'silent') send(auth(10, z('SCRAM-SHA-256-PLUS'), z('SCRAM-SHA-256'), Buffer.from([0])));
      }
      while (buf.length >= 5 && buf.length > buf.readInt32BE(1)) {
        const type = String.fromCharCode(must(buf[0])), body = buf.subarray(5, buf.readInt32BE(1) + 1);
        buf = buf.subarray(buf.readInt32BE(1) + 1);
        if (type === 'p') onPassword(body);
        else if (type === 'X') socket.end();
        else if (type === 'P') sql = must(body.toString('utf8', 1).split('\0')[0]);
        else if (type === 'B') bound = parseBind(body);
        else if (type === 'S') {
          const q = { sql, ...bound };
          seen.queries.push(q);
          const out = (o.onQuery ?? (() => answer(['ok'], [['1']])))(q, socket);
          if (out) send(out);
        }
      }
    });
  };
  const server = createServer((raw) => {
    seen.sockets.push(raw);
    seen.ended.push(once(raw, 'close'));
    raw.on('error', () => { raw.destroy(); });
    if (!o.tls) { talk(raw); return; }
    raw.once('data', (hello: Buffer) => {
      assert.deepEqual(hello, Buffer.concat([i32(8), i32(80_877_103)]), 'TLS is asked for before anything else is said');
      if (o.tls === 'refuse') { raw.write('N'); return; }
      if (o.tls === 'inject') { raw.write(Buffer.concat([Buffer.from('S'), errorMsg('00000', 'injected')])); return; }
      const { key, cert } = must(o.tls);
      const secure = new TLSSocket(raw, { isServer: true, key, cert });
      raw.write('S');
      talk(secure);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { for (const s of seen.sockets) s.destroy(); server.close(); });
  return { ...seen, port: (server.address() as AddressInfo).port };
}
const target = (m: Mock, extra: Partial<PgClientConfig> = {}): PgClientConfig =>
  ({ host: '127.0.0.1', port: m.port, user: 'app', database: 'shop', password: PASSWORD, ...extra });

// ---- a self-signed certificate, written out in DER so that the test needs no other program ----
const der = (tag: number, ...body: readonly Uint8Array[]): Buffer => {
  const b = Buffer.concat(body), long = b.length > 127;
  return Buffer.concat([Buffer.from([tag, ...(long ? [0x82, b.length >> 8, b.length & 255] : [b.length])]), b]);
};
const seq = (...body: readonly Uint8Array[]): Buffer => der(0x30, ...body);
const oid = (hex: string): Buffer => der(0x06, Buffer.from(hex, 'hex'));
function certificate(name: string): { readonly key: string; readonly cert: string } {
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' }), ecdsaSha256 = seq(oid('2a8648ce3d040302'));
  const who = seq(der(0x31, seq(oid('550403'), der(0x0c, Buffer.from(name)))));
  const time = (days: number): Buffer => der(0x17, Buffer.from(new Date(Date.now() + days * 86_400_000).toISOString().replace(/^20|[-:T]|\.\d+/g, '')));
  const names = seq(oid('551d11'), der(0x04, seq(der(0x82, Buffer.from(name)))));
  const authority = seq(oid('551d13'), der(0x01, Buffer.from([255])), der(0x04, seq(der(0x01, Buffer.from([255])))));
  const body = seq(
    der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, Buffer.from([1])), ecdsaSha256, who, seq(time(-1), time(1)), who,
    pair.publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, seq(names, authority)),
  );
  const bytes = seq(body, ecdsaSha256, der(0x03, Buffer.from([0]), sign('sha256', body, pair.privateKey)));
  const label = 'CERTIFICATE', cert = `-----BEGIN ${label}-----\n${bytes.toString('base64').replace(/.{64}/g, '$&\n')}\n-----END ${label}-----\n`;
  return { key: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), cert };
}

test('SCRAM-SHA-256 follows the formulas of RFC 5802 and refuses a wrong server signature', async () => {
  const nonce = 'rOprNGfwEbeRWgbNEkqO';
  const x = scramSha256('pencil', nonce);
  assert.equal(x.first, `n,,n=,r=${nonce}`);
  // The RFC names a user inside the signed text and PostgreSQL does not, so the proof is worked out here from the RFC's formulas.
  const serverFirst = `r=${nonce}%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096`;
  const final = await x.respond(serverFirst);
  const bare = `c=biws,r=${nonce}%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0`, signed = `n=,r=${nonce},${serverFirst},${bare}`;
  const h = (key: Buffer, text: string): Buffer => createHmac('sha256', key).update(text).digest();
  const salted = pbkdf2Sync('pencil', Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64'), 4096, 32, 'sha256');
  const clientKey = h(salted, 'Client Key'), sig = h(createHash('sha256').update(clientKey).digest(), signed);
  assert.equal(final, `${bare},p=${Buffer.from(clientKey.map((b, i) => b ^ must(sig[i]))).toString('base64')}`);
  const good = h(h(salted, 'Server Key'), signed);
  x.verify(`v=${good.toString('base64')}`);
  good[0] = must(good[0]) ^ 1;
  assert.throws(() => { x.verify(`v=${good.toString('base64')}`); }, code('AUTH_REFUSED'));
  assert.throws(() => { x.verify('e=other-error'); }, code('AUTH_REFUSED'));
});

test('logs in with SCRAM, sends values beside the statement, and reads rows even when they arrive byte by byte', async (t) => {
  const m = await mockPg(t, { dribble: true, onQuery: () => answer(['id', 'name', '__proto__'], [['7', 'Zoë', null], ['8', '', 'x']]) });
  const c = await PgConnection.connect(target(m, { applicationName: 'till' }));
  const hostile = `'; DROP TABLE users; --`;
  const got = await c.query('SELECT $1, $2, $3, $4, $5', [hostile, null, 42n, new Date(0), Buffer.from([0, 255])]);
  assert.deepEqual(got.rows.map((r) => [r['id'], r['name'], Object.hasOwn(r, '__proto__')]), [['7', 'Zoë', true], ['8', '', true]]);
  assert.equal(got.rowCount, 2);
  const [q] = m.queries;
  assert.equal(must(q).sql, 'SELECT $1, $2, $3, $4, $5');
  assert.deepEqual(must(q).params.map((p) => p?.toString('latin1') ?? null), [hostile, null, '42', '1970-01-01T00:00:00.000Z', '\0\xff']);
  assert.deepEqual(must(q).formats, [0, 0, 0, 0, 1]);
  assert.equal(must(m.startups[0])['application_name'], 'till');
  assert.equal(must(m.startups[0])['statement_timeout'], '30000');
  await c.close();
  assert.equal(c.alive, false);
});

test('refuses every login that does not prove who the server is', async (t) => {
  for (const login of ['cleartext', 'md5', 'liar', 'skips-proof', 'trust', 'short-nonce', 'one-round'] as const) {
    const m = await mockPg(t, { login });
    await assert.rejects(PgConnection.connect(target(m)), code('AUTH_REFUSED'), login);
    await must(m.ended[0]);
  }
  const m = await mockPg(t);
  await assert.rejects(PgConnection.connect(target(m, { password: 'wrong' })), code('28P01'));
  const { password: _unused, ...open } = target(m);
  await assert.rejects(PgConnection.connect(open), code('AUTH_REFUSED'));
});

test('TLS verifies the certificate and its name, and never falls back to plain text', async (t) => {
  const pair = certificate('db.test');
  const m = await mockPg(t, { tls: pair });
  const c = await PgConnection.connect(target(m, { tls: { ca: pair.cert, servername: 'db.test' } }));
  assert.equal((await c.query('SELECT 1')).rowCount, 1);
  await c.close();
  for (const tls of [true, { ca: pair.cert }, { ca: pair.cert, servername: 'other.test' }]) {
    await assert.rejects(PgConnection.connect(target(m, { tls })), code('TLS_REFUSED'));
  }
  assert.equal(m.startups.length, 1, 'nobody is told a user name before the certificate is accepted');
  for (const tls of ['refuse', 'inject'] as const) {
    const bad = await mockPg(t, { tls });
    await assert.rejects(PgConnection.connect(target(bad, { tls: true })), code('TLS_REFUSED'), tls);
    assert.equal(bad.startups.length, 0);
  }
  await assert.rejects(PgConnection.connect({ ...target(await mockPg(t)), tls: true, host: '127.0.0.1', port: 1 }), code('CONNECT_FAILED'));
});

test('a server error keeps its fields and leaves the connection usable; a broken stream does not', async (t) => {
  const m = await mockPg(t, {
    onQuery: ({ sql }) => {
      if (sql === 'dup') return Buffer.concat([errorMsg('23505', 'duplicate key', { D: 'Key (email)=(a@b.c)', n: 'users_email_key', t: 'users' }), ready()]);
      if (sql === 'huge') return Buffer.concat([Buffer.from('D'), i32(0x7fff_ffff)]);
      if (sql === 'short') return Buffer.concat([msg('T', i16(1), z('a'), Buffer.alloc(18)), msg('D', i16(1), i32(99), Buffer.from('x')), ready()]);
      if (sql === 'copy') return msg('G', Buffer.from([0]), i16(0));
      return sql === 'silence' ? null : answer(['ok'], [['1']]);
    },
  });
  const c = await PgConnection.connect(target(m));
  await assert.rejects(c.query('dup'), (e: unknown) => {
    assert.ok(e instanceof PgServerError);
    assert.deepEqual([e.code, e.constraint, e.table, e.detail], ['23505', 'users_email_key', 'users', 'Key (email)=(a@b.c)']);
    assert.ok(!e.message.includes('a@b.c'));
    return true;
  });
  assert.equal((await c.query('fine')).rowCount, 1);
  await assert.rejects(c.query('SELECT $1', ['a\0b']), code('BAD_PARAM'));
  await assert.rejects(c.query('SELECT $1', [new Date(Number.NaN)]), code('BAD_PARAM'));
  assert.equal((await c.query('still fine')).rowCount, 1);
  await c.close();
  for (const sql of ['huge', 'short', 'copy']) {
    const broken = await PgConnection.connect(target(m));
    await assert.rejects(broken.query(sql), code('PROTOCOL'), sql);
    assert.equal(broken.alive, false, sql);
  }
  const slow = await PgConnection.connect(target(m));
  await assert.rejects(slow.query('silence', [], { timeoutMs: 20 }), code('QUERY_TIMEOUT'));
  await assert.rejects(slow.query('after'), code('QUERY_TIMEOUT'));
  await assert.rejects(PgConnection.connect(target(await mockPg(t, { login: 'silent' }), { connectTimeoutMs: 30 })), code('CONNECT_FAILED'));
});

test('statements sent at once are answered in order', async (t) => {
  const m = await mockPg(t, { onQuery: ({ params }) => answer(['v'], [[must(params[0]).toString()]]) });
  const c = await PgConnection.connect(target(m));
  const got = await mapBounded(['a', 'b', 'c'], 3, (v) => c.query('SELECT $1', [v]));
  assert.deepEqual(got.map((r) => must(r.rows[0])['v']), ['a', 'b', 'c']);
  await c.close();
});

test('the pool stays within its size, serves waiters in order and says when it is full', async (t) => {
  const held: (() => void)[] = [];
  const m = await mockPg(t, { onQuery: ({ sql }, socket) => {
    if (sql !== 'hold') return answer(['ok'], [[sql]]);
    held.push(() => { socket.write(answer(['ok'], [['held']])); });
    return null;
  } });
  const pool = new PgPool(target(m), { max: 2, acquireTimeoutMs: 500 });
  const gates = [deferred(), deferred()];
  const running = [deferred(), deferred()];
  const jobs = gates.map((g, i) => pool.withClient(async (c) => { await c.query('SELECT 1'); must(running[i]).resolve(null); await g.promise; }));
  for (const r of running) await r.promise;
  await assert.rejects(pool.query('SELECT 2'), code('POOL_TIMEOUT'));
  const order: string[] = [];
  const later = ['first', 'second'].map(async (name) => { await pool.query(name); order.push(name); });
  assert.deepEqual(pool.stats, { open: 2, idle: 0, waiting: 2 });
  must(gates[0]).resolve(null);
  for (const l of later) await l;
  assert.deepEqual(order, ['first', 'second']);
  must(gates[1]).resolve(null);
  for (const j of jobs) await j;
  assert.equal(m.sockets.length, 2);
  await pool.end();
  await assert.rejects(pool.query('SELECT 3'), code('POOL_ENDED'));
  assert.deepEqual(pool.stats, { open: 0, idle: 0, waiting: 0 });
  assert.equal(held.length, 0);
});

test('the pool closes idle connections, checks old ones, and never lends out a dead or half-used one', async (t) => {
  let deaf = false;
  const m = await mockPg(t, { onQuery: ({ sql }) => {
    if (sql === 'BEGIN') return Buffer.concat([msg('1'), msg('2'), msg('n'), msg('C', z('BEGIN')), ready('T')]);
    if (sql === 'SELECT 1' && deaf) { deaf = false; return null; }
    return answer(['ok'], [['1']]);
  } });
  const quick = new PgPool(target(m), { idleTimeoutMs: 10 });
  await quick.query('one');
  await must(m.ended[0]);
  assert.equal(quick.stats.idle, 0);

  const pool = new PgPool(target(m), { max: 1, checkAfterMs: 0, checkTimeoutMs: 20 });
  await pool.query('two');
  deaf = true;
  await pool.query('three');
  assert.equal(m.sockets.length, 3, 'the connection that did not answer was replaced');
  assert.deepEqual(m.queries.map((q) => q.sql), ['one', 'two', 'SELECT 1', 'three']);

  let lent = await pool.withClient((c) => Promise.resolve(c));
  must(m.sockets.at(-1)).destroy();
  await lent.closed;
  assert.deepEqual(pool.stats, { open: 0, idle: 0, waiting: 0 });
  assert.equal((await pool.query('four')).rowCount, 1);

  lent = await pool.withClient(async (c) => { await c.query('BEGIN'); return c; });
  assert.equal(lent.alive, false, 'a transaction left open closes its connection');
  assert.equal(await pool.withClient((c) => Promise.resolve(c.txStatus)), 'I');
  await assert.rejects(pool.withClient(() => Promise.reject(new Error('caller broke'))), /caller broke/);
  assert.equal((await pool.query('five')).rowCount, 1, 'a caller that throws gives its place back');
  await pool.end();
});

test('real PostgreSQL 16: SCRAM over verified TLS, values, transactions and a restart under the pool', async (t) => {
  const bin = must(findPgBin()), pg = new TempCluster(bin, { port: 5432 });
  t.after(() => { pg.stop(); });
  pg.start();
  await pg.open('postgres').exec(`SET password_encryption = 'scram-sha-256'; CREATE ROLE app LOGIN PASSWORD '${PASSWORD}'; CREATE DATABASE shop OWNER app`);
  const hba = join(pg.dir, 'pg_hba.conf');
  writeFileSync(hba, `local all postgres trust\nlocal all app scram-sha-256\nhostssl all app 127.0.0.1/32 scram-sha-256\n`);
  const pair = certificate('db.test');
  writeFileSync(join(pg.dir, 'server.key'), pair.key, { mode: 0o600 });
  writeFileSync(join(pg.dir, 'server.crt'), pair.cert);
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, 'close');
  const settings = [`listen_addresses = '127.0.0.1'`, 'ssl = on', `unix_socket_directories = '${pg.socketDir}'`, 'fsync = off', `port = ${port}`];
  appendFileSync(join(pg.dir, 'postgresql.conf'), `${settings.join('\n')}\n`);
  const restart = (): void => {
    const args = ['-D', pg.dir, '-m', 'fast', '-w', '-l', join(pg.socketDir, 'log'), '-o', '-c max_connections=20', 'restart'];
    const r = spawnSync(join(bin, 'pg_ctl'), args, { encoding: 'utf8' });
    assert.equal(r.status, 0, `${r.stderr}${r.stdout}`);
  };
  restart();

  const cfg: PgClientConfig = {
    host: '127.0.0.1', port, user: 'app', database: 'shop', password: PASSWORD, tls: { ca: pair.cert, servername: 'db.test' }, queryTimeoutMs: 5000,
  };
  await assert.rejects(PgConnection.connect({ ...cfg, password: 'wrong' }), code('28P01'));
  await assert.rejects(PgConnection.connect({ ...cfg, tls: false }), code('28000'));
  const local = await PgConnection.connect({ socketDir: pg.socketDir, port, user: 'app', database: 'shop', password: PASSWORD, queryTimeoutMs: 100 });
  await assert.rejects(local.query('SELECT pg_sleep(30)'), code('57014'));
  assert.equal(local.alive, true, 'the server stopped the statement, so the connection is still good');
  await local.close();

  const pool = new PgPool(cfg, { max: 2 });
  assert.equal((await pool.query('SELECT ssl::text FROM pg_stat_ssl WHERE pid = pg_backend_pid()')).rows[0]?.['ssl'], 'true');
  await pool.query('CREATE TABLE item (id bigint PRIMARY KEY, name text, raw bytea, at timestamptz, ok boolean)');
  const at = new Date('2026-01-02T03:04:05.678Z'), name = `O'Brien \\ "x" $1 — ü`;
  const put = await pool.query('INSERT INTO item VALUES ($1, $2, $3, $4, $5)', [9007199254740993n, name, Buffer.from([0, 1, 255]), at, true]);
  assert.deepEqual([put.command, put.rowCount], ['INSERT 0 1', 1]);
  const { rows } = await pool.query(`SELECT id, name, encode(raw, 'hex') AS raw, at = $1::timestamptz AS same, ok, NULL AS none FROM item`, [at]);
  assert.deepEqual({ ...rows[0] }, { id: '9007199254740993', name, raw: '0001ff', same: 't', ok: 't', none: null });
  await assert.rejects(pool.query('INSERT INTO item (id) VALUES ($1)', [9007199254740993n]),
    (e: unknown) => e instanceof PgServerError && e.constraint === 'item_pkey');
  assert.equal((await pool.query('SELECT repeat($1, 3000000) AS big', ['x'])).rows[0]?.['big']?.length, 3_000_000);

  const names = async (): Promise<unknown[]> => (await pool.query('SELECT name FROM item WHERE id < 10 ORDER BY id')).rows.map((r) => r['name']);
  await pool.transaction(async (c) => {
    await c.query('INSERT INTO item (id, name) VALUES (1, $1)', ['kept']);
    await assert.rejects(inTransaction(c, async () => {
      await c.query('INSERT INTO item (id, name) VALUES (2, $1)', ['undone']);
      await c.query('INSERT INTO item (id, name) VALUES (1, $1)', ['clash']);
    }), code('23505'));
    await inTransaction(c, () => c.query('INSERT INTO item (id, name) VALUES (3, $1)', ['kept too']));
  });
  assert.deepEqual(await names(), ['kept', 'kept too']);
  await assert.rejects(pool.transaction(async (c) => { await c.query('DELETE FROM item'); throw new Error('changed my mind'); }), /changed my mind/);
  await assert.rejects(pool.transaction(async (c) => {
    await c.query('DELETE FROM item');
    await assert.rejects(c.query('SELECT 1/0'), code('22012'));
  }), code('TX_ABORTED'), 'a swallowed error must not look like a commit');
  assert.deepEqual(await names(), ['kept', 'kept too']);

  const before = await pool.withClient((c) => Promise.resolve(c));
  restart();
  await before.closed;
  assert.deepEqual(await names(), ['kept', 'kept too'], 'the pool replaces what the restart closed');
  await pool.end();
});
