// pg-wire: the smallest PG v3 wire client the pool needs (trust auth over a unix socket, simple query, Parse+Describe)
// plus PG16 binary resolution. No `pg` dependency and no psql child: errors keep Postgres's own SQLSTATE (`code`).
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

export interface PgTarget { readonly socketDir: string; readonly port: number; readonly database: string; readonly user?: string }
export interface PgResult { readonly columns: readonly string[]; readonly rows: (string | null)[][]; readonly command: string; readonly txStatus: string }
interface Msg { readonly type: string; readonly body: Buffer }

export class PgError extends Error {
  readonly code: string
  readonly detail: string
  constructor(fields: ReadonlyMap<string, string>) {
    super(`${fields.get('C') ?? 'XXXXX'}: ${fields.get('M') ?? 'unknown error'}`)
    this.code = fields.get('C') ?? 'XXXXX'
    this.detail = fields.get('D') ?? ''
  }
}

const cstr = (s: string): Buffer => Buffer.concat([Buffer.from(s, 'utf8'), Buffer.from([0])])
const frame = (type: string, body: Buffer): Buffer => {
  const head = Buffer.alloc(5)
  head.write(type, 0, 'latin1')
  head.writeInt32BE(body.length + 4, 1)
  return Buffer.concat([head, body])
}
function errorFields(body: Buffer): Map<string, string> {
  const out = new Map<string, string>()
  let i = 0
  while (i < body.length && body.readUInt8(i) !== 0) {
    const end = body.indexOf(0, i + 1)
    out.set(String.fromCharCode(body.readUInt8(i)), body.toString('utf8', i + 1, end))
    i = end + 1
  }
  return out
}
function rowColumns(body: Buffer): string[] {
  const n = body.readInt16BE(0)
  const cols: string[] = []
  let i = 2
  for (let c = 0; c < n; c++) {
    const end = body.indexOf(0, i)
    cols.push(body.toString('utf8', i, end))
    i = end + 1 + 18
  }
  return cols
}
function dataRow(body: Buffer): (string | null)[] {
  const n = body.readInt16BE(0)
  const row: (string | null)[] = []
  let i = 2
  for (let c = 0; c < n; c++) {
    const len = body.readInt32BE(i)
    i += 4
    row.push(len < 0 ? null : body.toString('utf8', i, i + len))
    if (len > 0) i += len
  }
  return row
}

export class PgConn {
  readonly #sock: Socket
  #buf: Buffer = Buffer.alloc(0)
  readonly #queue: Msg[] = []
  #waiter: ((m: Msg | Error) => void) | null = null
  #dead: Error | null = null
  #chain: Promise<unknown> = Promise.resolve()
  readonly #closed: Promise<void>
  private constructor(sock: Socket) {
    this.#sock = sock
    this.#closed = new Promise<void>((resolve) => { sock.once('close', () => { resolve() }) })
    sock.on('data', (chunk: Buffer) => { this.#onData(chunk) })
    sock.on('error', (e) => { this.#fail(e) })
    sock.on('close', () => { this.#fail(new Error('pg-wire: connection closed')) })
  }
  static async connect(t: PgTarget): Promise<PgConn> {
    const sock = createConnection(join(t.socketDir, `.s.PGSQL.${t.port}`))
    await new Promise<void>((resolve, reject) => { sock.once('connect', resolve); sock.once('error', reject) })
    const conn = new PgConn(sock)
    const params = Buffer.concat([cstr('user'), cstr(t.user ?? 'postgres'), cstr('database'), cstr(t.database), Buffer.from([0])])
    const head = Buffer.alloc(8)
    head.writeInt32BE(params.length + 8, 0)
    head.writeInt32BE(196608, 4)
    sock.write(Buffer.concat([head, params]))
    try { await conn.#collect() } catch (e) { sock.destroy(); throw e }
    return conn
  }
  #onData(chunk: Buffer): void {
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk
    while (this.#buf.length >= 5) {
      const len = this.#buf.readInt32BE(1)
      if (this.#buf.length < len + 1) break
      const msg = { type: String.fromCharCode(this.#buf.readUInt8(0)), body: this.#buf.subarray(5, len + 1) }
      this.#buf = this.#buf.subarray(len + 1)
      const w = this.#waiter
      if (w) { this.#waiter = null; w(msg) } else this.#queue.push(msg)
    }
  }
  #fail(e: Error): void {
    if (!this.#dead) this.#dead = e
    const w = this.#waiter
    if (w) { this.#waiter = null; w(e) }
  }
  #read(): Promise<Msg> {
    const m = this.#queue.shift()
    if (m) return Promise.resolve(m)
    const dead = this.#dead
    if (dead) return Promise.reject(dead)
    return new Promise<Msg>((resolve, reject) => { this.#waiter = (x) => { if (x instanceof Error) reject(x); else resolve(x) } })
  }
  /** Reads messages up to ReadyForQuery; throws the first ErrorResponse only after the server is ready again. */
  async #collect(): Promise<PgResult> {
    let columns: string[] = []
    let rows: (string | null)[][] = []
    let command = ''
    let error: PgError | null = null
    const step = async (count: number): Promise<PgResult> => {
      if (count > 200_000) throw new Error('pg-wire: exceeded 200,000 messages without ReadyForQuery')
      const m = await this.#read().catch((e: unknown) => { throw error ?? e })
      if (m.type === 'T') { columns = rowColumns(m.body); rows = [] }
      else if (m.type === 'D') rows.push(dataRow(m.body))
      else if (m.type === 'C') command = m.body.toString('utf8', 0, m.body.length - 1)
      else if (m.type === 'E') error ??= new PgError(errorFields(m.body))
      else if (m.type === 'R' && m.body.readInt32BE(0) !== 0) throw new Error(`pg-wire: auth method ${m.body.readInt32BE(0)} unsupported (trust only)`)
      else if (m.type === 'Z') {
        if (error) throw error
        return { columns, rows, command, txStatus: m.body.toString('latin1', 0, 1) }
      }
      return step(count + 1)
    }
    return step(0)
  }
  #run<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.#chain.then(fn)
    this.#chain = p.catch((err: unknown) => err)
    return p
  }
  /** Simple-query protocol (may hold several statements). Returns the rows of the last result set. */
  query(sql: string): Promise<PgResult> {
    return this.#run(() => { this.#sock.write(frame('Q', cstr(sql))); return this.#collect() })
  }
  /** Extended-protocol parameterized query ($1..$n as nullable text parameters). */
  queryParams(sql: string, params: readonly (string | null)[]): Promise<PgResult> {
    return this.#run(() => {
      const parse = Buffer.concat([cstr(''), cstr(sql), Buffer.from([0, 0])])
      const paramCount = Buffer.alloc(2)
      paramCount.writeInt16BE(params.length, 0)
      const encodedParams = params.flatMap((p) => {
        const len = Buffer.alloc(4)
        if (p === null) { len.writeInt32BE(-1, 0); return [len] }
        const buf = Buffer.from(p, 'utf8')
        len.writeInt32BE(buf.length, 0)
        return [len, buf]
      })
      const bind = Buffer.concat([cstr(''), cstr(''), Buffer.from([0, 0]), paramCount, ...encodedParams, Buffer.from([0, 0])])
      const desc = Buffer.concat([Buffer.from('P'), cstr('')])
      const exec = Buffer.concat([cstr(''), Buffer.alloc(4)])
      this.#sock.write(Buffer.concat([frame('P', parse), frame('B', bind), frame('D', desc), frame('E', exec), frame('S', Buffer.alloc(0))]))
      return this.#collect()
    })
  }
  /** Extended-protocol query returning column-keyed row objects. */
  async queryObjects(sql: string, params: readonly (string | null)[] = []): Promise<Readonly<Record<string, string | null>>[]> {
    const res = await this.queryParams(sql, params)
    return res.rows.map((vals) => {
      const row: Record<string, string | null> = {}
      for (let i = 0; i < vals.length; i++) row[res.columns[i] ?? `col${i}`] = vals[i] ?? null
      return row
    })
  }
  /** Extended-protocol Parse + Describe of ONE statement: resolved and typed, never executed; multi-statement text is rejected. */
  prepare(sql: string): Promise<PgResult> {
    return this.#run(() => {
      const parse = Buffer.concat([cstr(''), cstr(sql), Buffer.from([0, 0])])
      this.#sock.write(Buffer.concat([frame('P', parse), frame('D', Buffer.concat([Buffer.from('S'), cstr('')])), frame('S', Buffer.alloc(0))]))
      return this.#collect()
    })
  }
  async close(): Promise<void> {
    if (!this.#dead) this.#sock.end(frame('X', Buffer.alloc(0)))
    await this.#closed
  }
}

export const quoteIdent = (s: string): string => {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(s)) throw new Error(`pg-wire: "${s}" is not a plain lower-case identifier`)
  return `"${s}"`
}

let cachedBin: string | null = null
const majorOf = (dir: string): number => {
  const r = spawnSync(join(dir, 'pg_ctl'), ['--version'], { encoding: 'utf8' })
  return Number(/\(PostgreSQL\) (\d+)/.exec(r.stdout ?? '')?.[1] ?? 0)
}
/** PG16 bin dir: $PG_BIN, mise installs dir, Homebrew/apt/yum layouts, then $PATH. Version-checked, cached. */
export function findPgBin(env: NodeJS.ProcessEnv = process.env): string {
  if (cachedBin) return cachedBin
  const dirs: string[] = []
  const fromEnv = env['PG_BIN']
  if (fromEnv) dirs.push(fromEnv)
  const miseDir = join(homedir(), '.local/share/mise/installs/postgres')
  if (existsSync(miseDir)) {
    for (const v of readdirSync(miseDir).filter((d) => /^16(\.|$)/.test(d)).toSorted().toReversed()) dirs.push(join(miseDir, v, 'bin'))
  }
  dirs.push('/opt/homebrew/opt/postgresql@16/bin', '/usr/local/opt/postgresql@16/bin', '/usr/lib/postgresql/16/bin', '/usr/pgsql-16/bin')
  for (const d of (env['PATH'] ?? '').split(delimiter)) if (d) dirs.push(d)
  const hit = dirs.find((d) => existsSync(join(d, 'pg_ctl')) && existsSync(join(d, 'initdb')) && majorOf(d) === 16)
  if (!hit) throw new Error('pg-wire: no PostgreSQL 16 found (set PG_BIN, or install postgres@16.16 via mise/Homebrew)')
  cachedBin = hit
  return hit
}
