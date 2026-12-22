import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { test, type TestContext } from 'node:test';
import { KIT_ROOT, makeTmp, must, put } from '../test-support/support.ts';
import { stopWhenGone } from '../packages/db/index.ts';
import { BUILTIN_ARRAYS, PG_OID, PgError, PgWire, describeQueriesWithPg, emitTypesFromDescriptions, generateTypes, main as typegenMain, pascal, tsTypeOf, type ColumnDesc, type NamedQuery, type PgConnect, type QueryDesc } from '../packages/db/sql-typegen.ts';

const col = (name: string, oid: number, notNull = true): ColumnDesc => ({ name, oid, notNull });
const one = (columns: ColumnDesc[], params: number[] = [], extra: Partial<QueryDesc> = {}): QueryDesc => ({ name: 'q', params, columns, ...extra });
const rowOf = (text: string): string => /export interface QRow \{\n([\s\S]*?)\n\}/.exec(text)?.[1] ?? '';

// ---- the pure OID -> TypeScript emitter ----------------------------------------------------------------------------------------
test('every mapped PG OID: int/oid/float -> number, int8 -> string (bigint on request), text-likes, uuid, dates, numeric -> string, json/jsonb -> unknown, bool, bytea', () => {
  const cases: Array<[string, number, string]> = [
    ['int2', 21, 'number'], ['int4', 23, 'number'], ['oid', 26, 'number'], ['float4', 700, 'number'], ['float8', 701, 'number'],
    ['int8', 20, 'string'], ['numeric', 1700, 'string'],
    ['text', 25, 'string'], ['varchar', 1043, 'string'], ['bpchar', 1042, 'string'], ['name', 19, 'string'], ['char', 18, 'string'], ['uuid', 2950, 'string'],
    ['timestamptz', 1184, 'string'], ['timestamp', 1114, 'string'], ['date', 1082, 'string'], ['time', 1083, 'string'], ['timetz', 1266, 'string'], ['interval', 1186, 'string'],
    ['bool', 16, 'boolean'], ['json', 114, 'unknown'], ['jsonb', 3802, 'unknown'], ['bytea', 17, 'Uint8Array'], ['xml', 142, 'string'],
  ];
  for (const [what, oid, want] of cases) assert.equal(tsTypeOf(oid), want, `${what} (${oid})`);
  assert.equal(tsTypeOf(20, { int8: 'bigint' }), 'bigint');
  assert.equal(tsTypeOf(20, { int8: 'string' }), 'string');
  assert.equal(PG_OID.int4, 23);
});

test('arrays: 1007 -> number[], 1009 -> string[], 2951 -> string[], every builtin array maps to its element, int8[] follows the int8 option, strictArrays allows NULL elements', () => {
  assert.equal(tsTypeOf(1007), 'number[]');
  assert.equal(tsTypeOf(1009), 'string[]');
  assert.equal(tsTypeOf(2951), 'string[]');
  assert.equal(tsTypeOf(1000), 'boolean[]');
  assert.equal(tsTypeOf(3807), 'unknown[]');
  assert.equal(tsTypeOf(1016), 'string[]');
  assert.equal(tsTypeOf(1016, { int8: 'bigint' }), 'bigint[]');
  assert.equal(tsTypeOf(1009, { strictArrays: true }), '(string | null)[]');
  for (const [arr, elem] of Object.entries(BUILTIN_ARRAYS)) assert.equal(tsTypeOf(Number(arr)), `${tsTypeOf(elem)}[]`, `array ${arr}`);
  const unmapped = new Set<number>();
  assert.equal(tsTypeOf(999_999, {}, unmapped), 'unknown');
  assert.deepEqual([...unmapped], [999_999]);
});

test('non-builtin shapes: an enum is a string-literal union, a domain is its base type, a user array is an array of its element, cycles stop', () => {
  const types = { 50_001: { kind: 'enum', labels: ['happy', 'it\'s "sad"'] }, 50_002: { kind: 'domain', base: 25 }, 50_003: { kind: 'array', elem: 50_001 }, 50_004: { kind: 'array', elem: 50_002 }, 50_005: { kind: 'domain', base: 50_005 }, 50_006: { kind: 'enum', labels: [] } } as const;
  assert.equal(tsTypeOf(50_001, { types }), '"happy" | "it\'s \\"sad\\""');
  assert.equal(tsTypeOf(50_002, { types }), 'string');
  assert.equal(tsTypeOf(50_003, { types }), '("happy" | "it\'s \\"sad\\"")[]');
  assert.equal(tsTypeOf(50_004, { types }), 'string[]');
  assert.equal(tsTypeOf(50_005, { types }), 'unknown', 'a self-referencing domain cannot loop forever');
  assert.equal(tsTypeOf(50_006, { types }), 'never');
});

test('nullability: NOT NULL columns are bare, the rest `| null`, arrays and json included; nullable params only when listed', () => {
  const e = emitTypesFromDescriptions([one([col('id', 23), col('bio', 25, false), col('tags', 1009), col('ids', 1007, false), col('meta', 3802, false), col('n', 20, false)], [23, 25, 1009], { nullableParams: [2] })]);
  assert.match(e.text, /export type QParams = readonly \[p1: number, p2: string \| null, p3: string\[\]\];/);
  assert.equal(rowOf(e.text), ['  readonly bio: string | null;', '  readonly id: number;', '  readonly ids: number[] | null;', '  readonly meta: unknown | null;', '  readonly n: string | null;', '  readonly tags: string[];'].join('\n'));
  assert.throws(() => emitTypesFromDescriptions([one([], [23], { nullableParams: [2] })]), /nullableParams has 2, but the query has 1/);
  assert.throws(() => emitTypesFromDescriptions([one([], [], { nullableParams: [1] })]), /nullableParams has 1/);
});

test('shapes: no params, no result columns (an INSERT), quoted column names, the Queries map', () => {
  const e = emitTypesFromDescriptions([{ name: 'noop', params: [], columns: [] }, one([col('a b', 25), col('class', 25), col('x', 25)])]);
  assert.match(e.text, /export type NoopParams = readonly \[\];/);
  assert.match(e.text, /export type NoopRow = never; \/\/ no result rows/);
  assert.match(e.text, /readonly "a b": string;/);
  assert.match(e.text, /readonly class: string;/);
  assert.match(rowOf(e.text), /readonly x: string;/);
  assert.ok(!/readonly x: number/.test(e.text));
  assert.match(e.text, /export interface Queries \{\n {2}noop: \{ readonly params: NoopParams; readonly row: NoopRow \};\n {2}q: \{ readonly params: QParams; readonly row: QRow \};\n\}/);
});

test('P09: two columns with one name (select a.id, b.id) are refused, not collapsed to the last one\'s type', () => {
  const dup: QueryDesc = { name: 'join_ids', params: [], columns: [{ ...col('id', 23), notNull: true }, col('id', 25)] };
  assert.throws(() => emitTypesFromDescriptions([dup]), /^Error: sql-typegen: query join_ids: column id appears twice; alias one of them$/);
  assert.doesNotThrow(() => emitTypesFromDescriptions([{ ...dup, columns: [col('a_id', 23), col('b_id', 25)] }]));
});

test('P09: a float8 / float4 / numeric column named like money is a finding; integer cents and rates are not', () => {
  const q: QueryDesc = { name: 'order_totals', params: [], columns: [col('price', 701), col('tax_amount', 700), col('grandTotal', 1700), col('price_cents', 20), col('tax_rate', 701), col('weight', 701)] };
  const e = emitTypesFromDescriptions([q]);
  assert.deepEqual(e.findings, [
    'query order_totals: column price is float8 and names money; store integer minor units (bigint cents)',
    'query order_totals: column tax_amount is float4 and names money; store integer minor units (bigint cents)',
    'query order_totals: column grandTotal is numeric and names money; store integer minor units (bigint cents)',
  ]);
  assert.deepEqual(emitTypesFromDescriptions([{ ...q, columns: [col('price_cents', 20), col('tax_rate', 701)] }]).findings, []);
});

// Re-audit #3 (V12): float money hid in arrays (1021/1022/1231 and user arrays), domains, parameters and the money type
// (790/791), and behind abbreviations (amt, px, fee, payout ...). Each is a finding now; integer cents and rates stay clean.
test('V12: float money in arrays, domains, parameters, the money type and abbreviated names is a finding', () => {
  const types = { 90001: { kind: 'domain', base: 1700 }, 90002: { kind: 'array', elem: 90001 }, 90003: { kind: 'domain', base: 20 } } as const;
  const q: QueryDesc = {
    name: 'ledger', params: [701, 1700, 20, 701],
    sql: 'UPDATE ledger SET payout_amt = $1, fee = $2, cents = $3 WHERE ratio < $4 RETURNING *',
    columns: [col('prices', 1022), col('fees', 1021), col('subtotals', 1231), col('commission', 90001), col('balances', 90002), col('px', 701),
      col('tax', 790), col('refunds', 791), col('amt', 700), col('rent_cents', 90003), col('tax_rate', 1022), col('weights', 1022)],
  };
  const e = emitTypesFromDescriptions([q], { types });
  assert.deepEqual(e.findings.map((f) => f.replace(/ and (?:names|carries) money.*$/, '')), [
    'query ledger: column prices is float8[]', 'query ledger: column fees is float4[]', 'query ledger: column subtotals is numeric[]',
    'query ledger: column commission is domain over numeric', 'query ledger: column balances is domain over numeric[]', 'query ledger: column px is float8',
    'query ledger: column tax is money', 'query ledger: column refunds is money[]', 'query ledger: column amt is float4',
    'query ledger: parameter $1 (payout_amt) is float8', 'query ledger: parameter $2 (fee) is numeric',
  ]);
  const ins: QueryDesc = { name: 'add_pay', params: [20, 701], sql: 'INSERT INTO pay (id, payout) VALUES ($1, $2::float8)', columns: [] };
  assert.deepEqual(emitTypesFromDescriptions([ins]).findings, ['query add_pay: parameter $2 (payout) is float8 and carries money; bind integer minor units (bigint cents)']);
  assert.equal(tsTypeOf(791), 'string[]', 'the money array maps, so it is never silently unknown');
});

test('deterministic: input order and column order do not change a byte; names are validated; Pascal collisions are refused', () => {
  const a: QueryDesc = { name: 'get_user', params: [23], columns: [col('b', 25), col('a', 23)] };
  const b: QueryDesc = { name: 'list_all', params: [], columns: [col('z', 16)] };
  const x = emitTypesFromDescriptions([a, b]).text;
  assert.equal(x, emitTypesFromDescriptions([b, { ...a, columns: [col('a', 23), col('b', 25)] }]).text);
  assert.ok(x.indexOf('GetUserParams') < x.indexOf('ListAllParams'));
  assert.ok(!/\d{4}-\d{2}-\d{2}T/.test(x), 'no timestamp in the output');
  assert.equal(pascal('get_user_by_id'), 'GetUserById');
  assert.equal(pascal('getUser'), 'GetUser');
  for (const bad of ['1abc', 'has space', 'x-y', '', 'a.b']) assert.throws(() => emitTypesFromDescriptions([{ name: bad, params: [], columns: [] }]), /must match|duplicate or empty/, bad);
  assert.throws(() => emitTypesFromDescriptions([{ name: 'get_user', params: [], columns: [] }, { name: 'getUser', params: [], columns: [] }]), /both become GetUserParams/);
  assert.throws(() => emitTypesFromDescriptions([{ name: 'dup', params: [], columns: [] }, { name: 'dup', params: [], columns: [] }]), /duplicate/);
});

// ---- emitted text really is TypeScript: compile it with the kit's own tsc ----------------------------------------------------------
const findTsc = (): string => {
  for (const c of [process.env['SISO_TSC'], join(KIT_ROOT, 'node_modules/.bin/tsc')]) if (c !== undefined && existsSync(c)) return c;
  throw new Error('typescript is a bedrock devDependency: run npm ci in siso-bedrock (or set SISO_TSC)');
};
const tsc = (dir: string, files: string[]): { status: number; out: string } => {
  put(dir, { 'tsconfig.json': { compilerOptions: { strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, noUnusedLocals: false, target: 'es2023', lib: ['es2023'], module: 'nodenext', moduleResolution: 'nodenext', allowImportingTsExtensions: true, skipLibCheck: true, types: [], noEmit: true }, files } });
  // tsc turns on Node's module compile cache, which would leave $TMPDIR/node-compile-cache behind: off for this child
  const r = spawnSync(findTsc(), ['-p', 'tsconfig.json'], { cwd: dir, encoding: 'utf8', env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' } });
  return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
};

test('the emitted file compiles under strict tsc; a wrongly-typed use of it does not (planted faults)', (t) => {
  const dir = makeTmp(t, 'tg');
  const types = { 50_001: { kind: 'enum', labels: ['happy', 'sad'] } } as const;
  const e = emitTypesFromDescriptions([
    { name: 'everything', params: [23, 25, 20, 1007], nullableParams: [2], columns: [col('i', 23), col('b', 20), col('t', 25), col('ts', 1184), col('flag', 16), col('u', 2950), col('n', 1700), col('j', 3802), col('arr', 1009), col('maybe', 1007, false), col('mood', 50_001), col('raw', 17, false)] },
    { name: 'nothing', params: [], columns: [] },
  ], { types });
  put(dir, {
    'types.ts': e.text,
    'good.ts': `import type { EverythingParams, EverythingRow, NothingRow, Queries } from './types.ts';
const params: EverythingParams = [1, null, '9', [1, 2]];
const row: EverythingRow = { i: 1, b: '9', t: 'x', ts: '2026-12-09T00:00:00Z', flag: true, u: 'u', n: '1.5', j: { any: 'thing' }, arr: ['a'], maybe: null, mood: 'happy', raw: null };
const q: Queries['everything']['row']['mood'] = 'sad';
const none: NothingRow[] = [];
export const used = [params, row, q, none];
`,
    'bad-extra.ts': `import type { EverythingRow } from './types.ts';\nexport const r: EverythingRow = { i: '1' } as EverythingRow;\nexport const s: number = ({} as EverythingRow).t;\n`,
    'bad-null.ts': `import type { EverythingRow } from './types.ts';\nexport const r = (x: EverythingRow): number => x.maybe.length;\n`,
    'bad-enum.ts': `import type { EverythingRow } from './types.ts';\nexport const r = (x: EverythingRow): 'happy' => x.mood;\n`,
    'bad-param.ts': `import type { EverythingParams } from './types.ts';\nexport const p: EverythingParams = [1, null, 9, [1]];\n`,
  });
  assert.equal(tsc(dir, ['types.ts', 'good.ts']).status, 0, tsc(dir, ['types.ts', 'good.ts']).out);
  for (const [bad, code] of [['bad-extra.ts', 'TS2322'], ['bad-null.ts', 'TS18047'], ['bad-enum.ts', 'TS2322'], ['bad-param.ts', 'TS2322']] as const) {
    const r = tsc(dir, ['types.ts', bad]);
    assert.notEqual(r.status, 0, `${bad} must fail the typecheck`);
    assert.match(r.out, new RegExp(code), `${bad}: ${r.out}`);
  }
});

// ---- a hostile fake server: the SCRAM exchange is verified in BOTH directions ------------------------------------------------------
const wire = (type: string, ...parts: Buffer[]): Buffer => { const body = Buffer.concat(parts); const h = Buffer.alloc(5); h.write(type, 0, 'latin1'); h.writeInt32BE(body.length + 4, 1); return Buffer.concat([h, body]); };
const int32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };

/** Speaks just enough of the protocol to reach the last SCRAM step, then lies (`bad: 'signature'`) or answers with a foreign nonce (`'nonce'`). */
async function fakeScramServer(t: TestContext, bad: 'signature' | 'nonce'): Promise<PgConnect> {
  const dir = makeTmp(t, 'fake');
  const port = 5432;
  const server = createServer((sock) => {
    let buf = Buffer.alloc(0);
    let stage = 0;
    sock.on('error', () => undefined);
    sock.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (stage === 0 && buf.length >= 4 && buf.length >= buf.readInt32BE(0)) {
        buf = buf.subarray(buf.readInt32BE(0));
        stage = 1;
        sock.write(wire('R', int32(10), Buffer.from('SCRAM-SHA-256\0\0')));
      }
      if (stage === 1 && buf.length >= 5 && buf.length >= buf.readInt32BE(1) + 1) {
        const first = buf.subarray(5, buf.readInt32BE(1) + 1).toString('utf8');
        buf = buf.subarray(buf.readInt32BE(1) + 1);
        const nonce = /r=([^,]+)/.exec(first.slice(first.indexOf('n,,')))?.[1] ?? '';
        stage = 2;
        sock.write(wire('R', int32(11), Buffer.from(`r=${bad === 'nonce' ? 'someone-elses-nonce' : `${nonce}srv`},s=${Buffer.from('salty').toString('base64')},i=4096`)));
      } else if (stage === 2 && buf.length >= 5 && buf.length >= buf.readInt32BE(1) + 1) {
        stage = 3;
        sock.write(wire('R', int32(12), Buffer.from(`v=${Buffer.from('not the real server signature').toString('base64')}`)));
        setTimeout(() => { sock.end(); }, 50); // a client that accepted the lie would now wait for ReadyForQuery: end the call instead of hanging
      }
    });
  });
  const sockPath = join(dir, `.s.PGSQL.${port}`);
  await new Promise<void>((r) => { server.listen(sockPath, r); });
  t.after(() => { server.close(); });
  return { socketDir: dir, port, user: 'app', database: 'postgres', password: 'pw', timeoutMs: 3000 };
}

test('SCRAM: a server that cannot prove it knows the password (bad signature) or answers with a foreign nonce is refused', async (t) => {
  await assert.rejects(PgWire.connect(await fakeScramServer(t, 'signature')), (e: unknown) => e instanceof PgError && e.sqlstate === '28000' && /failed the SCRAM signature check/.test(e.message));
  await assert.rejects(PgWire.connect(await fakeScramServer(t, 'nonce')), (e: unknown) => e instanceof PgError && /malformed SCRAM server-first message/.test(e.message));
});

// ---- real PostgreSQL 16 -----------------------------------------------------------------------------------------------------------
function findPg16(): string | null {
  const roots: string[] = [];
  if (process.env['PG_BIN'] !== undefined) roots.push(process.env['PG_BIN']);
  const mise = join(homedir(), '.local/share/mise/installs/postgres');
  if (existsSync(mise)) for (const v of readdirSync(mise).filter((d) => /^16(\.|$)/.test(d)).toSorted().toReversed()) roots.push(join(mise, v, 'bin'));
  roots.push('/usr/lib/postgresql/16/bin', ...(process.env['PATH'] ?? '').split(':').filter(Boolean));
  for (const r of roots) {
    if (!existsSync(join(r, 'initdb')) || !existsSync(join(r, 'pg_ctl')) || !existsSync(join(r, 'postgres'))) continue;
    const v = spawnSync(join(r, 'postgres'), ['--version'], { encoding: 'utf8' });
    if (v.status === 0 && /\) 16\./.test(v.stdout)) return r;
  }
  return null;
}

interface Cluster { readonly socketDir: string; readonly port: number; readonly admin: PgConnect }
/** A throwaway cluster: trust for postgres, scram-sha-256 for everyone else, unix socket only; stopped and deleted in t.after. */
function startCluster(t: TestContext, bin: string): Cluster {
  const root = mkdtempSync(join(tmpdir(), 'siso-bedrock-pg-'));
  const data = join(root, 'data');
  const port = 30_000 + Math.floor(Math.random() * 20_000);
  const run = (cmd: string, args: string[]): void => { const r = spawnSync(join(bin, cmd), args, { encoding: 'utf8' }); if (r.status !== 0) throw new Error(`${cmd} failed: ${r.stderr}${r.stdout}`); };
  stopWhenGone(bin, data, root);
  run('initdb', ['-D', data, '-A', 'trust', '-U', 'postgres', '--no-sync']);
  writeFileSync(join(data, 'pg_hba.conf'), 'local all postgres trust\nlocal all all scram-sha-256\n');
  chmodSync(join(data, 'pg_hba.conf'), 0o600);
  // one hook, in this order: stop the postmaster first, only then delete its directory (the reverse leaks a running postgres)
  t.after(() => { spawnSync(join(bin, 'pg_ctl'), ['-D', data, '-m', 'immediate', '-w', 'stop'], { encoding: 'utf8' }); rmSync(root, { recursive: true, force: true }); });
  run('pg_ctl', ['-D', data, '-o', `-p ${port} -c listen_addresses='' -c unix_socket_directories=${root} -c fsync=off -c max_connections=20`, '-w', '-l', join(root, 'log'), 'start']);
  return { socketDir: root, port, admin: { socketDir: root, port, user: 'postgres', database: 'postgres' } };
}
const ddl = async (c: PgConnect, ...sql: string[]): Promise<void> => { const w = await PgWire.connect(c); try { for (const s of sql) await w.simple(s); } finally { w.close(); } };
const scalar = async (c: PgConnect, sql: string): Promise<string> => { const w = await PgWire.connect(c); try { return must((await w.simple(sql))[0]?.[0]); } finally { w.close(); } };

const SCHEMA = [
  `CREATE TYPE mood AS ENUM ('happy', 'sad')`,
  `CREATE DOMAIN email AS text CHECK (position('@' in value) > 1)`,
  `CREATE TABLE creators (id bigserial PRIMARY KEY, handle text NOT NULL, bio text, age int4 NOT NULL, score float8, balance numeric(12,2) NOT NULL, ext uuid NOT NULL, born date, seen timestamptz,
     tags text[] NOT NULL DEFAULT '{}', ids int4[], meta jsonb NOT NULL DEFAULT '{}', active bool NOT NULL, mood mood NOT NULL, contact email, raw bytea, small int2 NOT NULL DEFAULT 1, made timestamp NOT NULL DEFAULT now())`,
  `CREATE TABLE shows (id serial PRIMARY KEY, creator_id bigint NOT NULL REFERENCES creators(id), title text NOT NULL)`,
];
const QUERIES: NamedQuery[] = [
  { name: 'getCreator', sql: 'SELECT id, handle, bio, age, score, balance, ext, born, seen, tags, ids, meta, active, mood, contact, raw, small, made FROM creators WHERE id = $1' },
  { name: 'getCreatorStar', sql: 'SELECT * FROM creators WHERE id = $1' },
  { name: 'insertCreator', sql: 'INSERT INTO creators (handle, age, balance, ext, active, mood) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id', nullableParams: [] },
  { name: 'insertShow', sql: 'INSERT INTO shows (creator_id, title) VALUES ($1, $2)' },
  { name: 'listShows', sql: 'SELECT c.handle, s.title FROM creators c LEFT JOIN shows s ON s.creator_id = c.id WHERE c.age > $1' },
  { name: 'countCreators', sql: 'SELECT count(*) AS n FROM creators', notNullColumns: ['n'] },
  { name: 'countLoose', sql: 'SELECT count(*) AS n FROM creators' },
  { name: 'tagsAny', sql: 'SELECT id FROM creators WHERE $1::text[] && tags OR $2::int4[] IS NULL' },
];

const PG = findPg16();
{ // a required host tool, never a skip: without PG16 these tests fail on `must`, they are never left unregistered
  test('live PostgreSQL 16: Parse/Describe a real schema (enum, domain, arrays, NOT NULL, outer join, INSERT ... RETURNING), emit, and the emitted file compiles', async (t) => {
    const c = startCluster(t, must(PG, 'PG16 binaries (initdb, pg_ctl, postgres 16.x; set PG_BIN): a required host tool, never a skip'));
    await ddl(c.admin, ...SCHEMA);
    const d = await describeQueriesWithPg(c.admin, [...QUERIES, { name: 'broken', sql: 'SELECT nope FROM creators' }, { name: 'badSyntax', sql: 'SELEKT 1' }]);
    assert.deepEqual(d.failures.map((f) => [f.name, f.sqlstate]).toSorted((x, y) => (x.join(',') < y.join(',') ? -1 : x.join(',') > y.join(',') ? 1 : 0)), [['badSyntax', '42601'], ['broken', '42703']]);
    assert.match(must(d.failures.find((f) => f.name === 'broken')).message, /column "nope" does not exist/);
    assert.deepEqual(d.descriptions.map((x) => x.name).toSorted(), ['countCreators', 'countLoose', 'getCreator', 'getCreatorStar', 'insertCreator', 'insertShow', 'listShows', 'tagsAny']);
    assert.equal(must(d.descriptions.find((x) => x.name === 'insertShow')).columns.length, 0, 'an INSERT without RETURNING has no result columns');

    const emitted = emitTypesFromDescriptions(d.descriptions, { types: d.types });
    assert.deepEqual(emitted.unmapped, [], 'every OID in this schema mapped');
    const text = emitted.text;
    const row = (name: string): string => must(new RegExp(`export interface ${name}Row \\{\\n([\\s\\S]*?)\\n\\}`).exec(text))[1] ?? '';
    const get = row('GetCreator');
    for (const want of ['readonly id: string;', 'readonly handle: string;', 'readonly bio: string | null;', 'readonly age: number;', 'readonly score: number | null;', 'readonly balance: string;', 'readonly ext: string;', 'readonly born: string | null;', 'readonly seen: string | null;',
      'readonly tags: string[];', 'readonly ids: number[] | null;', 'readonly meta: unknown;', 'readonly active: boolean;', 'readonly mood: "happy" | "sad";', 'readonly contact: string | null;', 'readonly raw: Uint8Array | null;', 'readonly small: number;', 'readonly made: string;']) {
      assert.ok(get.includes(want), `GetCreatorRow lacks "${want}":\n${get}`);
    }
    assert.match(text, /export type GetCreatorParams = readonly \[p1: string\];/);
    assert.match(text, /export type InsertCreatorParams = readonly \[p1: string, p2: number, p3: string, p4: string, p5: boolean, p6: "happy" \| "sad"\];/);
    assert.match(text, /export interface InsertCreatorRow \{\n {2}readonly id: string;\n\}/);
    assert.match(text, /export type InsertShowRow = never; \/\/ no result rows/);
    assert.match(text, /export type InsertShowParams = readonly \[p1: string, p2: string\];/);
    assert.match(text, /export type TagsAnyParams = readonly \[p1: string\[\], p2: number\[\]\];/);
    assert.match(row('ListShows'), /readonly title: string \| null;/, 'the outer side of a LEFT JOIN is nullable');
    assert.match(row('ListShows'), /readonly handle: string \| null;/, 'conservative: every column of an outer-join query may be null');
    assert.match(row('CountCreators'), /readonly n: string;/, 'notNullColumns pins count(*) non-null (int8 -> string)');
    assert.match(row('CountLoose'), /readonly n: string \| null;/, 'an expression is nullable unless pinned');
    assert.equal(get, row('GetCreatorStar').split('\n').filter((l) => /\b(?:id|handle|bio|age|score|balance|ext|born|seen|tags|ids|meta|active|mood|contact|raw|small|made):/.test(l)).join('\n'));
    assert.equal(emitTypesFromDescriptions(d.descriptions.toReversed(), { types: d.types }).text, text, 'byte-stable across runs and input order');
    assert.ok(emitTypesFromDescriptions(d.descriptions, { types: d.types, int8: 'bigint' }).text.includes('readonly id: bigint;'));

    // PREPARE never runs the statement: the INSERT was described, and nothing was written.
    assert.equal(await scalar(c.admin, 'SELECT count(*) FROM creators'), '0');
    assert.equal(await scalar(c.admin, 'SELECT count(*) FROM shows'), '0');

    // compile it: a consumer that reads the columns the schema has
    const dir = makeTmp(t, 'tg');
    put(dir, { 'types.ts': text, 'use.ts': `import type { GetCreatorRow, GetCreatorStarRow, InsertCreatorParams } from './types.ts';\nexport const name = (r: GetCreatorRow): string => r.handle;\nexport const bio = (r: GetCreatorRow): string => r.bio ?? '';\nexport const star = (r: GetCreatorStarRow): string => r.handle;\nexport const ins: InsertCreatorParams = ['a', 1, '1.50', '00000000-0000-0000-0000-000000000000', true, 'happy'];\n` });
    const ok = tsc(dir, ['types.ts', 'use.ts']);
    assert.equal(ok.status, 0, ok.out);

    // PLANTED FAULT 1: relax NOT NULL on handle -> regenerate -> the consumer that assumed `string` no longer compiles
    await ddl(c.admin, 'ALTER TABLE creators ALTER COLUMN handle DROP NOT NULL');
    const relaxed = await generateTypes(c.admin, QUERIES.filter((q) => q.name === 'getCreator'));
    put(dir, { 'types.ts': relaxed.text });
    const nul = tsc(dir, ['types.ts', 'use.ts']);
    assert.notEqual(nul.status, 0, 'a nullability change must break the consumer');
    assert.match(nul.out, /use\.ts\(\d+,\d+\): error TS2322: Type 'string \| null' is not assignable to type 'string'/);
    await ddl(c.admin, 'ALTER TABLE creators ALTER COLUMN handle SET NOT NULL');

    // PLANTED FAULT 2: rename the column. SELECT * regenerates with the new name, so `r.handle` stops compiling...
    await ddl(c.admin, 'ALTER TABLE creators RENAME COLUMN handle TO display_name');
    const renamed = await generateTypes(c.admin, QUERIES.filter((q) => q.name === 'getCreatorStar'));
    assert.ok(renamed.text.includes('readonly display_name: string;') && !renamed.text.includes('readonly handle:'));
    put(dir, { 'types.ts': renamed.text.replace(/GetCreatorStar/g, 'GetCreatorStar'), 'use-star.ts': `import type { GetCreatorStarRow } from './types.ts';\nexport const star = (r: GetCreatorStarRow): string => r.handle;\n` });
    const broke = tsc(dir, ['types.ts', 'use-star.ts']);
    assert.notEqual(broke.status, 0, 'a renamed column must break typecheck');
    assert.match(broke.out, /use-star\.ts\(2,\d+\): error TS2339: Property 'handle' does not exist on type 'GetCreatorStarRow'/);
    // ...and the explicit-column query no longer prepares at all: generation fails loudly instead of emitting stale types.
    await assert.rejects(generateTypes(c.admin, QUERIES.filter((q) => q.name === 'getCreator')), /1 query\(ies\) do not prepare:\n {2}getCreator \[42703\] column "handle" does not exist/);
    // the control: after fixing the consumer, it compiles again
    put(dir, { 'use-star.ts': `import type { GetCreatorStarRow } from './types.ts';\nexport const star = (r: GetCreatorStarRow): string => r.display_name;\n` });
    assert.equal(tsc(dir, ['types.ts', 'use-star.ts']).status, 0);
  });

  test('live PostgreSQL 16: SCRAM-SHA-256 login works, a wrong or missing password is refused; the CLI writes the same file', async (t) => {
    const c = startCluster(t, must(PG, 'PG16 binaries (initdb, pg_ctl, postgres 16.x; set PG_BIN): a required host tool, never a skip'));
    await ddl(c.admin, `CREATE ROLE app LOGIN PASSWORD 'planted-pw-1'`, 'CREATE TABLE t (id int4 PRIMARY KEY, label text)', 'GRANT SELECT ON t TO app');
    const app: PgConnect = { socketDir: c.socketDir, port: c.port, user: 'app', database: 'postgres', password: 'planted-pw-1' };
    const ok = await generateTypes(app, [{ name: 'one', sql: 'SELECT 1 AS one' }, { name: 'rows', sql: 'SELECT id, label FROM t' }]);
    assert.match(ok.text, /export interface OneRow \{\n {2}readonly one: number \| null;\n\}/);
    assert.match(ok.text, /export interface RowsRow \{\n {2}readonly id: number;\n {2}readonly label: string \| null;\n\}/);
    await assert.rejects(PgWire.connect({ ...app, password: 'wrong' }), (e: unknown) => e instanceof PgError && e.sqlstate === '28P01');
    const { password: _drop, ...noPw } = app;
    await assert.rejects(PgWire.connect(noPw), /wants a password/);
    await assert.rejects(PgWire.connect({ socketDir: c.socketDir, port: c.port + 1, user: 'app', database: 'postgres', password: 'x', timeoutMs: 2000 }), /ENOENT|ECONNREFUSED/);
    // CLI
    const dir = makeTmp(t, 'tg');
    put(dir, { 'q.json': [{ name: 'rows', sql: 'SELECT id, label FROM t' }] });
    const r = spawnSync(process.execPath, [join(KIT_ROOT, 'packages/db/sql-typegen.ts'), '--queries', join(dir, 'q.json'), '--out', join(dir, 'out.ts'), '--socket-dir', c.socketDir, '--port', String(c.port), '--user', 'app'], { encoding: 'utf8', env: { ...process.env, PGPASSWORD: 'planted-pw-1' } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /1 queries -> /);
    assert.equal(readFileSync(join(dir, 'out.ts'), 'utf8'), emitTypesFromDescriptions((await describeQueriesWithPg(app, [{ name: 'rows', sql: 'SELECT id, label FROM t' }])).descriptions).text);
    const bad = spawnSync(process.execPath, [join(KIT_ROOT, 'packages/db/sql-typegen.ts'), '--queries', join(dir, 'q.json'), '--out', join(dir, 'out2.ts'), '--socket-dir', c.socketDir, '--port', String(c.port), '--user', 'app'], { encoding: 'utf8', env: { ...process.env, PGPASSWORD: 'wrong' } });
    assert.equal(bad.status, 1);
    assert.ok(!existsSync(join(dir, 'out2.ts')));
    assert.equal(await typegenMain([]), 2);
  });
}

test('PostgreSQL 16 is a required host tool (PG_BIN, mise or PATH): the live tests above always run, never a skip', () => {
  assert.match(spawnSync(join(must(PG, 'PG16 binaries: a required host tool'), 'postgres'), ['--version'], { encoding: 'utf8' }).stdout, /\) 16\./);
});
