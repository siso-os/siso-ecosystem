// Two private copies of a live database: one for a migration to wreck, one to hold it against. SQLite is copied into a file. Postgres is
// dumped and restored into a server of its own, on a socket in a private folder. Both are deleted even when this process is killed.
// The original is only ever read.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, statfsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sha256 } from '../contract/contract.api.ts';
import { TempCluster } from './pg-rollback-harness.ts';
import { PgConn, PgError } from './pg-wire.ts';
import { splitSql } from './sql-safety-gate.ts';
import { removeWhenGone } from './stop-when-gone.ts';

export class RehearsalError extends Error {
  override readonly name = 'RehearsalError';
}
export type RehearsalTarget =
  | { readonly kind: 'sqlite'; readonly file: string }
  /** `url` is a postgres:// address. It is handed to pg_dump in its environment, never on a command line. */
  | { readonly kind: 'postgres'; readonly url: string; readonly bin: string };

/** One thing the schema holds, such as `column:users.email`. `table` is set when it goes away with its table. */
export interface SchemaThing { readonly key: string; readonly table?: string }
export interface DatabaseCopy {
  tables(): Promise<readonly string[]>;
  columns(table: string): Promise<readonly string[]>;
  things(): Promise<readonly SchemaThing[]>;
  /** One hash for each row, over these columns only. No value leaves the copy. */
  rows(table: string, columns: readonly string[]): AsyncIterable<string>;
  /** What is broken in the copy now: damaged pages, orphaned rows, views that no longer run, indexes that did not finish. */
  faults(): Promise<readonly string[]>;
  /** Tables whose rows cannot be read back, such as a search index. */
  unread(): Promise<readonly string[]>;
  /** The values of one column, for a ledger of migrations. */
  values(table: string, column: string): Promise<readonly string[]>;
  /** Runs one file. The answer is why it failed, or null. */
  apply(sql: string): Promise<string | null>;
}

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
/** Text that is SQL already. Everything else the tag below is given becomes a quoted value. */
class Piece {
  readonly text: string;
  constructor(text: string) { this.text = text; }
}
const sql = (parts: TemplateStringsArray, ...given: readonly (string | Piece)[]): string => parts.reduce((done, part, at) => {
  const one = given[at - 1];
  return done + (one instanceof Piece ? one.text : one === undefined ? '' : `'${one.replaceAll("'", "''")}'`) + part;
});
const named = (name: string): Piece => new Piece(quote(name));
const listed = (names: readonly string[]): Piece => new Piece(names.map(quote).join(',') || '1');
const short = (text: string): string => sha256(text).slice(0, 32);
export interface Copies { readonly before: DatabaseCopy; readonly after: DatabaseCopy }
/** Two copies, the dump and the list of row hashes stay under four times the original. A full disk would hurt whatever else runs here. */
function needRoom(dir: string, bytes: number): void {
  const disk = statfsSync(dir), free = disk.bavail * disk.bsize;
  if (free < bytes * 4) {
    const mb = (n: number): string => `${Math.ceil(n / 1_048_576)} MB`;
    throw new RehearsalError(`not enough room in ${dir}: ${mb(free)} free, ${mb(bytes * 4)} needed. Choose another folder with --tmp`);
  }
}

/** The copy is private, but a migration can still name another file or start a program. That would leave the rehearsal. */
const OUTSIDE = new RegExp([
  /^(?:attach\b|create subscription\b|import foreign\b|vacuum\b.*\binto\b|copy\b.*\b(?:from|to)\s+(?:program\b|'))/,
  /\b(?:dblink\w*|lo_import|lo_export|load_extension|pg_read_file|pg_write_file)\s*\(/,
].map((one) => one.source).join('|'), 'i');
function cannotRehearse(text: string): string | null {
  if (/\bfrom\s+stdin\b/i.test(text)) return 'COPY FROM STDIN needs psql and cannot be rehearsed; use INSERT';
  const out = splitSql(text).find((one) => OUTSIDE.test(one.text));
  return out ? `line ${out.line} reaches outside the database, so it cannot be rehearsed safely` : null;
}

// ---- SQLite ----
const LEFT_OPEN = 'it opened a transaction and never committed it';
class SqliteCopy implements DatabaseCopy {
  readonly #db: DatabaseSync;
  constructor(db: DatabaseSync) { this.#db = db; }
  #names(type: string): string[] {
    const query = "SELECT name FROM pragma_table_list WHERE schema='main' AND type=? AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name";
    return this.#db.prepare(query).all(type).map((row) => String(row['name']));
  }
  tables(): Promise<readonly string[]> { return Promise.resolve(this.#names('table')); }
  unread(): Promise<readonly string[]> { return Promise.resolve(this.#names('virtual')); }
  columns(table: string): Promise<readonly string[]> {
    const rows = this.#db.prepare('SELECT name FROM pragma_table_xinfo(?) WHERE hidden<>1 ORDER BY cid').all(table);
    return Promise.resolve(rows.map((row) => String(row['name'])));
  }
  async things(): Promise<readonly SchemaThing[]> {
    const out: SchemaThing[] = [];
    for (const table of [...this.#names('table'), ...this.#names('virtual')]) {
      out.push({ key: `table:${table}` }, ...(await this.columns(table)).map((name) => ({ key: `column:${table}.${name}`, table })));
      for (const index of this.#db.prepare('SELECT name,origin FROM pragma_index_list(?) WHERE "unique"=1').all(table)) {
        const on = this.#db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(String(index['name']));
        out.push({ key: `unique:${table}(${on.map((row) => String(row['name'] ?? 'expression')).join(',')})`, table });
      }
      for (const link of this.#db.prepare('SELECT "from","table" FROM pragma_foreign_key_list(?)').all(table)) {
        out.push({ key: `foreign:${table}.${String(link['from'])}->${String(link['table'])}`, table });
      }
    }
    for (const row of this.#db.prepare("SELECT type,name,tbl_name FROM sqlite_master WHERE type IN ('view','trigger') ORDER BY name").all()) {
      out.push({ key: `${String(row['type'])}:${String(row['name'])}`, ...(row['type'] === 'trigger' ? { table: String(row['tbl_name']) } : {}) });
    }
    return out;
  }
  async *rows(table: string, columns: readonly string[]): AsyncIterable<string> {
    const read = this.#db.prepare(sql`SELECT ${listed(columns)} FROM ${named(table)}`);
    read.setReadBigInts(true);
    for (const row of read.iterate()) {
      yield await Promise.resolve(short(columns.map((name) => {
        const value = row[name];
        if (value instanceof Uint8Array) return `b${Buffer.from(value).toString('hex')}`;
        return value === null || value === undefined ? 'n' : `${typeof value}${JSON.stringify(String(value))}`;
      }).join('|')));
    }
  }
  faults(): Promise<readonly string[]> {
    const out = this.#db.prepare('PRAGMA integrity_check(20)').all().map((row) => String(row['integrity_check'])).filter((line) => line !== 'ok')
      .map((line) => `damaged: ${line}`);
    for (const row of this.#db.prepare('SELECT "table",parent,COUNT(*) AS n FROM pragma_foreign_key_check GROUP BY "table",parent').all()) {
      out.push(`orphans: ${String(row['n'])} rows of ${String(row['table'])} point at nothing in ${String(row['parent'])}`);
    }
    for (const view of this.#names('view')) {
      try { this.#db.prepare(sql`SELECT * FROM ${named(view)} LIMIT 0`).all(); } catch { out.push(`view: ${view} no longer runs`); }
    }
    return Promise.resolve(out);
  }
  values(table: string, column: string): Promise<readonly string[]> {
    return Promise.resolve(this.#db.prepare(sql`SELECT ${named(column)} AS v FROM ${named(table)}`).all().map((row) => String(row['v'])));
  }
  #run(text: string): string | null {
    const refused = cannotRehearse(text);
    if (refused) return refused;
    try {
      this.#db.exec(text);
      return this.#db.isTransaction ? LEFT_OPEN : null;
    } catch (error) { return error instanceof Error ? error.message : 'it failed'; }
  }
  apply(text: string): Promise<string | null> {
    const failed = this.#run(text);
    if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
    this.#db.exec('PRAGMA foreign_keys=ON');
    return Promise.resolve(failed);
  }
  close(): void { this.#db.close(); }
}
function copySqlite(file: string, dir: string): { before: SqliteCopy; after: SqliteCopy } {
  const size = statSync(file, { throwIfNoEntry: false });
  if (!size?.isFile()) throw new RehearsalError(`no database at ${file}`);
  const wal = statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0;
  needRoom(dir, size.size + wal);
  const before = join(dir, 'before.db'), after = join(dir, 'after.db'), original = new DatabaseSync(file, { readOnly: true, timeout: 10_000 });
  // One consistent moment of a database that is in use, with what is still only in its write-ahead log.
  // Waiting for the disk protects a file that is kept. Neither copy is. The setting belongs to this connection, not to the database.
  try { original.exec('PRAGMA synchronous=OFF'); original.prepare('VACUUM INTO ?').run(before); } finally { original.close(); }
  copyFileSync(before, after);
  const wreck = new DatabaseSync(after);
  wreck.exec('PRAGMA synchronous=OFF');
  return { before: new SqliteCopy(new DatabaseSync(before, { readOnly: true })), after: new SqliteCopy(wreck) };
}

// ---- Postgres ----
const USER_SCHEMA = new Piece("n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'");
const THINGS = sql`
  SELECT CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'view' ELSE 'table' END || ':' || n.nspname || '.' || c.relname, NULL
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('r','p','f','v','m') AND ${USER_SCHEMA}
  UNION ALL SELECT 'column:' || n.nspname || '.' || c.relname || '.' || a.attname, n.nspname || '.' || c.relname
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE a.attnum>0 AND NOT a.attisdropped AND c.relkind IN ('r','p','f') AND ${USER_SCHEMA}
  UNION ALL SELECT 'constraint:' || n.nspname || '.' || c.relname || '.' || k.conname, n.nspname || '.' || c.relname
    FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE k.contype IN ('c','f','p','u','x') AND ${USER_SCHEMA}
  UNION ALL SELECT 'unique:' || n.nspname || '.' || x.relname, n.nspname || '.' || c.relname
    FROM pg_index i JOIN pg_class x ON x.oid=i.indexrelid JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE i.indisunique AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid=i.indexrelid) AND ${USER_SCHEMA}
  UNION ALL SELECT 'trigger:' || n.nspname || '.' || c.relname || '.' || t.tgname, n.nspname || '.' || c.relname
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE NOT t.tgisinternal AND ${USER_SCHEMA}
  UNION ALL SELECT 'policy:' || n.nspname || '.' || c.relname || '.' || p.polname, n.nspname || '.' || c.relname
    FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE ${USER_SCHEMA}
  UNION ALL SELECT 'rls:' || n.nspname || '.' || c.relname, n.nspname || '.' || c.relname
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relrowsecurity AND ${USER_SCHEMA}
  UNION ALL SELECT 'function:' || n.nspname || '.' || f.proname || '(' || pg_get_function_identity_arguments(f.oid) || ')', NULL
    FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace WHERE ${USER_SCHEMA}
  UNION ALL SELECT 'type:' || n.nspname || '.' || t.typname, NULL
    FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE t.typtype IN ('e','d') AND ${USER_SCHEMA}
  ORDER BY 1`;
const ACTIVE_BLOCK = '25001';

class PostgresCopy implements DatabaseCopy {
  readonly #conn: PgConn;
  constructor(conn: PgConn) { this.#conn = conn; }
  async #texts(statement: string): Promise<string[]> { return (await this.#conn.query(statement)).rows.map((row) => row[0] ?? ''); }
  #named(kind: string): Promise<string[]> {
    return this.#texts(sql`SELECT n.nspname || '.' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE c.relkind = ${kind} AND ${USER_SCHEMA} ORDER BY 1`);
  }
  tables(): Promise<readonly string[]> { return this.#named('r'); }
  unread(): Promise<readonly string[]> { return this.#named('f'); }
  async #address(table: string): Promise<Piece> {
    const [found] = await this.#texts(sql`SELECT format('%I.%I',n.nspname,c.relname) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname || '.' || c.relname = ${table} OR c.relname = ${table} AND n.nspname='public'`);
    if (found === undefined) throw new RehearsalError(`no table ${table}`);
    return new Piece(found);
  }
  async columns(table: string): Promise<readonly string[]> {
    return this.#texts(sql`SELECT attname FROM pg_attribute WHERE attrelid=${(await this.#address(table)).text}::regclass
      AND attnum>0 AND NOT attisdropped ORDER BY attnum`);
  }
  async things(): Promise<readonly SchemaThing[]> {
    return (await this.#conn.query(THINGS)).rows.map(([key, table]) => ({ key: key ?? '', ...(table ? { table } : {}) }));
  }
  async *rows(table: string, columns: readonly string[]): AsyncIterable<string> {
    const row = new Piece(`ROW(${columns.map((name) => `t.${quote(name)}`).join(',')})::text`);
    await this.#conn.query(sql`BEGIN; DECLARE every_row NO SCROLL CURSOR FOR
      SELECT left(encode(sha256(convert_to(${row},'UTF8')),'hex'),32) FROM ONLY ${await this.#address(table)} t`);
    try {
      for (let page = await this.#texts('FETCH 5000 FROM every_row'); page.length > 0; page = await this.#texts('FETCH 5000 FROM every_row')) yield* page;
    } finally { await this.#conn.query('ROLLBACK'); }
  }
  async faults(): Promise<readonly string[]> {
    const broken = await this.#texts(sql`SELECT n.nspname || '.' || c.relname FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE NOT i.indisvalid AND ${USER_SCHEMA} ORDER BY 1`);
    return broken.map((name) => `index: ${name} did not finish building`);
  }
  async values(table: string, column: string): Promise<readonly string[]> {
    return this.#texts(sql`SELECT ${named(column)}::text FROM ${await this.#address(table)}`);
  }
  async #run(text: string): Promise<{ readonly code: string; readonly message: string } | null> {
    let failed: { readonly code: string; readonly message: string } | null = null;
    try { if ((await this.#conn.query(text)).txStatus === 'I') return null; failed = { code: '', message: LEFT_OPEN }; }
    catch (error) {
      if (!(error instanceof PgError)) throw error;
      failed = error;
    }
    await this.#conn.query('ROLLBACK');
    return failed;
  }
  async apply(text: string): Promise<string | null> {
    const refused = cannotRehearse(text);
    if (refused) return refused;
    let failed = await this.#run(text);
    // Statements such as CREATE INDEX CONCURRENTLY refuse to share a transaction, and a file sent whole is one.
    if (failed?.code === ACTIVE_BLOCK) {
      failed = null;
      for (const one of splitSql(text)) if (!failed) failed = await this.#run(one.text);
    }
    // A migration may have moved this session to another schema, role or timeout.
    await this.#conn.query('RESET ALL; RESET SESSION AUTHORIZATION');
    if (!failed) return null;
    // Class 22 messages quote the value that did not fit, which is somebody's data.
    return failed.code.startsWith('22') ? `${failed.code}: a stored value does not fit` : failed.message;
  }
}

/** pg_dump reads the address from its environment, so the password never shows in the list of processes. */
function pgEnv(url: string): NodeJS.ProcessEnv {
  const at = URL.canParse(url) ? new URL(url) : null;
  if (!at || !/^postgres(?:ql)?:$/.test(at.protocol) || at.pathname.length < 2) throw new RehearsalError('the address is not postgres://user@host/database');
  const ssl = at.searchParams.get('sslmode'), root = at.searchParams.get('sslrootcert');
  return {
    PATH: process.env['PATH'], HOME: process.env['HOME'], LC_ALL: 'C',
    PGOPTIONS: '-c default_transaction_read_only=on', PGCONNECT_TIMEOUT: '15', PGAPPNAME: 'siso-db-rehearse',
    PGHOST: at.searchParams.get('host') ?? decodeURIComponent(at.hostname), PGPORT: at.searchParams.get('port') ?? (at.port || '5432'),
    PGDATABASE: decodeURIComponent(at.pathname.slice(1)),
    ...(at.username ? { PGUSER: decodeURIComponent(at.username) } : {}), ...(at.password ? { PGPASSWORD: decodeURIComponent(at.password) } : {}),
    ...(ssl ? { PGSSLMODE: ssl } : {}), ...(root ? { PGSSLROOTCERT: root } : {}),
  };
}
function tool(bin: string, name: string, args: readonly string[], env: NodeJS.ProcessEnv): string {
  const ran = spawnSync(join(bin, name), args, { encoding: 'utf8', env, maxBuffer: 64 * 1_048_576 });
  // Only the first line: a later one can quote a row.
  if (ran.status !== 0) throw new RehearsalError(`${name}: ${(ran.stderr || ran.error?.message || 'failed').trim().split('\n')[0] ?? ''}`);
  return ran.stdout;
}
async function withPostgres<T>(url: string, bin: string, dir: string, work: (copies: Copies) => Promise<T>): Promise<T> {
  const env = pgEnv(url), dump = join(dir, 'copy.dump');
  const ask = (text: string): string[] => tool(bin, 'psql', ['-XAtq', '-v', 'ON_ERROR_STOP=1', '-c', text], env).split('\n').filter(Boolean);
  const [size = '0', encoding = 'UTF8'] = ask('SELECT pg_database_size(current_database()); SELECT getdatabaseencoding()');
  needRoom(dir, Number(size));
  const roles = ask("SELECT quote_ident(rolname) FROM pg_roles WHERE rolname !~ '^pg_' AND rolname <> 'postgres' ORDER BY 1");
  tool(bin, 'pg_dump', ['-Fc', '--no-tablespaces', '--no-subscriptions', '-f', dump], env);
  // Beside `dir`, not in it: each has its own watcher, and the server must be stopped before its files go.
  const cluster = new TempCluster(bin, { baseDir: dirname(dir) });
  try {
    cluster.start();
    const at = { socketDir: cluster.socketDir, port: cluster.port };
    const local = { PATH: process.env['PATH'], LC_ALL: 'C', PGHOST: cluster.socketDir, PGPORT: String(cluster.port), PGUSER: 'postgres' };
    const admin = await PgConn.connect({ ...at, database: 'postgres' });
    try {
      for (const role of roles) await admin.query(`CREATE ROLE ${role} NOLOGIN`);
      await admin.query(sql`CREATE DATABASE before TEMPLATE template0 ENCODING ${encoding} LC_COLLATE 'C' LC_CTYPE 'C'`);
      tool(bin, 'pg_restore', ['--exit-on-error', '-d', 'before', dump], local);
      rmSync(dump);
      await admin.query('CREATE DATABASE after TEMPLATE before');
    } finally { await admin.close(); }
    const before = await PgConn.connect({ ...at, database: 'before' });
    try {
      const after = await PgConn.connect({ ...at, database: 'after' });
      try { return await work({ before: new PostgresCopy(before), after: new PostgresCopy(after) }); } finally { await after.close(); }
    } finally { await before.close(); }
  } finally { cluster.stop(); }
}

/** Makes the copies, lends them out with a private folder, and deletes it all however that ends. */
export async function withCopies<T>(target: RehearsalTarget, work: (copies: Copies, dir: string) => Promise<T>, tmp = tmpdir()): Promise<T> {
  const dir = mkdtempSync(join(tmp, 'rehearse-'));
  removeWhenGone(dir);
  try {
    if (target.kind === 'postgres') return await withPostgres(target.url, target.bin, dir, (copies) => work(copies, dir));
    const copies = copySqlite(target.file, dir);
    try { return await work(copies, dir); } finally { copies.before.close(); copies.after.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
