// pg-pool-daemon: ONE warm PG16 postmaster per state dir, shared by every test worker over a unix socket (NDJSON).
//   templates  tpl_<name>_<sha12>, rebuilt only when the migrations' schemaSha changes; stamp-<name>.sha256 is rewritten
//   ring       `ringSize` pre-made clones per template (CREATE DATABASE .. STRATEGY = FILE_COPY on tmpfs, else WAL_LOG)
//   savepoint  long-lived worker DBs; on release every backend is ended, then Δxact_commit − Δsessions (each session
//              start commits once) must be 0, else the DB is dropped and re-cloned: a COMMIT that escaped the
//              savepoint can never reach the next lease, even when the caller swears `dirty: false`
//   cluster    Tier-C: `cp -a` of a stopped, migrated PGDATA snapshot + its own postmaster, at most `maxClusters` alive
// Idle for `idleMs` with no lease out: shuts down. SIGTERM/SIGINT/`shutdown`: stops every postmaster, deletes PGDATA.
import { execFile, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { encode, lineSplitter, parseReq, schemaManifest, sockFile, stampFile } from './pg-pool-protocol.ts'
import type { HealthInfo, LeaseInfo, PoolReq, PoolRes, ReleaseInfo } from './pg-pool-protocol.ts'
import { PgConn, findPgBin, quoteIdent as q } from './pg-wire.ts'
import { resolveNativeBinary } from '../host/native-bin.api.ts'
import { isRecord, parseJson, writeFileWhole } from '../contract/contract.api.ts'
const run = promisify(execFile)
const PORT = 5432
const PG_FLAGS: Readonly<Record<string, string>> = {
  fsync: 'off', synchronous_commit: 'off', full_page_writes: 'off', jit: 'off', autovacuum: 'off', wal_level: 'minimal',
  max_wal_senders: '0', shared_buffers: '64MB', work_mem: '4MB', max_connections: '64', listen_addresses: "''",
}
export interface DaemonOptions {
  readonly useNativeProxy?: boolean
  readonly nativeBinary?: string
  readonly stateDir: string; readonly pgBin: string; readonly idleMs: number; readonly ringSize: number; readonly maxClusters: number
}
function proxyBin(o: DaemonOptions): string | null {
  return resolveNativeBinary('siso-pg-proxy', { binary: o.nativeBinary })
}

async function cloneDir(o: DaemonOptions, src: string, dest: string): Promise<void> {
  const bin = proxyBin(o)
  if (!bin) { await run('cp', ['-a', src, dest]); return }
  const result = await run(bin, ['clone-dir', src, dest], { timeout: 300_000 })
  const data = parseJson(result.stdout)
  const positive = (n: unknown): boolean => typeof n === 'number' && Number.isSafeInteger(n) && n > 0
  if (!isRecord(data) || !['clonefile', 'reflink', 'copy'].some((mode) => mode === data['mode'])
    || !positive(data['files']) || !positive(data['bytes']) || !existsSync(join(dest, 'PG_VERSION'))
    || typeof data['elapsed_ms'] !== 'number' || !Number.isFinite(data['elapsed_ms']) || data['elapsed_ms'] < 0) {
    throw new Error('invalid siso-pg-proxy clone-dir report')
  }
}

const LOOPBACK = '127.0.0.1'
function bridge(a: Socket, b: Socket): void {
  const close = (): void => { a.destroy(); b.destroy() }
  a.on('error', close).on('close', close)
  b.on('error', close).on('close', close)
  a.pipe(b).pipe(a)
}

async function resetSlot(port: number): Promise<void> {
  const s = createConnection(port, LOOPBACK)
  try {
    await new Promise<void>((ok, fail) => {
      const bad = (): void => { fail(new Error('siso-pg-proxy RESET failed')) }
      s.setTimeout(5000, bad).once('error', fail).once('close', bad)
      s.on('data', lineSplitter((line) => { if (/^OK \d+$/.test(line)) ok(); else bad() }))
      s.write('RESET\n')
    })
  } finally { s.destroy() }
}

interface ProxySlot {
  open(id: string): Promise<string>
  reset(): Promise<void>
  close(): void
}

// The postmaster and PgConn both use Unix sockets. Expose a one-connection upstream only during startup,
// and give every lease its own Unix listener so an old lease cannot reconnect to a recycled slot.
async function startSlot(bin: string, root: string, database: string): Promise<ProxySlot> {
  let backend: Socket | undefined
  const upstream = createServer((sock) => {
    upstream.close()
    backend = sock
    bridge(sock, createConnection(join(root, `.s.PGSQL.${PORT}`)))
  })
  await new Promise<void>((ok, fail) => { upstream.once('error', fail).listen(0, LOOPBACK, ok) })
  const addr = upstream.address()
  if (!addr || typeof addr === 'string') throw new Error('missing proxy upstream port')
  const child = spawn(bin, ['serve', '--upstream', `${LOOPBACK}:${addr.port}`, '--listen', `${LOOPBACK}:0`, '--control', `${LOOPBACK}:0`,
    '--db', database, '--user', 'postgres'], { stdio: ['ignore', 'pipe', 'ignore'] })
  const clients = new Set<Socket>()
  let listener: Server | undefined, dir = '', closed = false
  const detach = (): void => {
    if (listener?.listening) listener.close()
    for (const sock of clients) sock.destroy()
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = ''
  }
  const close = (): void => {
    if (closed) return
    closed = true
    if (upstream.listening) upstream.close()
    backend?.destroy()
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    detach()
  }
  child.once('exit', close)
  try {
    const ports = await new Promise<number[]>((ok, fail) => {
      const bad = (): void => { fail(new Error('invalid siso-pg-proxy READY')) }
      const timeout = setTimeout(bad, 10_000)
      child.once('error', fail)
      child.stdout.once('close', () => { clearTimeout(timeout); bad() })
      child.stdout.on('data', lineSplitter((line) => {
        clearTimeout(timeout)
        const match = /^READY 127\.0\.0\.1:(\d+) 127\.0\.0\.1:(\d+)$/.exec(line)
        if (!match) bad()
        else ok(match.slice(1).map(Number))
      }))
    })
    const [port = 0, control = 0] = ports
    if (port === control || ports.some((n) => n < 1 || n > 65535)) throw new Error('invalid siso-pg-proxy ports')
    const healthy = (): void => { if (closed || !backend || backend.destroyed) throw new Error('siso-pg-proxy lost backend') }
    return {
      close,
      async open(id) {
        healthy()
        dir = join(root, id)
        mkdirSync(dir, { mode: 0o700 })
        const server = createServer((sock) => {
          clients.add(sock)
          sock.once('close', () => clients.delete(sock))
          bridge(sock, createConnection(port, LOOPBACK))
        })
        listener = server
        await new Promise<void>((ok, fail) => { server.once('error', fail).listen(join(dir, `.s.PGSQL.${PORT}`), ok) })
        healthy()
        return dir
      },
      async reset() {
        healthy()
        if (clients.size) throw new Error('siso-pg-proxy client still connected')
        detach()
        await resetSlot(control)
        healthy()
      },
    }
  } catch (e) { close(); throw e }
}

// ---- postmaster plumbing --------------------------------------------------------------------------------------------
export async function initCluster(bin: string, dataDir: string): Promise<void> {
  await run(join(bin, 'initdb'), ['-D', dataDir, '-A', 'trust', '-U', 'postgres', '--no-sync', '-E', 'UTF8', '--locale=C', '--no-instructions'])
  const flags = Object.entries(PG_FLAGS).map(([k, v]) => `${k} = ${v}`).join('\n')
  appendFileSync(join(dataDir, 'postgresql.conf'), `\n# pg-pool\n${flags}\ninclude_if_exists = 'instance.conf'\n`)
}
/** Port + socket dir live in PGDATA, so a bare `pg_ctl -D <dataDir> start` (crash-restart tests) comes back identical. */
export const setInstance = (dataDir: string, socketDir: string, port: number): void =>
  writeFileSync(join(dataDir, 'instance.conf'), `port = ${port}\nunix_socket_directories = '${socketDir.replaceAll("'", "''")}'\n`)
export const pgCtl = (bin: string, dataDir: string, ...args: string[]): Promise<unknown> =>
  run(join(bin, 'pg_ctl'), ['-D', dataDir, '-w', '-t', '60', '-l', join(dataDir, 'server.log'), ...args], { env: { ...process.env, LC_ALL: 'C' } })
/** Seconds a shutdown gives the primary's fast stop before it falls back to an immediate one. */
const FAST_STOP_S = 2
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
function onTmpfs(path: string): boolean {
  if (process.platform !== 'linux') return false
  const real = realpathSync(path)
  let best = '', type = ''
  for (const [, mnt = '', fs = ''] of readFileSync('/proc/mounts', 'utf8').split('\n').map((l) => l.split(' '))) {
    const under = real === mnt || real.startsWith(mnt.endsWith('/') ? mnt : `${mnt}/`)
    if (under && mnt.length >= best.length) { best = mnt; type = fs }
  }
  return type === 'tmpfs'
}
class Semaphore {
  #free: number
  readonly #queue: (() => void)[] = []
  constructor(n: number) { this.#free = n }
  get waiting(): number { return this.#queue.length }
  acquire(): Promise<void> {
    if (this.#free > 0) { this.#free--; return Promise.resolve() }
    return new Promise<void>((r) => { this.#queue.push(r) })
  }
  release(): void { const next = this.#queue.shift(); if (next) next(); else this.#free++ }
}
type LeaseReq = Extract<PoolReq, { op: 'lease' }>
interface Worker { slot?: ProxySlot; readonly db: string; commits: number; sessions: number }
interface Waiter { readonly ok: (db: string) => void; readonly fail: (e: Error) => void }
interface Tpl {
  readonly name: string; readonly sha: string; readonly db: string
  readonly ready: string[]; readonly idle: Worker[]; readonly waiters: Waiter[]; filling: number; retired: boolean
}
interface Lease {
  readonly info: LeaseInfo; readonly owner: Socket; readonly tpl: Tpl | null; readonly worker: Worker | null; readonly clusterDir: string | null
}
export class PoolDaemon {
  readonly #o: DaemonOptions
  readonly #slots = new Map<string, ProxySlot>()
  readonly #pgDir: string
  readonly #admin: PgConn
  readonly #cloner: PgConn
  readonly #strategy: 'FILE_COPY' | 'WAL_LOG'
  readonly #tpls = new Map<string, Tpl>()
  readonly #builds = new Map<string, Promise<Tpl>>()
  readonly #snaps = new Map<string, Promise<string>>()
  readonly #leases = new Map<string, Lease>()
  readonly #sem: Semaphore
  readonly #started = Date.now()
  #server: Server | null = null
  #idle: NodeJS.Timeout | null = null
  #seq = 0
  #recycled = 0
  #buildCount = 0
  #stopping: Promise<void> | null = null
  #onStopped: () => void = () => undefined
  /** Resolves once stop() has removed every postmaster, PGDATA dir and the socket. */
  readonly stopped = new Promise<void>((r) => { this.#onStopped = r })
  private constructor(o: DaemonOptions, admin: PgConn, cloner: PgConn) {
    this.#o = o
    this.#pgDir = join(o.stateDir, 'pg')
    this.#admin = admin
    this.#cloner = cloner
    this.#strategy = onTmpfs(o.stateDir) ? 'FILE_COPY' : 'WAL_LOG'
    this.#sem = new Semaphore(o.maxClusters)
  }
  /** initdb once into pg/base (kept stopped for Tier-C snapshots), `cp -a` it to pg/primary, start, open 2 admin conns. */
  static async start(o: DaemonOptions): Promise<PoolDaemon> {
    const mode = o.useNativeProxy === undefined ? process.env['SISO_PG_PROXY_MODE'] ?? 'off' : o.useNativeProxy ? 'on' : 'off'
    if (!['auto', 'on', 'off'].includes(mode)) throw new Error('invalid SISO_PG_PROXY_MODE')
    const bin = proxyBin(o)
    if (mode === 'on' && !bin) throw new Error('siso-pg-proxy required')
    const pgDir = join(o.stateDir, 'pg')
    rmSync(pgDir, { recursive: true, force: true })
    mkdirSync(pgDir, { recursive: true })
    await initCluster(o.pgBin, join(pgDir, 'base'))
    await cloneDir(o, join(pgDir, 'base'), join(pgDir, 'primary'))
    setInstance(join(pgDir, 'primary'), pgDir, PORT)
    await pgCtl(o.pgBin, join(pgDir, 'primary'), 'start')
    const target = { socketDir: pgDir, port: PORT, database: 'postgres' }
    const admin = await PgConn.connect(target)
    await admin.query('SET stats_fetch_consistency = none')
    return new PoolDaemon({ ...o, useNativeProxy: mode !== 'off' && bin !== null }, admin, await PgConn.connect(target))
  }
  get pgPid(): number { return Number(readFileSync(join(this.#pgDir, 'primary', 'postmaster.pid'), 'utf8').split('\n')[0]) }
  #log(msg: string): void { process.stderr.write(`[pg-pool ${new Date().toISOString()}] ${msg}\n`) }
  async listen(): Promise<void> {
    const path = sockFile(this.#o.stateDir)
    if (existsSync(path)) {
      const live = await new Promise<boolean>((r) => { const s = createConnection(path, () => { s.destroy(); r(true) }); s.on('error', () => { r(false) }) })
      if (live) throw new Error(`pg-pool: a daemon already serves ${path}`)
      rmSync(path, { force: true })
    }
    const server = createServer((sock) => {
      sock.on('data', lineSplitter((line) => { void this.#onLine(line, sock) }))
      sock.on('error', () => undefined)
      sock.on('close', () => { this.#orphaned(sock) })
    })
    // Written before the socket accepts: a client that has connected can always read it (stop() removes it).
    writeFileSync(join(this.#o.stateDir, 'daemon.json'), JSON.stringify({ pid: process.pid, pgPid: this.pgPid }))
    await new Promise<void>((r, j) => { server.once('error', j); server.listen(path, r) })
    this.#server = server
    this.#touch()
    this.#log(`ready pid=${process.pid} pg=${this.pgPid} strategy=${this.#strategy} ring=${this.#o.ringSize}`)
  }
  async #onLine(line: string, sock: Socket): Promise<void> {
    this.#touch()
    let req: PoolReq | null = null
    let res: PoolRes
    try {
      req = parseReq(line)
      res = await this.#handle(req, sock)
    } catch (e) {
      res = { id: req?.id ?? -1, ok: false, error: e instanceof Error ? e.message : String(e) }
    }
    if (!sock.destroyed) sock.write(encode(res), () => { if (req?.op === 'shutdown') void this.stop('shutdown request') })
    else if (req?.op === 'shutdown') void this.stop('shutdown request')
  }
  async #handle(req: PoolReq, owner: Socket): Promise<PoolRes> {
    switch (req.op) {
      case 'lease': return { id: req.id, ok: true, op: 'lease', lease: await this.#lease(req, owner) }
      case 'release': return { id: req.id, ok: true, op: 'release', release: await this.#release(req.leaseId, req.dirty) }
      case 'health': return { id: req.id, ok: true, op: 'health', health: this.health() }
      case 'shutdown': return { id: req.id, ok: true, op: 'shutdown' }
      default: { const bad: never = req; throw new Error(`pg-pool: unexpected op ${String(bad)}`) }
    }
  }
  health(): HealthInfo {
    const templates = [...this.#tpls.values()].map((t) => ({ name: t.name, schemaSha: t.sha, ready: t.ready.length, idle: t.idle.length }))
    const clusters = [...this.#leases.values()].filter((l) => l.clusterDir !== null).length
    return {
      pid: process.pid, pgPid: this.pgPid, socketDir: this.#pgDir, port: PORT, uptimeMs: Date.now() - this.#started, templates,
      leases: this.#leases.size, clusters, clusterWaiters: this.#sem.waiting, recycled: this.#recycled, builds: this.#buildCount,
    }
  }
  // ---- templates + lookahead ring ---------------------------------------------------------------------------------
  #template(name: string, dir: string, sha: string): Promise<Tpl> {
    const cur = this.#tpls.get(name)
    if (cur && cur.sha === sha) return Promise.resolve(cur)
    const key = `${name}:${sha}`
    const pending = this.#builds.get(key)
    if (pending) return pending
    const b = this.#build(name, dir, sha).finally(() => { this.#builds.delete(key) })
    this.#builds.set(key, b)
    return b
  }
  async #migrate(conn: PgConn, dir: string, sha: string): Promise<void> {
    const m = schemaManifest(dir)
    if (m.schemaSha !== sha) throw new Error(`pg-pool: ${dir} changed mid-lease (client ${sha.slice(0, 12)}, now ${m.schemaSha.slice(0, 12)}); retry`)
    const applyNext = async (idx: number): Promise<void> => {
      const f = m.files[idx]
      if (!f) return
      try { await conn.query(readFileSync(join(dir, f.file), 'utf8')) } catch (e) {
        throw new Error(`pg-pool: migration ${f.file} failed: ${e instanceof Error ? e.message : String(e)}`, { cause: e })
      }
      return applyNext(idx + 1)
    }
    await applyNext(0)
  }
  async #build(name: string, dir: string, sha: string): Promise<Tpl> {
    const t0 = performance.now()
    const db = `tpl_${name}_${sha.slice(0, 12)}`
    await this.#cloner.query(`DROP DATABASE IF EXISTS ${q(db)} WITH (FORCE)`)
    await this.#cloner.query(`CREATE DATABASE ${q(db)} TEMPLATE template0`)
    const conn = await PgConn.connect({ socketDir: this.#pgDir, port: PORT, database: db })
    try { await this.#migrate(conn, dir, sha) } finally { await conn.close() }
    await this.#cloner.query(`ALTER DATABASE ${q(db)} WITH ALLOW_CONNECTIONS false IS_TEMPLATE true`)
    const tpl: Tpl = { name, sha, db, ready: [], idle: [], waiters: [], filling: 0, retired: false }
    const old = this.#tpls.get(name)
    this.#tpls.set(name, tpl)
    if (old) this.#retire(old)
    const stamp = stampFile(this.#o.stateDir, name)
    writeFileWhole(stamp, sha)
    this.#buildCount++
    this.#log(`template ${db} built in ${(performance.now() - t0).toFixed(1)} ms`)
    this.#refill(tpl)
    return tpl
  }
  #retire(t: Tpl): void {
    t.retired = true
    for (const db of [...t.ready.splice(0), ...t.idle.splice(0).map((w) => w.db), t.db]) void this.#drop(db)
  }
  async #drop(db: string): Promise<void> {
    this.#slots.get(db)?.close()
    this.#slots.delete(db)
    try {
      await this.#cloner.query(`DROP DATABASE IF EXISTS ${q(db)} WITH (FORCE)`)
    } catch (e: unknown) {
      if (!this.#stopping) this.#log(`drop ${db}: ${String(e)}`)
    }
  }
  async #cloneIntoRing(t: Tpl, db: string): Promise<void> {
    try {
      await this.#cloner.query(`CREATE DATABASE ${q(db)} TEMPLATE ${q(t.db)} STRATEGY = ${this.#strategy}`)
      t.filling--
      const w = t.waiters.shift()
      if (w) w.ok(db)
      else if (t.retired || this.#stopping) void this.#drop(db)
      else t.ready.push(db)
      this.#refill(t)
    } catch (e: unknown) {
      t.filling--
      const err = e instanceof Error ? e : new Error(String(e))
      for (const w of t.waiters.splice(0)) w.fail(err)
      if (!this.#stopping) this.#log(`clone ${db} failed: ${err.message}`)
    }
  }
  #refill(t: Tpl): void {
    while (!t.retired && !this.#stopping && t.ready.length + t.filling < this.#o.ringSize + t.waiters.length) {
      t.filling++
      const db = `${t.db.replace(/^tpl_/, 'p_')}_${++this.#seq}`
      void this.#cloneIntoRing(t, db)
    }
  }
  #fresh(t: Tpl): Promise<string> {
    const db = t.ready.shift()
    const p = db !== undefined ? Promise.resolve(db) : new Promise<string>((ok, fail) => { t.waiters.push({ ok, fail }) })
    this.#refill(t)
    return p
  }
  // ---- lease / release --------------------------------------------------------------------------------------------
  async #lease(req: LeaseReq, owner: Socket): Promise<LeaseInfo> {
    if (!/^[a-z][a-z0-9_]{0,23}$/.test(req.template)) throw new Error(`pg-pool: template "${req.template}" must match [a-z][a-z0-9_]{0,23}`)
    const leaseId = `L${++this.#seq}`
    const base = { leaseId, tier: req.tier, template: req.template, schemaSha: req.schemaSha, user: 'postgres', pgBin: this.#o.pgBin }
    if (req.tier === 'cluster') return this.#leaseCluster(req, base, owner)
    const tpl = await this.#template(req.template, req.migrationsDir, req.schemaSha)
    const worker = req.tier === 'savepoint' ? tpl.idle.pop() ?? { db: await this.#fresh(tpl), commits: 0, sessions: 0 } : null
    const database = worker ? worker.db : await this.#fresh(tpl)
    let socketDir = this.#pgDir
    if (worker && this.#o.useNativeProxy) {
      try {
        if (!worker.slot) {
          const bin = proxyBin(this.#o)
          if (!bin) throw new Error('siso-pg-proxy disappeared')
          worker.slot = await startSlot(bin, this.#pgDir, database)
          this.#slots.set(database, worker.slot)
        }
        socketDir = await worker.slot.open(leaseId)
        if (owner.destroyed || this.#stopping) throw new Error('pg-pool: lease cancelled')
      } catch (e) { await this.#drop(database); throw e }
    }
    const info: LeaseInfo = { ...base, socketDir, port: PORT, database, dataDir: null }
    this.#leases.set(leaseId, { info, owner, tpl, worker, clusterDir: null })
    return info
  }
  /** Ends every backend on `db`, then waits for the ProcArray to empty (RENAME refuses while anyone is attached). */
  async #quiesce(db: string): Promise<void> {
    const r = await this.#admin.queryParams('SELECT pid, pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [db])
    const pids = r.rows.map((row) => Number(row[0]))
    if (pids.some(alive)) {
      await new Promise<void>((finish) => {
        const done = (): void => { clearInterval(iv); clearTimeout(tm); finish() }
        const tm = setTimeout(done, 5_000)
        const iv = setInterval(() => { if (!pids.some(alive)) done() }, 2)
      })
    }
    await this.#admin.query(`ALTER DATABASE ${q(db)} RENAME TO ${q(`${db}_q`)}; ALTER DATABASE ${q(`${db}_q`)} RENAME TO ${q(db)}`)
  }
  async #replenishIdle(tpl: Tpl): Promise<void> {
    try {
      const db = await this.#fresh(tpl)
      tpl.idle.push({ db, commits: 0, sessions: 0 })
    } catch (e: unknown) {
      if (!this.#stopping) this.#log(`replenish ${tpl.name}: ${String(e)}`)
    }
  }
  async #release(leaseId: string, dirty: boolean): Promise<ReleaseInfo> {
    const l = this.#leases.get(leaseId)
    if (!l) throw new Error(`pg-pool: unknown lease ${leaseId}`)
    this.#leases.delete(leaseId)
    if (l.clusterDir) {
      await this.#stopCluster(l.clusterDir)
      this.#sem.release()
      return { recycled: true, reason: 'cluster destroyed' }
    }
    const { tpl, worker } = l
    if (!tpl || !worker) { void this.#drop(l.info.database); return { recycled: true, reason: 'clone dropped' } }
    if (worker.slot) {
      let reason = dirty ? 'caller marked dirty' : 'schema changed'
      if (!dirty && !tpl.retired) {
        try {
          await worker.slot.reset()
          if (!tpl.retired && !this.#stopping) {
            tpl.idle.push(worker)
            return { recycled: false, reason: 'clean' }
          }
        } catch { reason = 'proxy poisoned' }
      }
      this.#recycled++
      await this.#drop(worker.db)
      return { recycled: true, reason }
    }
    await this.#quiesce(worker.db)
    const r = await this.#admin.queryParams('SELECT xact_commit, sessions FROM pg_stat_database WHERE datname = $1', [worker.db])
    const commits = Number(r.rows[0]?.[0] ?? 0), sessions = Number(r.rows[0]?.[1] ?? 0)
    const leaked = commits - worker.commits - (sessions - worker.sessions)
    const stale = this.#tpls.get(tpl.name) !== tpl
    if (!dirty && leaked <= 0 && !stale) {
      worker.commits = commits
      worker.sessions = sessions
      tpl.idle.push(worker)
      return { recycled: false, reason: 'clean' }
    }
    this.#recycled++
    void this.#drop(worker.db)
    if (!stale) void this.#replenishIdle(tpl)
    const reason = dirty ? 'caller marked dirty' : stale ? 'schema changed' : `${leaked} committed transaction(s) escaped the savepoint`
    this.#log(`recycled ${worker.db}: ${reason}`)
    return { recycled: true, reason }
  }
  /** A worker that died without releasing: everything it held is treated as dirty. */
  #orphaned(sock: Socket): void {
    for (const [id, l] of this.#leases) if (l.owner === sock) void this.#release(id, true).catch((e: unknown) => { this.#log(String(e)) })
  }
  // ---- Tier-C: PGDATA snapshot clusters ---------------------------------------------------------------------------
  #snapshot(name: string, dir: string, sha: string): Promise<string> {
    const key = `${name}:${sha}`
    let p = this.#snaps.get(key)
    if (!p) {
      p = this.#buildSnapshot(name, dir, sha)
      p.catch(() => { this.#snaps.delete(key) })
      this.#snaps.set(key, p)
    }
    return p
  }
  async #buildSnapshot(name: string, dir: string, sha: string): Promise<string> {
    const snap = join(this.#pgDir, `snap_${name}_${sha.slice(0, 12)}`)
    const tmp = `${snap}.tmp`
    rmSync(tmp, { recursive: true, force: true })
    await cloneDir(this.#o, join(this.#pgDir, 'base'), tmp)
    setInstance(tmp, this.#pgDir, PORT + 1)
    await pgCtl(this.#o.pgBin, tmp, 'start')
    try {
      const admin = await PgConn.connect({ socketDir: this.#pgDir, port: PORT + 1, database: 'postgres' })
      try { await admin.query(`CREATE DATABASE ${q(name)}`) } finally { await admin.close() }
      const conn = await PgConn.connect({ socketDir: this.#pgDir, port: PORT + 1, database: name })
      try { await this.#migrate(conn, dir, sha) } finally { await conn.close() }
    } finally { await pgCtl(this.#o.pgBin, tmp, '-m', 'fast', 'stop') }
    rmSync(join(tmp, 'server.log'), { force: true })
    renameSync(tmp, snap)
    return snap
  }
  async #leaseCluster(req: LeaseReq, base: Omit<LeaseInfo, 'socketDir' | 'port' | 'database' | 'dataDir'>, owner: Socket): Promise<LeaseInfo> {
    const snap = await this.#snapshot(req.template, req.migrationsDir, req.schemaSha)
    await this.#sem.acquire()
    const n = ++this.#seq
    const clusterDir = join(this.#pgDir, `c${n}`)
    try {
      mkdirSync(clusterDir)
      const dataDir = join(clusterDir, 'data')
      await cloneDir(this.#o, snap, dataDir)
      const port = 6000 + (n % 2000)
      setInstance(dataDir, clusterDir, port)
      await pgCtl(this.#o.pgBin, dataDir, 'start')
      const info: LeaseInfo = { ...base, socketDir: clusterDir, port, database: req.template, dataDir }
      this.#leases.set(info.leaseId, { info, owner, tpl: null, worker: null, clusterDir })
      return info
    } catch (e) {
      await this.#stopCluster(clusterDir)
      this.#sem.release()
      throw e
    }
  }
  async #stopCluster(clusterDir: string): Promise<void> {
    const dataDir = join(clusterDir, 'data')
    if (existsSync(join(dataDir, 'postmaster.pid'))) {
      await pgCtl(this.#o.pgBin, dataDir, '-m', 'immediate', 'stop').catch((e: unknown) => { this.#log(`stop cluster ${clusterDir}: ${String(e)}`) })
    }
    rmSync(clusterDir, { recursive: true, force: true })
  }
  // ---- lifecycle --------------------------------------------------------------------------------------------------
  #touch(): void {
    if (this.#idle) clearTimeout(this.#idle)
    this.#idle = setTimeout(() => { if (this.#leases.size === 0) void this.stop('idle'); else this.#touch() }, this.#o.idleMs)
  }
  stop(reason: string): Promise<void> {
    this.#stopping ??= (async () => {
      this.#log(`stopping: ${reason}`)
      if (this.#idle) clearTimeout(this.#idle)
      this.#server?.close()
      for (const slot of this.#slots.values()) slot.close()
      this.#slots.clear()
      // No new ring clone starts, and nobody waits on one that never comes: retire every template, fail its waiters.
      const halt = new Error(`pg-pool: stopping (${reason})`)
      for (const t of this.#tpls.values()) {
        t.retired = true
        for (const w of t.waiters.splice(0)) w.fail(halt)
      }
      const clusterDirs = [...this.#leases.values()].map((l) => l.clusterDir).filter((d): d is string => d !== null)
      const stopNext = async (idx: number): Promise<void> => {
        const dir = clusterDirs[idx]
        if (!dir) return
        await this.#stopCluster(dir)
        return stopNext(idx + 1)
      }
      await stopNext(0)
      await Promise.allSettled([this.#admin.close(), this.#cloner.close()])
      // The primary is a disposable temp cluster: give a fast stop 2 s (an in-flight CREATE DATABASE can hold it far
      // longer), then stop it immediately. pg_ctl's last -t wins over pgCtl's default 60.
      const primary = join(this.#pgDir, 'primary')
      await pgCtl(this.#o.pgBin, primary, '-m', 'fast', '-t', String(FAST_STOP_S), 'stop')
        .catch(() => pgCtl(this.#o.pgBin, primary, '-m', 'immediate', 'stop'))
        .catch((e: unknown) => { this.#log(`stop primary: ${String(e)}`) })
      rmSync(this.#pgDir, { recursive: true, force: true })
      rmSync(sockFile(this.#o.stateDir), { force: true })
      rmSync(join(this.#o.stateDir, 'daemon.json'), { force: true })
      this.#onStopped()
    })()
    return this.#stopping
  }
}
async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    'state-dir': { type: 'string' }, 'idle-ms': { type: 'string' }, ring: { type: 'string' }, 'max-clusters': { type: 'string' },
  } })
  const fallbackTmp = process.env['SISO_PG_TMP'] ? join(process.env['SISO_PG_TMP'], `siso-pg-${process.pid}`) : undefined
  const stateDir = values['state-dir'] ?? fallbackTmp
  if (!stateDir) throw new Error('usage: pg-pool-daemon.ts --state-dir <dir> [--idle-ms 900000] [--ring 4] [--max-clusters 2]')
  const resolvedDir = resolve(stateDir)
  mkdirSync(resolvedDir, { recursive: true })
  const daemon = await PoolDaemon.start({
    stateDir: resolvedDir, pgBin: findPgBin(), idleMs: Number(values['idle-ms'] ?? 900_000),
    ringSize: Number(values.ring ?? 4), maxClusters: Number(values['max-clusters'] ?? 2),
  })
  const reap = (why: string, code: number): void => { void daemon.stop(why).finally(() => process.exit(code)) }
  process.on('SIGTERM', () => { reap('SIGTERM', 0) })
  process.on('SIGINT', () => { reap('SIGINT', 0) })
  process.on('uncaughtException', (e) => { process.stderr.write(`${e.stack ?? String(e)}\n`); reap('uncaught exception', 1) })
  try { await daemon.listen() } catch (e) { await daemon.stop('listen failed'); throw e }
  const sock = sockFile(resolvedDir)
  process.stdout.write(`${JSON.stringify({ socket: sock, env: { SISO_PG_POOL_DIR: resolvedDir, SISO_PG_POOL_SOCK: sock } })}\n`)
  await daemon.stopped
}
if (process.argv[1] !== undefined && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  void (async () => {
    try {
      await main()
      process.exit(0)
    } catch (e: unknown) {
      process.stderr.write(`pg-pool-daemon: ${e instanceof Error ? e.message : String(e)}\n`)
      process.exit(1)
    }
  })()
}
