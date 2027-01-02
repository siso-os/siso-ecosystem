// SPDX-License-Identifier: MIT
// Compare one HTTP exchange and its committed effects. Findings contain paths only.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { isRecord, parseJson } from '../../contract/contract.api.ts'
import { isLoopbackUrl } from './api-parity-gate.ts'
import { isOpaqueId, MONEY_KEY, type WireResponse } from './diff.ts'

export type TableSnapshot = Readonly<Record<string, readonly unknown[]>>
export interface OutboundCall { readonly method: string; readonly path: string; readonly body: unknown }
export interface Observation extends WireResponse {
  readonly before: TableSnapshot
  readonly after: TableSnapshot
  readonly calls: readonly OutboundCall[]
}
export interface OracleFinding {
  readonly category: 'status' | 'schema' | 'money' | 'value' | 'db'
  readonly path: string
}

const pointer = (key: string): string => key.replaceAll('~', '~0').replaceAll('/', '~1')
const money = (key: string): boolean => MONEY_KEY.test(key) ||
  /minor|cents|amount|total|price|currency|currencies|percent|pct|rate$|rates$|bps$|tax$|discount$|paid$|owed$/i.test(key)
const stamp = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d(?::?\d\d)?)?$/
const token = /^(?=.*\d)(?=.*[a-z])[\w+.~-]{24,}={0,2}$/i

// A seeded identifier common to both clones must still point at the same row.
function seedIds(v: unknown, ids = new Set<string>()): Set<string> {
  if (isOpaqueId(v)) ids.add(v)
  else if (Array.isArray(v) || isRecord(v)) {
    for (const item of Object.values(v)) seedIds(item, ids)
  }
  return ids
}

function normalized(value: unknown, exact: boolean, stable: ReadonlySet<string>): unknown {
  if (exact || typeof value !== 'string' || stable.has(value)) return value
  if (isOpaqueId(value)) return ['id']
  if (stamp.test(value) && Number.isFinite(Date.parse(value))) return ['time']
  if (token.test(value)) return ['token']
  return value
}

// Align only unique, shared identities. Keep every element, even for duplicate or regenerated IDs.
function align(a: readonly unknown[], b: readonly unknown[]): readonly unknown[] {
  if (a.length !== b.length || !isRecord(a[0])) return b
  const keys = ['id', 'key', 'code', ...Object.keys(a[0]).filter(k => /Id$|_id$/.test(k))]
  for (const key of keys) {
    const ids = (rows: readonly unknown[]) => rows.map(row => isRecord(row) ? row[key] : undefined)
    const left = ids(a), right = ids(b)
    const byId = new Map(right.map((id, i) => [id, b[i]]))
    if (byId.size === b.length && new Set(left).size === a.length &&
      left.every(id => (typeof id === 'number' || typeof id === 'string') && byId.has(id))) {
      return left.map(id => byId.get(id))
    }
  }
  return b
}

const kind = (v: unknown): string => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v

function compare(a: unknown, b: unknown, path: string, out: OracleFinding[], stable: ReadonlySet<string>, db = false, exact = false): void {
  if (Object.is(a, b)) return
  if (kind(a) !== kind(b)) {
    out.push({ category: db ? 'db' : 'schema', path })
  } else if (Array.isArray(a) && Array.isArray(b)) {
    const right = db ? b : align(a, b)
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      compare(a[i], right[i], `${path}/${i}`, out, stable, db, exact)
    }
  } else if (isRecord(a) && isRecord(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const child = `${path}/${pointer(key)}`
      if (!Object.hasOwn(a, key) || !Object.hasOwn(b, key)) out.push({ category: db ? 'db' : 'schema', path: child })
      else compare(a[key], b[key], child, out, stable, db, exact || money(key) || (db && key === 'path'))
    }
  } else if (JSON.stringify(normalized(a, exact, stable)) !== JSON.stringify(normalized(b, exact, stable))) {
    out.push({ category: db ? 'db' : exact ? 'money' : 'value', path })
  }
}

// Canonicalize recursively, preserving column names, types, duplicate rows and array order.
function canonical(v: unknown, exact: boolean, stable: ReadonlySet<string>): unknown {
  if (Array.isArray(v)) return ['array', ...v.map(item => canonical(item, exact, stable))]
  if (!isRecord(v)) return normalized(v, exact, stable)
  return Object.fromEntries(Object.keys(v).toSorted().map(k => [k, canonical(v[k], exact || money(k), stable)]))
}

export interface RowDelta { readonly added: readonly string[]; readonly removed: readonly string[]; readonly table: number }

/** Subtract raw multisets BEFORE masking volatile fields. A timestamp-only update is still a write. */
export function snapshotDelta(before: TableSnapshot, after: TableSnapshot, stable: ReadonlySet<string> = seedIds(before)): Map<string, RowDelta> {
  const changes = new Map<string, RowDelta>()
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const rows = new Map<string, { row: unknown; count: number }>()
    for (const [snapshot, sign] of [[before, -1], [after, 1]] as const) {
      if (!Object.hasOwn(snapshot, name)) continue
      for (const row of snapshot[name] ?? []) {
        const key = JSON.stringify(canonical(row, true, stable))
        rows.set(key, { row, count: (rows.get(key)?.count ?? 0) + sign })
      }
    }
    const added: string[] = [], removed: string[] = []
    for (const { row, count } of rows.values()) {
      if (!count) continue
      const value = JSON.stringify(canonical(row, false, stable))
      for (let n = 0; n < Math.abs(count); n++) (count > 0 ? added : removed).push(value)
    }
    const table = Number(Object.hasOwn(after, name)) - Number(Object.hasOwn(before, name))
    if (table || added.length || removed.length) changes.set(name, { added: added.toSorted(), removed: removed.toSorted(), table })
  }
  return changes
}

/** Paths use JSON Pointer escaping and baseline indices. Outbound calls are ordered side effects. */
export function compareObservations(a: Observation, b: Observation): OracleFinding[] {
  const out: OracleFinding[] = []
  if (a.status !== b.status) out.push({ category: 'status', path: '/status' })
  const stable = seedIds(a.before), rightIds = seedIds(b.before)
  for (const id of stable) if (!rightIds.has(id)) stable.delete(id)
  compare(a.body, b.body, '/body', out, stable)
  const left = snapshotDelta(a.before, a.after, stable), right = snapshotDelta(b.before, b.after, stable)
  for (const name of new Set([...left.keys(), ...right.keys()])) {
    if (JSON.stringify(left.get(name)) !== JSON.stringify(right.get(name))) {
      out.push({ category: 'db', path: `/tables/${pointer(name)}` })
    }
  }
  compare(a.calls, b.calls, '/outbound', out, stable, true)
  return out
}

export interface OutboundDouble { readonly url: string; readonly calls: readonly OutboundCall[] }

function decode(raw: string): unknown {
  try { return parseJson(raw) } catch { return raw }
}

/** Give each side its own double. The callback owns its lifetime, including failed boots. */
export async function withOutboundDouble<T>(run: (sink: OutboundDouble) => Promise<T>): Promise<T> {
  const calls: OutboundCall[] = []
  const server = createServer((req, res) => {
    void (async () => {
      try {
        const index = calls.length
        const method = req.method ?? '', path = req.url ?? ''
        calls.push({ method, path, body: null })
        calls[index] = { method, path, body: decode(await text(req)) }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
      } catch { res.destroy() }
    })()
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No loopback address')
    return await run({ url: `http://127.0.0.1:${address.port}`, calls })
  } finally {
    if (server.listening) {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    }
  }
}

export interface OracleSide {
  readonly url: string
  readonly outbound?: OutboundDouble
  snapshot(): TableSnapshot | Promise<TableSnapshot>
  /** Optional application-specific barrier for deferred writes and outbound work. */
  settle?(): Promise<void>
}
export interface OracleProbe { readonly path: string; readonly init?: RequestInit }

async function observe(side: OracleSide, probe: OracleProbe): Promise<Observation> {
  const url = new URL(probe.path, side.url)
  if (!isLoopbackUrl(url.href) || url.origin !== new URL(side.url).origin) throw new Error('Expected same-origin loopback probe')
  const before = structuredClone(await side.snapshot())
  const calls = side.outbound?.calls ?? [], offset = calls.length
  const response = await fetch(url, { ...probe.init, redirect: 'manual', signal: probe.init?.signal ?? AbortSignal.timeout(30_000) })
  const body = decode(await response.text())
  await side.settle?.()
  return { status: response.status, body, before, after: structuredClone(await side.snapshot()), calls: calls.slice(offset) }
}

/** Replay a single request against two independent servers. Supply a replayable body in init. */
export async function runPgDiffOracle(a: OracleSide, b: OracleSide, probe: OracleProbe): Promise<OracleFinding[]> {
  const left = await observe(a, probe)
  return compareObservations(left, await observe(b, probe))
}

type Child = ChildProcessWithoutNullStreams
const groups = new Set<number>(), dirs = new Set<string>()
export function leftovers(): { pids: number[]; dirs: string[] } {
  return { pids: [...groups], dirs: [...dirs] }
}

function killGroup(pid: number): void {
  try { process.kill(-pid, 'SIGKILL') }
  catch (error) { if (!isRecord(error) || error['code'] !== 'ESRCH') throw error }
}

function cleanup(): void {
  for (const pid of groups) killGroup(pid)
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
}
function terminate(signal: NodeJS.Signals): void {
  cleanup()
  process.kill(process.pid, signal)
}
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const

export interface OracleSandbox {
  readonly dir: string
  readonly start: (file: string, args: readonly string[], env?: NodeJS.ProcessEnv) => Child
}

/** POSIX only. Start foreground servers here so the entire group is owned even on partial boot. */
export async function withOracleSandbox<T>(run: (sandbox: OracleSandbox) => Promise<T>): Promise<T> {
  if (process.platform === 'win32') throw new Error('POSIX process groups required')
  const dir = mkdtempSync(join(tmpdir(), 'pg-diff-'))
  if (!dirs.size) {
    process.once('exit', cleanup)
    for (const signal of signals) process.once(signal, terminate)
  }
  dirs.add(dir)
  const children = new Set<Child>()
  function start(file: string, args: readonly string[], env: NodeJS.ProcessEnv = {}): Child {
    if (!dirs.has(dir)) throw new Error('Sandbox closed')
    const child = spawn(file, args, { detached: true, env: { PATH: process.env['PATH'], LC_ALL: 'C', TZ: 'UTC', ...env } })
    const pid = child.pid
    if (pid !== undefined) {
      children.add(child)
      groups.add(pid)
      child.once('exit', () => {
        killGroup(pid)
        groups.delete(pid)
        children.delete(child)
      })
    }
    return child
  }
  try { return await run({ dir, start }) }
  finally {
    for (const child of children) {
      const exit = once(child, 'exit')
      if (child.pid !== undefined) killGroup(child.pid)
      await exit
    }
    rmSync(dir, { recursive: true, force: true })
    dirs.delete(dir)
    if (!dirs.size) {
      process.off('exit', cleanup)
      for (const signal of signals) process.off(signal, terminate)
    }
  }
}

export interface OracleDatabase {
  readonly url: string
  sql(query: string): Promise<string>
  snapshot(): Promise<TableSnapshot>
}

// Quote both identifier components inside PostgreSQL. One consistent read across all user tables.
// ONLY visits each physical partition once. Preserve numeric precision by transporting column text.
const snapshotSql = String.raw`
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT format(
  'SELECT json_build_array(%L, coalesce(json_agg(json_object(ARRAY[%s]::text[], ARRAY[%s]::text[])),
    ''[]''::json)) FROM ONLY %I.%I AS t',
  format('%I.%I', n.nspname, c.relname),
  string_agg(format('%L', a.attname), ',' ORDER BY a.attnum) FILTER (WHERE a.attname IS NOT NULL),
  string_agg(format('t.%I::text', a.attname), ',' ORDER BY a.attnum) FILTER (WHERE a.attname IS NOT NULL),
  n.nspname, c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
WHERE c.relkind IN ('r', 'p') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
GROUP BY n.nspname, c.relname ORDER BY n.nspname, c.relname
\gexec
COMMIT;
`

function readTables(raw: string): TableSnapshot {
  const tables = new Map<string, unknown[]>()
  for (const line of raw.split('\n')) {
    if (!line) continue
    const entry = parseJson(line)
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !Array.isArray(entry[1])) throw new Error('Invalid table snapshot')
    tables.set(entry[0], entry[1])
  }
  return Object.fromEntries(tables)
}

async function execute(child: Child, input: string): Promise<string> {
  const timer = setTimeout(() => child.kill('SIGKILL'), 60_000)
  try {
    const done = once(child, 'close')
    child.stderr.resume()
    child.stdin.on('error', () => child.kill())
    child.stdin.end(input)
    const [[code], output] = await Promise.all([done, text(child.stdout)])
    if (code !== 0) throw new Error(`Database command failed (exit ${code})`)
    return output
  } finally { clearTimeout(timer) }
}

function ready(server: Child): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Database startup timed out')), 30_000)
    server.once('error', error => { clearTimeout(timer); reject(error) })
    server.once('exit', () => { clearTimeout(timer); reject(new Error('Database stopped during startup')) })
    server.stdout.resume()
    let tail = ''
    server.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      tail = (tail + chunk).slice(-4096)
      if (tail.includes('database system is ready to accept connections')) { clearTimeout(timer); resolve() }
    })
  })
}

/** Supply a PG16 bin directory and trusted psql seed script. Both clones share a private Unix socket. */
export function withPg16<T>(bin: string, seedSql: string, run: (a: OracleDatabase, b: OracleDatabase) => Promise<T>): Promise<T> {
  return withOracleSandbox(async ({ dir, start }) => {
    const data = join(dir, 'data')
    const command = (name: string, args: string[], input = '') => execute(start(join(bin, name), args), input)
    const version = await command('postgres', ['--version'])
    if (!/PostgreSQL\) 16\./.test(version)) throw new Error('PostgreSQL 16 required')
    await command('initdb', ['-D', data, '-U', 'oracle', '-E', 'UTF8', '--auth-local=trust', '--auth-host=reject', '--no-sync'])
    const server = start(join(bin, 'postgres'), ['-D', data, '-k', dir, '-h', '', '-F'])
    await ready(server)
    try {
      const database = (name: string): OracleDatabase => {
        const sql = (query: string) => command('psql', ['-XqAtw', '-v', 'ON_ERROR_STOP=1', '-h', dir, '-U', 'oracle', '-d', name], query)
        return {
          url: `postgresql://oracle@localhost/${name}?host=${encodeURIComponent(dir)}`,
          sql, snapshot: async () => readTables(await sql(snapshotSql)),
        }
      }
      const admin = database('postgres')
      await admin.sql('CREATE DATABASE seed;')
      await database('seed').sql(seedSql)
      await admin.sql('CREATE DATABASE a TEMPLATE seed; CREATE DATABASE b TEMPLATE seed;')
      return await run(database('a'), database('b'))
    } finally {
      if (server.exitCode === null && server.signalCode === null) {
        const exit = once(server, 'exit')
        server.kill('SIGINT')
        const timer = setTimeout(() => server.kill('SIGKILL'), 5000)
        try { await exit } finally { clearTimeout(timer) }
      }
    }
  })
}
