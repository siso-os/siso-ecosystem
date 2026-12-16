#!/usr/bin/env node
// sql-typegen: strict TypeScript param/row types for every named SQL query, straight from PostgreSQL's own PREPARE.
// No call site is rewritten (kysely-codegen would mean rewriting ~900; sqlc-gen-typescript is dead): the queries stay plain
// SQL strings and get a generated `<Name>Params` tuple and `<Name>Row` interface, so a column rename or a changed type
// fails `tsc` where the row is used, not in production.
//   describeQueriesWithPg  Parse + Describe over the PostgreSQL wire protocol (extended query = PREPARE at protocol level):
//                          the server parses, resolves and types the statement WITHOUT executing it, and answers with the
//                          parameter OIDs and, per result column, its name, type OID and (table OID, attnum). A catalog read
//                          then supplies NOT NULL for plain table columns, and enum / domain / array shapes for non-builtin OIDs.
//                          Zero dependencies: node:net + node:crypto (trust, cleartext and SCRAM-SHA-256 auth; md5 is refused).
//   emitTypesFromDescriptions  the pure half: descriptions in, deterministic sorted `.ts` text out (no clock, no randomness).
// Nullability, stated: a result column is non-null only when it is a plain table column declared NOT NULL and the query has no
// outer join; expressions (count(*), coalesce(..)) are `| null` unless the query lists them in `notNullColumns`. A parameter
// is typed non-null unless the query lists its number in `nullableParams`. Arrays are `T[]` (PG allows NULL elements; pass
// `strictArrays` for `(T | null)[]`). int8 is `string` (what node-postgres returns) or `bigint` via `int8: 'bigint'`.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

// ---- the pure half: OID -> TypeScript ------------------------------------------------------------------------------------
export const PG_OID = { bool: 16, bytea: 17, char: 18, name: 19, int8: 20, int2: 21, int4: 23, text: 25, oid: 26, json: 114, xml: 142, float4: 700, float8: 701, bpchar: 1042, varchar: 1043, date: 1082, time: 1083, timestamp: 1114, timestamptz: 1184, interval: 1186, timetz: 1266, numeric: 1700, uuid: 2950, jsonb: 3802 } as const;

/** Builtin scalar OIDs; int8 is filled in per run. */
const SCALARS: Readonly<Record<number, string>> = {
  16: 'boolean', 17: 'Uint8Array', 18: 'string', 19: 'string', 21: 'number', 23: 'number', 25: 'string', 26: 'number', 114: 'unknown', 142: 'string', 700: 'number', 701: 'number',
  1042: 'string', 1043: 'string', 1082: 'string', 1083: 'string', 1114: 'string', 1184: 'string', 1186: 'string', 1266: 'string', 1700: 'string', 2950: 'string', 3802: 'unknown', 790: 'string',
};
/** Builtin array OID -> element OID. */
export const BUILTIN_ARRAYS: Readonly<Record<number, number>> = {
  199: 114, 143: 142, 1000: 16, 1001: 17, 1002: 18, 1003: 19, 1005: 21, 1007: 23, 1009: 25, 1014: 1042, 1015: 1043, 1016: 20, 1021: 700, 1022: 701, 1028: 26, 1115: 1114, 1182: 1082, 1183: 1083,
  1185: 1184, 1187: 1186, 1231: 1700, 1270: 1266, 2951: 2950, 3807: 3802, 791: 790,
};

export type TypeInfo = { readonly kind: 'enum'; readonly labels: readonly string[] } | { readonly kind: 'domain'; readonly base: number } | { readonly kind: 'array'; readonly elem: number };
export interface ColumnDesc { readonly name: string; readonly oid: number; /** NOT NULL proven from the catalog; false when unknown. */ readonly notNull: boolean }
export interface QueryDesc {
  readonly name: string; readonly params: readonly number[]; readonly columns: readonly ColumnDesc[]; readonly nullableParams?: readonly number[]
  /** The SQL text: a float parameter bound to a money-named column ($2 in `amount = $2`, `VALUES` by position) is a finding. */
  readonly sql?: string
}
export interface EmitOptions { readonly int8?: 'string' | 'bigint'; readonly strictArrays?: boolean; readonly types?: Readonly<Record<number, TypeInfo>> }
export interface Emitted {
  readonly text: string
  /** OIDs with no mapping: typed `unknown`, listed so a caller can fail on them. */
  readonly unmapped: readonly number[]
  /** Money-named columns typed float4 / float8 / numeric: money is integer minor units (the float-money gate's rule, at the schema). */
  readonly findings: readonly string[]
}

// The float-money gate's vocabulary (packages/gates/v2/expanded-rules.ts), applied to result column names.
const MONEY_WORDS = new Set(['amount', 'price', 'cost', 'fee', 'tip', 'earning', 'refund', 'balance', 'payout', 'cents', 'subtotal', 'total', 'tax', 'revenue', 'wage',
  'salary', 'commission', 'charge', 'payment', 'invoice', 'dollars', 'usd', 'eur', 'gbp', 'money', 'gross', 'payroll', 'spend', 'budget', 'discount', 'deposit',
  'withdrawal', 'credit', 'debit',
  // re-audit #3 (V12): abbreviations and the rest of the ledger vocabulary
  'amt', 'px', 'prc', 'gratuity', 'bonus', 'rent', 'penalty', 'premium', 'surcharge', 'markup', 'proceeds', 'owed', 'paid', 'bill', 'billing',
  'fare', 'toll', 'cash', 'funds', 'pay', 'payable', 'receivable', 'pnl', 'profit', 'income', 'expense', 'rebate', 'settlement', 'net', 'vat', 'gst']);
const RATE_WORDS = new Set(['percent', 'pct', 'rate', 'ratio', 'per', 'share', 'bps']);
const FLOATISH: ReadonlyMap<number, string> = new Map([[700, 'float4'], [701, 'float8'], [1700, 'numeric'], [790, 'money']]);
/** The float type under an OID, through arrays (builtin and user) and domains: `float8[]`, `domain over numeric`; null for exact types. */
export function floatishOf(oid: number, types: Readonly<Record<number, TypeInfo>> = {}, depth = 0): string | null {
  const direct = FLOATISH.get(oid);
  if (direct !== undefined || depth > 8) return direct ?? null;
  const elem = BUILTIN_ARRAYS[oid];
  if (elem !== undefined) { const e = floatishOf(elem, types, depth + 1); return e === null ? null : `${e}[]`; }
  const info = types[oid];
  if (info?.kind === 'domain') { const b = floatishOf(info.base, types, depth + 1); return b === null ? null : `domain over ${b}`; }
  if (info?.kind === 'array') { const e = floatishOf(info.elem, types, depth + 1); return e === null ? null : `${e}[]`; }
  return null;
}
/** Names a parameter is bound to in the SQL: `col = $n` / `$n = col` / `$n AS col` / `INSERT (cols) VALUES (...)` by position. */
export function paramNames(sql: string, n: number): string[] {
  const p = String.raw`\$${n}(?![0-9])(?:::[A-Za-z0-9_\[\]]+)?`;
  const out = new Set<string>();
  for (const m of sql.matchAll(new RegExp(String.raw`([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|<>|!=|<=|>=|<|>|\+|-)\s*${p}`, 'g'))) out.add(m[1] ?? '');
  for (const m of sql.matchAll(new RegExp(String.raw`${p}\s*(?:=|<>|!=|<=|>=|<|>)\s*([A-Za-z_][A-Za-z0-9_.]*)`, 'g'))) out.add((m[1] ?? '').split('.').at(-1) ?? '');
  for (const m of sql.matchAll(new RegExp(String.raw`${p}\s+AS\s+"?([A-Za-z_][A-Za-z0-9_]*)`, 'gi'))) out.add(m[1] ?? '');
  const ins = /INSERT\s+INTO\s+[^(]+\(([^)]*)\)\s*VALUES\s*\(([^)]*)\)/i.exec(sql);
  if (ins !== null) {
    const cols = (ins[1] ?? '').split(',').map((c) => c.trim().replace(/"/g, ''));
    const vals = (ins[2] ?? '').split(',').map((v) => v.trim());
    for (const [i, v] of vals.entries()) if (new RegExp(`^${p}$`).test(v) && cols[i] !== undefined) out.add(cols[i] ?? '');
  }
  return [...out].filter((x) => x !== '');
}
const words = (name: string): string[] => name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[\s_$]+/).map((w) => w.toLowerCase()).filter(Boolean);
const has = (set: ReadonlySet<string>, w: string): boolean => set.has(w) || (w.endsWith('s') && set.has(w.slice(0, -1)));
/** True when a column name is an amount of money (a money word, plural or not, and no rate word). */
export const isMoneyColumn = (name: string): boolean => { const w = words(name); return w.some((x) => has(MONEY_WORDS, x)) && !w.some((x) => has(RATE_WORDS, x)); };

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const pascal = (name: string): string => name.split(/_+/).filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('');
const key = (c: string): string => (IDENT.test(c) ? c : JSON.stringify(c));

/** One OID to a TypeScript type; unknown OIDs are `unknown` and recorded in `unmapped`. */
export function tsTypeOf(oid: number, o: EmitOptions = {}, unmapped: Set<number> = new Set(), depth = 0): string {
  const scalar = oid === 20 ? (o.int8 === 'bigint' ? 'bigint' : 'string') : SCALARS[oid];
  if (scalar !== undefined) return scalar;
  const wrap = (elem: string): string => (o.strictArrays === true ? `(${elem} | null)[]` : `${elem.includes(' ') && !elem.startsWith('(') ? `(${elem})` : elem}[]`);
  const builtinElem = BUILTIN_ARRAYS[oid];
  if (builtinElem !== undefined) return wrap(tsTypeOf(builtinElem, o, unmapped, depth + 1));
  const info = o.types?.[oid];
  if (info !== undefined && depth < 8) {
    if (info.kind === 'enum') return info.labels.length === 0 ? 'never' : info.labels.map((l) => JSON.stringify(l)).join(' | ');
    if (info.kind === 'domain') return tsTypeOf(info.base, o, unmapped, depth + 1);
    return wrap(tsTypeOf(info.elem, o, unmapped, depth + 1));
  }
  unmapped.add(oid);
  return 'unknown';
}

/** Descriptions in, one deterministic `.ts` file out: queries sorted by name, columns sorted by name, no timestamp. */
export function emitTypesFromDescriptions(descs: readonly QueryDesc[], o: EmitOptions = {}): Emitted {
  const unmapped = new Set<number>();
  const findings: string[] = [];
  const seenNames = new Set<string>();
  const seenTypes = new Map<string, string>();
  const blocks: string[] = [];
  const map: string[] = [];
  for (const d of descs.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!NAME.test(d.name)) throw new Error(`sql-typegen: query name "${d.name}" must match ${NAME}`);
    const type = pascal(d.name);
    if (type === '' || seenNames.has(d.name)) throw new Error(`sql-typegen: duplicate or empty query name "${d.name}"`);
    const clash = seenTypes.get(type);
    if (clash !== undefined) throw new Error(`sql-typegen: query names "${clash}" and "${d.name}" both become ${type}Params / ${type}Row`);
    seenNames.add(d.name);
    seenTypes.set(type, d.name);
    for (const n of d.nullableParams ?? []) if (!Number.isInteger(n) || n < 1 || n > d.params.length) throw new Error(`sql-typegen: ${d.name}: nullableParams has ${n}, but the query has ${d.params.length} parameter(s)`);
    const params = d.params.map((oid, i) => `p${i + 1}: ${tsTypeOf(oid, o, unmapped)}${(d.nullableParams ?? []).includes(i + 1) ? ' | null' : ''}`);
    const byName = new Map<string, ColumnDesc>();
    for (const c of d.columns) {
      // The driver keeps the last of two same-named columns, so a row type built from either one would be a lie: refuse the query.
      if (byName.has(c.name)) throw new Error(`sql-typegen: query ${d.name}: column ${c.name} appears twice; alias one of them`);
      byName.set(c.name, c);
      const float = floatishOf(c.oid, o.types);
      if (float !== null && (isMoneyColumn(c.name) || float.startsWith('money'))) findings.push(`query ${d.name}: column ${c.name} is ${float} and names money; store integer minor units (bigint cents)`);
    }
    for (const [i, oid] of d.params.entries()) {
      const float = floatishOf(oid, o.types);
      if (float === null) continue;
      const named = paramNames(d.sql ?? '', i + 1).find(isMoneyColumn);
      if (named !== undefined || float.startsWith('money')) findings.push(`query ${d.name}: parameter $${i + 1}${named === undefined ? '' : ` (${named})`} is ${float} and carries money; bind integer minor units (bigint cents)`);
    }
    const fields = [...byName.values()].toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((c) => `  readonly ${key(c.name)}: ${tsTypeOf(c.oid, o, unmapped)}${c.notNull ? '' : ' | null'};`);
    blocks.push([
      `/** ${d.name}: ${d.params.length} parameter(s), ${byName.size} column(s). */`,
      `export type ${type}Params = ${params.length === 0 ? 'readonly []' : `readonly [${params.join(', ')}]`};`,
      d.columns.length === 0 ? `export type ${type}Row = never; // no result rows` : `export interface ${type}Row {\n${fields.join('\n')}\n}`,
    ].join('\n'));
    map.push(`  ${key(d.name)}: { readonly params: ${type}Params; readonly row: ${type}Row };`);
  }
  const text = [
    '// Generated by sql-typegen.ts from PostgreSQL PREPARE / Describe. Do not edit: rerun the generator.',
    `// ${descs.length} quer${descs.length === 1 ? 'y' : 'ies'}; int8 as ${o.int8 === 'bigint' ? 'bigint' : 'string'}.`,
    '',
    ...blocks.flatMap((b) => [b, '']),
    `export interface Queries {\n${map.join('\n')}\n}`,
    '',
  ].join('\n');
  return { text, unmapped: [...unmapped].toSorted((a, b) => a - b), findings };
}

// ---- the live half: PostgreSQL wire protocol, Parse + Describe -------------------------------------------------------------
export interface PgConnect {
  readonly user: string; readonly database: string; readonly password?: string;
  /** TCP host, or omit with `socketDir` for a unix socket. */
  readonly host?: string; readonly socketDir?: string;
  /** TCP port; also names the unix socket file (.s.PGSQL.<port>). Default 5432. */
  readonly port?: number; readonly timeoutMs?: number;
}
export interface NamedQuery { readonly name: string; readonly sql: string; readonly nullableParams?: readonly number[]; readonly notNullColumns?: readonly string[] }
export interface QueryFailure { readonly name: string; readonly sqlstate: string; readonly message: string }
export interface Described { readonly descriptions: QueryDesc[]; readonly failures: QueryFailure[]; readonly types: Record<number, TypeInfo> }

interface ScramState { readonly nonce: string; readonly firstBare: string; readonly salted?: Buffer; readonly authMessage?: string }
interface Msg { readonly type: string; readonly body: Buffer }
interface Field { readonly name: string; readonly tableOid: number; readonly attnum: number; readonly oid: number }
interface Prepared { readonly params: number[]; readonly fields: Field[] }
const cstr = (s: string): Buffer => Buffer.concat([Buffer.from(s, 'utf8'), Buffer.from([0])]);
const i32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const frame = (type: string, ...parts: Buffer[]): Buffer => { const body = Buffer.concat(parts); return Buffer.concat([Buffer.from(type, 'latin1'), i32(body.length + 4), body]); };
const readCstr = (b: Buffer, at: number): [string, number] => { const end = b.indexOf(0, at); return [b.toString('utf8', at, end), end + 1]; };
const errorFields = (b: Buffer): { code: string; message: string } => {
  const f: Record<string, string> = {};
  for (let at = 0; at < b.length && b[at] !== 0;) { const t = String.fromCharCode(b[at] ?? 0); const [v, next] = readCstr(b, at + 1); f[t] = v; at = next; }
  return { code: f['C'] ?? '', message: f['M'] ?? 'unknown error' };
};
const hmac = (k: Buffer, d: string | Buffer): Buffer => createHmac('sha256', k).update(d).digest();
export class PgError extends Error {
  readonly sqlstate: string;
  constructor(sqlstate: string, message: string) { super(message); this.name = 'PgError'; this.sqlstate = sqlstate; }
}
const pgError = (b: Buffer): PgError => { const e = errorFields(b); return new PgError(e.code, e.message); };

/** One exchange: the handler sees every backend message in order and returns `{ value }` to finish; it may write replies itself. */
type Step<T> = (m: Msg) => { readonly value: T } | undefined;

/** Just enough of the v3 protocol to Parse/Describe and read the catalog; not a general client. Event-driven: no awaits in loops. */
export class PgWire {
  readonly #sock: Socket;
  #buf = Buffer.alloc(0);
  readonly #pending: Msg[] = [];
  #step: ((m: Msg) => void) | null = null;
  #fail: ((e: Error) => void) | null = null;
  #dead: Error | null = null;
  readonly #timeoutMs: number;
  private constructor(sock: Socket, timeoutMs: number) {
    this.#sock = sock;
    this.#timeoutMs = timeoutMs;
    sock.on('data', (d: Buffer) => {
      this.#buf = Buffer.concat([this.#buf, d]);
      while (this.#buf.length >= 5 && this.#buf.length >= this.#buf.readInt32BE(1) + 1) {
        const len = this.#buf.readInt32BE(1);
        this.#pending.push({ type: String.fromCharCode(this.#buf[0] ?? 0), body: this.#buf.subarray(5, len + 1) });
        this.#buf = this.#buf.subarray(len + 1);
      }
      this.#drain();
    });
    const die = (e: Error): void => { this.#dead ??= e; this.#fail?.(e); };
    sock.on('error', die);
    sock.on('close', () => die(new Error('sql-typegen: the connection closed')));
  }

  static async connect(o: PgConnect): Promise<PgWire> {
    const path = o.socketDir === undefined ? null : join(o.socketDir, `.s.PGSQL.${o.port ?? 5432}`);
    const sock = path === null ? connect({ host: o.host ?? '127.0.0.1', port: o.port ?? 5432 }) : connect({ path });
    const s = await new Promise<Socket>((res, rej) => {
      const timer = setTimeout(() => { sock.destroy(); rej(new Error('sql-typegen: connect timed out')); }, o.timeoutMs ?? 15_000);
      sock.once('connect', () => { clearTimeout(timer); res(sock); });
      sock.once('error', (e) => { clearTimeout(timer); rej(e); });
    });
    const w = new PgWire(s, o.timeoutMs ?? 30_000);
    try { await w.#startup(o); } catch (e) { s.destroy(); throw e; }
    return w;
  }

  #drain(): void {
    for (let m = this.#pending[0]; m !== undefined && this.#step !== null; m = this.#pending[0]) { this.#pending.shift(); this.#step(m); }
  }

  /** Write `send` (if any), then feed messages to `step` until it returns a value. */
  #exchange<T>(send: Buffer | null, step: Step<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.#dead !== null) { reject(this.#dead); return; }
      const timer = setTimeout(() => { finish(); this.#sock.destroy(); reject(new Error(`sql-typegen: no answer from the server within ${this.#timeoutMs} ms`)); }, this.#timeoutMs);
      const finish = (): void => { clearTimeout(timer); this.#step = null; this.#fail = null; };
      this.#fail = (e) => { finish(); reject(e); };
      this.#step = (m) => {
        try {
          const r = step(m);
          if (r !== undefined) { finish(); resolve(r.value); }
        } catch (e) { finish(); reject(e instanceof Error ? e : new Error(String(e))); }
      };
      if (send !== null) this.#sock.write(send);
      this.#drain();
    });
  }

  #startup(o: PgConnect): Promise<void> {
    const params = Buffer.concat([cstr('user'), cstr(o.user), cstr('database'), cstr(o.database), Buffer.from([0])]);
    let scram: ScramState | null = null;
    return this.#exchange<void>(Buffer.concat([i32(8 + params.length), i32(196608), params]), (m) => {
      if (m.type === 'E') throw pgError(m.body);
      if (m.type === 'Z') return { value: undefined };
      if (m.type !== 'R') return undefined;
      const code = m.body.readInt32BE(0);
      if (code === 0) return undefined;
      if (code === 3) { this.#sock.write(frame('p', cstr(o.password ?? ''))); return undefined; }
      if (code === 5) throw new PgError('28000', 'sql-typegen: the server asked for md5 auth, which is not supported: use scram-sha-256 or a unix socket with trust');
      if (code === 10) {
        if (o.password === undefined) throw new PgError('28P01', 'sql-typegen: the server wants a password and none was given');
        const nonce = randomBytes(18).toString('base64');
        scram = { nonce, firstBare: `n=,r=${nonce}` };
        const first = Buffer.from(`n,,${scram.firstBare}`);
        this.#sock.write(frame('p', cstr('SCRAM-SHA-256'), i32(first.length), first));
        return undefined;
      }
      if (code === 11 && scram !== null && o.password !== undefined) {
        const serverFirst = m.body.toString('utf8', 4);
        const attrs = Object.fromEntries(serverFirst.split(',').map((kv) => [kv.slice(0, 1), kv.slice(2)]));
        const r = attrs['r'] ?? '';
        const iter = Number(attrs['i']);
        if (!r.startsWith(scram.nonce) || !Number.isInteger(iter) || iter < 1) throw new PgError('28000', 'sql-typegen: malformed SCRAM server-first message');
        const salted = pbkdf2Sync(o.password.normalize('NFKC'), Buffer.from(attrs['s'] ?? '', 'base64'), iter, 32, 'sha256');
        const clientKey = hmac(salted, 'Client Key');
        const withoutProof = `c=biws,r=${r}`;
        const authMessage: string = `${scram.firstBare},${serverFirst},${withoutProof}`;
        const sig = hmac(createHash('sha256').update(clientKey).digest(), authMessage);
        const proof = Buffer.from(clientKey.map((b, i) => b ^ (sig[i] ?? 0)));
        scram = { nonce: scram.nonce, firstBare: scram.firstBare, salted, authMessage };
        this.#sock.write(frame('p', Buffer.from(`${withoutProof},p=${proof.toString('base64')}`)));
        return undefined;
      }
      if (code === 12 && scram?.salted !== undefined && scram.authMessage !== undefined) {
        const want = hmac(hmac(scram.salted, 'Server Key'), scram.authMessage).toString('base64');
        if (m.body.toString('utf8', 4).replace(/^v=/, '') !== want) throw new PgError('28000', 'sql-typegen: the server failed the SCRAM signature check');
        return undefined;
      }
      throw new PgError('28000', `sql-typegen: unsupported authentication request ${code}`);
    });
  }

  /** Simple query (no parameters), text rows: fixed DDL and literal statements only. Values go through query(). */
  simple(sql: string): Promise<string[][]> {
    return this.#rows(frame('Q', cstr(sql)));
  }

  /** Extended query with text parameters ($1, $2, ...): Parse + Bind + Execute + Sync, text rows. Values never enter the SQL text. */
  query(sql: string, params: readonly string[]): Promise<string[][]> {
    const values = params.map((p) => { const b = Buffer.from(p, 'utf8'); return Buffer.concat([i32(b.length), b]); });
    const count = Buffer.alloc(2);
    count.writeInt16BE(params.length);
    const bind = frame('B', cstr(''), cstr(''), Buffer.from([0, 0]), count, ...values, Buffer.from([0, 0]));
    return this.#rows(Buffer.concat([frame('P', cstr(''), cstr(sql), Buffer.from([0, 0])), bind, frame('E', cstr(''), i32(0)), frame('S')]));
  }

  #rows(send: Buffer): Promise<string[][]> {
    const rows: string[][] = [];
    let err: PgError | null = null;
    return this.#exchange<string[][]>(send, (m) => {
      if (m.type === 'D') {
        const n = m.body.readInt16BE(0);
        const row: string[] = [];
        let at = 2;
        for (let i = 0; i < n; i++) { const len = m.body.readInt32BE(at); at += 4; if (len < 0) row.push(''); else { row.push(m.body.toString('utf8', at, at + len)); at += len; } }
        rows.push(row);
      } else if (m.type === 'E') err = pgError(m.body);
      else if (m.type === 'Z') { if (err !== null) throw err; return { value: rows }; }
      return undefined;
    });
  }

  /**
   * Parse + Describe each statement (the unnamed statement, one Sync apiece) pipelined in ONE round trip: the server plans each and
   * never runs it. One result per input, in order: the parameter OIDs and result fields, or the server's error for that statement.
   */
  describeAll(sqls: readonly string[]): Promise<Array<Prepared | PgError>> {
    const out: Array<Prepared | PgError> = [];
    let params: number[] = [];
    let fields: Field[] = [];
    let err: PgError | null = null;
    if (sqls.length === 0) return Promise.resolve(out);
    const send = Buffer.concat(sqls.flatMap((sql) => [frame('P', cstr(''), cstr(sql), Buffer.from([0, 0])), frame('D', Buffer.from('S'), cstr('')), frame('S')]));
    return this.#exchange<Array<Prepared | PgError>>(send, (m) => {
      if (m.type === 't') params = Array.from({ length: m.body.readInt16BE(0) }, (_, i) => m.body.readUInt32BE(2 + i * 4));
      else if (m.type === 'T') {
        const n = m.body.readInt16BE(0);
        let at = 2;
        for (let i = 0; i < n; i++) {
          const [name, next] = readCstr(m.body, at);
          fields.push({ name, tableOid: m.body.readUInt32BE(next), attnum: m.body.readInt16BE(next + 4), oid: m.body.readUInt32BE(next + 6) });
          at = next + 18;
        }
      } else if (m.type === 'E') err = pgError(m.body);
      else if (m.type === 'Z') {
        out.push(err ?? { params, fields });
        params = []; fields = []; err = null;
        if (out.length === sqls.length) return { value: out };
      }
      return undefined;
    });
  }

  /** Describe one statement. */
  async describe(sql: string): Promise<Prepared> {
    const r = (await this.describeAll([sql]))[0];
    if (r === undefined || r instanceof PgError) throw r ?? new Error('sql-typegen: no answer');
    return r;
  }

  close(): void { this.#sock.write(frame('X')); this.#sock.end(); this.#sock.destroy(); }
}

/** A Postgres array literal of integers, sent as a text parameter. */
const pgArray = (xs: readonly number[]): string => `{${xs.map((x) => { if (!Number.isSafeInteger(x)) throw new Error(`sql-typegen: ${x} is not an integer oid/attnum`); return String(x); }).join(',')}}`;
const OUTER_JOIN = /\b(?:left|right|full)\s+(?:outer\s+)?join\b/i;
/** The type closure of $1 (an oid[] in text form): arrays to their element, domains to their base, enums with their labels. */
const TYPE_CLOSURE = `WITH RECURSIVE t(oid, typtype, typcategory, typelem, typbasetype) AS (
  SELECT oid, typtype, typcategory, typelem, typbasetype FROM pg_type WHERE oid = ANY($1::oid[])
  UNION
  SELECT p.oid, p.typtype, p.typcategory, p.typelem, p.typbasetype FROM pg_type p JOIN t ON p.oid = CASE WHEN t.typcategory = 'A' THEN t.typelem WHEN t.typtype = 'd' THEN t.typbasetype END)
SELECT t.oid::oid, t.typtype, t.typcategory, t.typelem::oid, t.typbasetype::oid, coalesce((SELECT string_agg(e.enumlabel, chr(31) ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid), '') FROM t`;

/** PREPARE every query on the live server and return its parameter / column OIDs and the shapes of non-builtin types. */
export async function describeQueriesWithPg(connectOpts: PgConnect, queries: readonly NamedQuery[]): Promise<Described> {
  const pg = await PgWire.connect(connectOpts);
  try {
    const answers = await pg.describeAll(queries.map((q) => q.sql));
    const raw: Array<{ q: NamedQuery; prepared: Prepared }> = [];
    const failures: QueryFailure[] = [];
    for (const [i, q] of queries.entries()) {
      const a = answers[i];
      if (a === undefined) throw new Error(`sql-typegen: no answer for ${q.name}`);
      if (a instanceof PgError) failures.push({ name: q.name, sqlstate: a.sqlstate, message: a.message }); else raw.push({ q, prepared: a });
    }
    // NOT NULL for plain table columns, from pg_attribute, in one read.
    const pairs = new Map<string, readonly [number, number]>();
    for (const r of raw) for (const f of r.prepared.fields) if (f.tableOid !== 0 && f.attnum > 0) pairs.set(`${f.tableOid},${f.attnum}`, [f.tableOid, f.attnum]);
    const notNull = new Set<string>();
    if (pairs.size > 0) {
      const wanted = [...pairs.values()];
      const NOT_NULL = 'SELECT a.attrelid::oid, a.attnum FROM pg_attribute a JOIN unnest($1::oid[], $2::int2[]) AS w(rel, num) ON a.attrelid = w.rel AND a.attnum = w.num WHERE a.attnotnull';
      for (const [rel, num] of await pg.query(NOT_NULL, [pgArray(wanted.map(([r]) => r)), pgArray(wanted.map(([, n]) => n))])) notNull.add(`${rel},${num}`);
    }
    const descriptions: QueryDesc[] = raw.map(({ q, prepared }) => {
      const outer = OUTER_JOIN.test(q.sql);
      const columns = prepared.fields.map((f) => ({ name: f.name, oid: f.oid, notNull: (q.notNullColumns ?? []).includes(f.name) || (!outer && notNull.has(`${f.tableOid},${f.attnum}`)) }));
      const base = { name: q.name, params: prepared.params, columns, sql: q.sql };
      return q.nullableParams === undefined ? base : Object.assign(base, { nullableParams: q.nullableParams });
    });
    // enum / domain / array shapes for every OID the pure emitter cannot map on its own: one recursive catalog query
    const unknown = new Set<number>();
    for (const d of descriptions) for (const oid of [...d.params, ...d.columns.map((c) => c.oid)]) if (oid !== 20 && SCALARS[oid] === undefined && BUILTIN_ARRAYS[oid] === undefined) unknown.add(oid);
    const types: Record<number, TypeInfo> = {};
    if (unknown.size > 0) {
      for (const [oid, typtype, category, elem, base, labels] of await pg.query(TYPE_CLOSURE, [pgArray([...unknown].toSorted((a, b) => a - b))])) {
        const id = Number(oid);
        if (typtype === 'e') types[id] = { kind: 'enum', labels: (labels ?? '').split('\u001f').filter((l) => l !== '') };
        else if (typtype === 'd') types[id] = { kind: 'domain', base: Number(base) };
        else if (category === 'A' && Number(elem) !== 0) types[id] = { kind: 'array', elem: Number(elem) };
      }
    }
    return { descriptions, failures, types };
  } finally {
    pg.close();
  }
}

/** Describe + emit. A query Postgres rejects (a dropped table, a renamed column) is an error, never a silent gap. */
export async function generateTypes(connectOpts: PgConnect, queries: readonly NamedQuery[], o: EmitOptions = {}): Promise<Emitted> {
  const d = await describeQueriesWithPg(connectOpts, queries);
  if (d.failures.length > 0) throw new Error(`sql-typegen: ${d.failures.length} query(ies) do not prepare:\n${d.failures.map((f) => `  ${f.name} [${f.sqlstate}] ${f.message}`).join('\n')}`);
  return emitTypesFromDescriptions(d.descriptions, { ...o, types: d.types });
}

// ---- CLI ---------------------------------------------------------------------------------------------------------------------
const isNamedQuery = (x: unknown): x is NamedQuery => {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
  const o = x as Record<string, unknown>;
  const ints = (v: unknown): boolean => v === undefined || (Array.isArray(v) && v.every((e) => Number.isInteger(e)));
  const strs = (v: unknown): boolean => v === undefined || (Array.isArray(v) && v.every((e) => typeof e === 'string'));
  return typeof o['name'] === 'string' && typeof o['sql'] === 'string' && ints(o['nullableParams']) && strs(o['notNullColumns']);
};
const isQueryList = (x: unknown): x is NamedQuery[] => Array.isArray(x) && x.every(isNamedQuery);
export async function main(argv: readonly string[]): Promise<number> {
  const { values } = parseArgs({ args: [...argv], strict: true, options: { queries: { type: 'string' }, out: { type: 'string' }, 'socket-dir': { type: 'string' }, host: { type: 'string' }, port: { type: 'string' }, user: { type: 'string', default: 'postgres' }, database: { type: 'string', default: 'postgres' }, bigint: { type: 'boolean', default: false }, 'strict-arrays': { type: 'boolean', default: false } } });
  if (values.queries === undefined || values.out === undefined) { process.stderr.write('usage: sql-typegen.ts --queries queries.json --out types.ts [--socket-dir d | --host h] [--port n] [--user u] [--database d] [--bigint] [--strict-arrays]   (password from $PGPASSWORD)\n'); return 2; }
  const parsed: unknown = JSON.parse(readFileSync(values.queries, 'utf8'));
  if (!isQueryList(parsed)) throw new Error(`sql-typegen: ${values.queries} must be a JSON array of { name, sql, nullableParams?: number[], notNullColumns?: string[] }`);
  const queries = parsed;
  const password = process.env['PGPASSWORD'];
  const r = await generateTypes({ user: values.user, database: values.database, ...(password === undefined ? {} : { password }), ...(values['socket-dir'] === undefined ? {} : { socketDir: values['socket-dir'] }), ...(values.host === undefined ? {} : { host: values.host }), ...(values.port === undefined ? {} : { port: Number(values.port) }) }, queries, { int8: values.bigint ? 'bigint' : 'string', strictArrays: values['strict-arrays'] });
  writeFileSync(values.out, r.text);
  process.stdout.write(`sql-typegen: ${queries.length} queries -> ${values.out}${r.unmapped.length > 0 ? ` (unmapped OIDs typed unknown: ${r.unmapped.join(', ')})` : ''}\n`);
  for (const f of r.findings) process.stderr.write(`sql-typegen: float money: ${f}\n`);
  return r.findings.length > 0 ? 1 : 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { process.exitCode = await main(process.argv.slice(2)); } catch (e) { process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`); process.exitCode = 1; }
}
