import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { test, type TestContext } from 'node:test';
import { makeTmp } from '../test-support/support.ts';
import { BUILTIN_ARRAYS, PG_OID, PgError, PgWire, emitTypesFromDescriptions, pascal, tsTypeOf, type ColumnDesc, type PgConnect, type QueryDesc } from '../packages/db/sql-typegen.ts';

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
