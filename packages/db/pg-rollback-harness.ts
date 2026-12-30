// pg-rollback-harness: PG16 test isolation (1 template DB, 1 clone per worker, per-test BEGIN/SAVEPOINT/ROLLBACK).
// User BEGIN/COMMIT/ROLLBACK is rewritten to nested savepoints so a COMMIT never leaks across tests.
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { RetryBudget, retry, withWideEvent, type RetryOptions, type WideEventRecord } from '../contract/reliability.api.ts'
import { reapPgMarkers, rememberPgMarker } from './pg-markers.ts'
import { stopWhenGone } from './stop-when-gone.ts'

export interface Conn { exec(sql: string): Promise<string> }
const IDENT = /^[a-z_][a-z0-9_]{0,40}$/
const ident = (s: string): string => {
  if (!IDENT.test(s)) throw new Error(`pg-rollback: "${s}" is not a plain lower-case identifier`)
  return `"${s}"`
}
export const workerDbName = (template: string, worker: number): string => {
  if (!Number.isInteger(worker) || worker < 0) throw new Error(`pg-rollback: worker must be a non-negative integer, got ${worker}`)
  return `${template}_w${worker}`
}
export const createWorkerDbSql = (template: string, worker: number): string =>
  `CREATE DATABASE ${ident(workerDbName(template, worker))} TEMPLATE ${ident(template)}`
export const dropWorkerDbSql = (template: string, worker: number): string =>
  `DROP DATABASE IF EXISTS ${ident(workerDbName(template, worker))}`

export type TxKind = 'begin' | 'commit' | 'rollback' | 'none'
const TX_ANY = /(^|;)\s*(begin|start\s+transaction|commit|end|rollback|abort)\b(?!\s+(prepared|to|and\s+chain))/i
export function classifyTx(sql: string): TxKind {
  const s = sql.trim().replace(/;+\s*$/, '').trim().toLowerCase()
  if (/^(begin|start\s+transaction)(\s+(work|transaction))?(\s+(isolation|read|deferrable|not).*)?$/.test(s)) return 'begin'
  if (/^(commit|end)(\s+(work|transaction))?$/.test(s)) return 'commit'
  if (/^(rollback|abort)(\s+(work|transaction))?$/.test(s)) return 'rollback'
  return 'none'
}
export class TxControlLeakError extends Error {}

export class TestScope {
  depth = 0; #open = false
  get open(): boolean { return this.#open }
  start(): string {
    if (this.#open) throw new Error('pg-rollback: a test scope is already open on this connection')
    this.#open = true
    return 'BEGIN; SET LOCAL synchronous_commit = off; SAVEPOINT tx_base'
  }
  rewrite(sql: string): string {
    if (!this.#open) throw new Error('pg-rollback: exec outside a test scope (use harness.test)')
    const kind = classifyTx(sql)
    if (kind === 'none') {
      if (TX_ANY.test(sql)) {
        throw new TxControlLeakError(`pg-rollback: transaction control hidden in a multi-statement string would escape the test scope: ${sql.slice(0, 80)}`)
      }
      return sql
    }
    if (kind === 'begin') return `SAVEPOINT tx_n${++this.depth}`
    if (this.depth === 0) return kind === 'commit' ? 'SELECT 1 /* COMMIT at depth 0 swallowed */' : 'ROLLBACK TO SAVEPOINT tx_base'
    const name = `tx_n${this.depth--}`
    return kind === 'commit' ? `RELEASE SAVEPOINT ${name}` : `ROLLBACK TO SAVEPOINT ${name}; RELEASE SAVEPOINT ${name}`
  }
  end(): string { this.#open = false; this.depth = 0; return 'ROLLBACK' }
}

export class RollbackHarness {
  readonly conn: Conn
  constructor(conn: Conn) { this.conn = conn }
  async test<T>(fn: (c: Conn) => Promise<T>): Promise<T> {
    const scope = new TestScope()
    await this.conn.exec(scope.start())
    const scoped: Conn = { exec: (sql) => this.conn.exec(scope.rewrite(sql)) }
    try { return await fn(scoped) } finally { await this.conn.exec(scope.end()) }
  }
}

export function findPgBin(env: NodeJS.ProcessEnv = process.env): string | null {
  const roots: string[] = env['PG_BIN'] ? [env['PG_BIN']] : []
  const mise = join(homedir(), '.local/share/mise/installs/postgres')
  if (existsSync(mise)) for (const v of readdirSync(mise).filter((d) => /^16(\.|$)/.test(d)).toSorted().toReversed()) roots.push(join(mise, v, 'bin'))
  roots.push('/opt/homebrew/opt/postgresql@16/bin', '/usr/local/opt/postgresql@16/bin', '/usr/lib/postgresql/16/bin', '/usr/pgsql-16/bin')
  roots.push(...(env['PATH'] ?? '').split(':').filter(Boolean))
  for (const r of roots) {
    const pg = join(r, 'pg_ctl')
    if (!existsSync(pg) || !existsSync(join(r, 'initdb')) || !existsSync(join(r, 'psql'))) continue
    const v = spawnSync(pg, ['--version'], { encoding: 'utf8' })
    if (v.status === 0 && /\) 16\./.test(v.stdout)) return r
  }
  return null
}

const PSQL_ANSWER_MS = 120_000
export class PsqlSession implements Conn {
  #p: ChildProcessWithoutNullStreams; #out = ''; #err = ''; #n = 0; #wake: (() => void) | null = null; #dead = false; readonly #answerMs: number
  private constructor(p: ChildProcessWithoutNullStreams, answerMs: number) {
    this.#p = p; this.#answerMs = answerMs
    p.stdout.on('data', (d: Buffer) => { this.#out += d.toString(); this.#wake?.() })
    p.stderr.on('data', (d: Buffer) => { this.#err += d.toString(); this.#wake?.() })
    p.on('close', () => { this.#dead = true; this.#wake?.() })
  }
  static spawn(cmd: string, args: readonly string[], answerMs = PSQL_ANSWER_MS): PsqlSession {
    return new PsqlSession(spawn(cmd, [...args], { stdio: 'pipe' }), answerMs)
  }
  static open(bin: string, socketDir: string, db: string, o: { readonly answerMs?: number; readonly port?: number; readonly user?: string } = {}): PsqlSession {
    const port = o.port === undefined ? [] : ['-p', String(o.port)]
    const args = ['-X', '-q', '-A', '-t', '-h', socketDir, ...port, '-U', o.user ?? 'postgres', '-d', db]
    return new PsqlSession(spawn(join(bin, 'psql'), args, { stdio: 'pipe' }), o.answerMs ?? PSQL_ANSWER_MS)
  }
  async exec(sql: string): Promise<string> {
    const mark = `__PSQL_DONE_${++this.#n}__`
    this.#p.stdin.write(`${sql.trim().replace(/;+$/, '')};\n\\echo ${mark}\n\\warn ${mark}\n`)
    await this.#answered(mark, sql)
    const out = this.#out.slice(0, this.#out.indexOf(mark)).trim(), err = this.#err.slice(0, this.#err.indexOf(mark))
    this.#out = this.#out.slice(this.#out.indexOf(mark) + mark.length)
    this.#err = this.#err.slice(this.#err.indexOf(mark) + mark.length)
    const bad = err.split('\n').find((l) => l.startsWith('ERROR:'))
    if (bad) throw new Error(`psql: ${bad}`)
    return out
  }
  #answered(mark: string, sql: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const settle = (error: Error | null): void => {
        clearInterval(poll); clearTimeout(deadline)
        if (this.#wake === check) this.#wake = null
        if (error) reject(error); else resolve()
      }
      const check = (): void => {
        if (this.#out.includes(mark) && this.#err.includes(mark)) settle(null)
        else if (this.#dead) settle(new Error(`psql exited before answering: ${this.#err.trim().slice(0, 200)}`))
      }
      const poll = setInterval(check, 25)
      const deadline = setTimeout(() => { settle(new Error(`psql did not answer within ${this.#answerMs} ms: ${sql.trim().slice(0, 80)}`)) }, this.#answerMs)
      this.#wake = check; check()
    })
  }
  close(): void { this.#p.stdin.end() }
}

const TEMPLATE_BUSY = /being accessed by other users/
export const CLONE_RETRY: RetryOptions = {
  budget: new RetryBudget(), maxAttempts: 10, baseMs: 50, capMs: 2_000, rng: Math.random,
  sleep: (ms) => new Promise<void>((r) => { setTimeout(r, ms) }),
  classify: (e) => (e instanceof Error && TEMPLATE_BUSY.test(e.message) ? 'error' : 'fatal'),
}
export async function cloneWorkerDb(
  admin: Conn, template: string, worker: number, o: RetryOptions = CLONE_RETRY, emit: (e: WideEventRecord) => void = () => undefined,
): Promise<void> {
  await withWideEvent('db.clone_worker', { now: () => performance.now(), emit }, async (ev) => {
    ev.set('template', template).set('worker', worker)
    await retry((attempt) => { ev.set('attempts', attempt + 1); return admin.exec(createWorkerDbSql(template, worker)) }, o)
  })
}

export class TempCluster {
  readonly dir: string; readonly socketDir: string; readonly bin: string; readonly port: number
  readonly #sessions: PsqlSession[] = []; readonly events: WideEventRecord[] = []
  constructor(bin: string, o: { readonly baseDir?: string; readonly port?: number } = {}) {
    this.bin = bin; this.port = o.port ?? 5432
    this.socketDir = mkdtempSync(join(o.baseDir ?? tmpdir(), 'tpg-'))
    this.dir = join(this.socketDir, 'data')
  }
  start(): void {
    const run = (cmd: string, args: string[]): void => {
      const r = spawnSync(join(this.bin, cmd), args, { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }) // macOS: no locale = multithreaded postmaster
      if (r.status !== 0) throw new Error(`${cmd} failed: ${r.stderr}${r.stdout}`)
    }
    reapPgMarkers()
    stopWhenGone(this.bin, this.dir, this.socketDir)
    run('initdb', ['-D', this.dir, '-A', 'trust', '-U', 'postgres', '--no-sync'])
    const opts = `-c listen_addresses='' -c unix_socket_directories=${this.socketDir} -c port=${this.port} `
      + '-c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_connections=40'
    run('pg_ctl', ['-D', this.dir, '-o', opts, '-w', '-l', join(this.socketDir, 'log'), 'start'])
    rememberPgMarker(this.dir)
  }
  open(db: string): PsqlSession { const s = PsqlSession.open(this.bin, this.socketDir, db, { port: this.port }); this.#sessions.push(s); return s }
  async cloneTemplate(admin: Conn, template: string, worker: number, o: RetryOptions = CLONE_RETRY): Promise<void> {
    await cloneWorkerDb(admin, template, worker, o, (e) => { this.events.push(e) })
  }
  stop(): void {
    for (const s of this.#sessions) s.close()
    spawnSync(join(this.bin, 'pg_ctl'), ['-D', this.dir, '-m', 'immediate', '-w', 'stop'], { encoding: 'utf8' })
    rmSync(this.socketDir, { recursive: true, force: true })
  }
}
