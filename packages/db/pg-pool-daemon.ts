// pg-pool-daemon: ONE warm PG16 postmaster per state dir, shared by every test worker over a unix socket (NDJSON).
//   templates  tpl_<name>_<sha12>, rebuilt only when the migrations' schemaSha changes; stamp-<name>.sha256 is rewritten
//   ring       `ringSize` pre-made clones per template (CREATE DATABASE .. STRATEGY = FILE_COPY on tmpfs, else WAL_LOG)
//   savepoint  long-lived worker DBs; on release every backend is ended, then Δxact_commit − Δsessions (each session
//              start commits once) must be 0, else the DB is dropped and re-cloned: a COMMIT that escaped the
//              savepoint can never reach the next lease, even when the caller swears `dirty: false`
//   cluster    Tier-C: `cp -a` of a stopped, migrated PGDATA snapshot + its own postmaster, at most `maxClusters` alive
// Idle for `idleMs`: --persist keeps stopped PGDATA and sealed templates for the next start. SIGTERM/SIGINT/`shutdown`: stops every postmaster, deletes PGDATA.
import { execFile, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { encode, lineSplitter, parseReq, schemaManifest, sockFile, stampFile } from './pg-pool-protocol.ts'
import type { HealthInfo, LeaseInfo, PoolReq, PoolRes, ReleaseInfo } from './pg-pool-protocol.ts'
import {
  captureSlotBaseline, cleanSlotStamp, prepareSlotTables, resetSlotContents, restoreRoleSettings, roleSettings, type SlotBaseline,
} from './pg-slot-recycle.ts'
import { PgConn, findPgBin, quoteIdent as q } from './pg-wire.ts'
import { cloneDir as cloneDirNative } from './pg-proxy-native.ts'
import { reapPgMarkers, rememberPgMarker } from './pg-markers.ts'
import { resolveNativeBinary } from '../host/native-bin.api.ts'
import { isPidAlive, mapBounded, takePidLock, writeFileWhole } from '../contract/contract.api.ts'
const run = promisify(execFile)
const PORT = 5432
const PG_FLAGS: Readonly<Record<string, string>> = {
  fsync: 'off', synchronous_commit: 'off', full_page_writes: 'off', jit: 'off', wal_level: 'minimal',
  max_wal_size: '1GB', min_wal_size: '80MB', // initdb counts these in segments, and ours are of 1 MB
  max_wal_senders: '0', shared_buffers: '64MB', work_mem: '4MB', max_connections: '64', listen_addresses: "''",
}
export interface DaemonOptions {
  readonly persist?: boolean
  readonly useNativeProxy?: boolean
  readonly nativeBinary?: string
  readonly stateDir: string; readonly pgBin: string; readonly idleMs: number; readonly ringSize: number; readonly maxClusters: number
}
export function proxyMode(env: NodeJS.ProcessEnv, override?: boolean): 'on' | 'off' | 'auto' {
  if (override !== undefined) return override ? 'on' : 'off'
  const mode = env['SISO_PG_PROXY_MODE'] ?? (env['SISO_PG_POOL_SOCK'] ? 'auto' : 'off')
  if (mode === 'auto' || mode === 'on' || mode === 'off') return mode
  throw new Error('invalid SISO_PG_PROXY_MODE')
}
function proxyBin(o: DaemonOptions): string | null {
  return resolveNativeBinary('siso-pg-proxy', { binary: o.nativeBinary })
}

/** Copy a stopped PGDATA. On Btrfs and XFS its files share their blocks until one is written; elsewhere, or with a `cp` that has no
 *  such flag, it is a plain copy, begun again from nothing. */
export async function copyData(src: string, dest: string, reflink = process.platform === 'linux'): Promise<void> {
  if (reflink) {
    try { await run('cp', ['-a', '--reflink=auto', src, dest]); return } catch { rmSync(dest, { recursive: true, force: true }) }
  }
  await run('cp', ['-a', src, dest])
}
async function cloneDir(o: DaemonOptions, src: string, dest: string): Promise<void> {
  // Directory cloning is independent of the optional savepoint connection proxy.
  const bin = proxyBin(o)
  if (!bin) { await copyData(src, dest); return }
  let data
  try { data = await cloneDirNative(bin, src, dest, 300_000) } catch {
    throw new Error('invalid siso-pg-proxy clone-dir report')
  }
  const positive = (n: number): boolean => Number.isSafeInteger(n) && n > 0
  if (!positive(data.files) || !positive(data.bytes) || !existsSync(join(dest, 'PG_VERSION'))) {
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
  await run(join(bin, 'initdb'), ['-D', dataDir, '-A', 'trust', '-U', 'postgres', '--no-sync', '--wal-segsize=1',
    '-E', 'UTF8', '--locale=C', '--no-instructions'])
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
const alive = (pid: number): boolean => isPidAlive(pid)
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
  readonly baseline: SlotBaseline; readonly stamp: string; out: number
  readonly ready: string[]; readonly idle: Worker[]; readonly waiters: Waiter[]; filling: number; retired: boolean
}
interface Lease {
  readonly guard?: PgConn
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
  readonly #guards: PgConn[] = []
  readonly #pending = new Set<{ owner: Socket; id: number }>()
  readonly #sem: Semaphore
  readonly #started = Date.now()
  readonly #unlock: () => void
  #clients = 0
  #busy = 0
  #server: Server | null = null
  #idle: NodeJS.Timeout | null = null
  #roles: ReadonlyMap<string, string> = new Map()
  #seq = 0
  #recycled = 0
  #buildCount = 0
  #stopping: Promise<void> | null = null
  #onStopped: () => void = () => undefined
  /** Resolves once stop() has removed every postmaster and the socket. */
  readonly stopped = new Promise<void>((r) => { this.#onStopped = r })
  private constructor(o: DaemonOptions, admin: PgConn, cloner: PgConn, unlock: () => void) {
    this.#unlock = unlock
    this.#o = o
    this.#pgDir = join(o.stateDir, 'pg')
    this.#admin = admin
    this.#cloner = cloner
    this.#strategy = onTmpfs(o.stateDir) ? 'FILE_COPY' : 'WAL_LOG'
    this.#sem = new Semaphore(o.maxClusters)
  }
  /** initdb once into pg/base (kept stopped for Tier-C snapshots), `cp -a` it to pg/primary, start, open 2 admin conns. */
  static async start(o: DaemonOptions): Promise<PoolDaemon> {
    const mode = proxyMode(process.env, o.useNativeProxy)
    const bin = mode === 'off' ? null : proxyBin(o)
    if (mode === 'on' && !bin) throw new Error('siso-pg-proxy required')
    mkdirSync(o.stateDir, { recursive: true, mode: 0o700 })
    const lock = takePidLock(join(o.stateDir, 'daemon.lock'))
    if (!lock.ok) throw new Error(`pg-pool: state directory busy: ${lock.error}`)
    try { return await PoolDaemon.#boot({ ...o, useNativeProxy: bin !== null }, lock.value) }
    catch (e) { lock.value(); throw e }
  }
  static async #boot(o: DaemonOptions, unlock: () => void): Promise<PoolDaemon> {
    const pgDir = join(o.stateDir, 'pg'), primary = join(pgDir, 'primary')
    const marker = join(pgDir, 'hibernated-v2')
    const pid = join(primary, 'postmaster.pid')
    if (existsSync(pid) && alive(Number(readFileSync(pid, 'utf8').split('\n')[0]))) throw new Error('pg-pool: primary already running')
    const resume = o.persist && existsSync(marker) && readFileSync(marker, 'utf8') === o.pgBin
    if (resume) rmSync(marker)
    else {
      rmSync(pgDir, { recursive: true, force: true })
      mkdirSync(pgDir, { mode: 0o700 })
      await initCluster(o.pgBin, join(pgDir, 'base'))
      await cloneDir(o, join(pgDir, 'base'), primary)
    }
    setInstance(primary, pgDir, PORT)
    reapPgMarkers()
    await pgCtl(o.pgBin, primary, 'start')
    rememberPgMarker(primary)
    try {
      const target = { socketDir: pgDir, port: PORT, database: 'postgres' }
      const admin = await PgConn.connect(target)
      await admin.query('SET stats_fetch_consistency = none')
      const daemon = new PoolDaemon(o, admin, await PgConn.connect(target), unlock)
      daemon.#roles = await roleSettings(admin)
      if (resume) {
        // Never infer cleanliness from a leftover lease, proxy worker or ring name.
        const stale = await admin.query("SELECT datname FROM pg_database WHERE datname ~ '^(p|ring|lease)_'")
        for (const [db] of stale.rows) if (db) await daemon.#drop(db)
      }
      return daemon
    } catch (e) {
      await pgCtl(o.pgBin, primary, '-m', 'fast', 'stop')
      throw e
    }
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
      this.#clients++
      sock.on('data', lineSplitter((line) => { void this.#onLine(line, sock) }))
      sock.on('error', () => undefined)
      sock.on('close', () => { this.#clients--; this.#orphaned(sock); this.#touch() })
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
    this.#busy++
    let req: PoolReq | null = null
    let pending: { owner: Socket; id: number } | undefined
    let res: PoolRes
    try {
      req = parseReq(line)
      if (this.#stopping) throw new Error('pg-pool: stopping')
      if (req.op === 'lease') {
        pending = { owner: sock, id: req.id }
        this.#pending.add(pending)
      }
      res = await this.#handle(req, sock)
    } catch (e) {
      res = { id: req?.id ?? -1, ok: false, error: e instanceof Error ? e.message : String(e) }
    }
    this.#busy--
    if (pending && !this.#pending.delete(pending)) return // shutdown already answered
    if (req?.op === 'shutdown') void this.stop('shutdown request')
    if (!sock.destroyed) sock.write(encode(res))
  }
  async #handle(req: PoolReq, owner: Socket): Promise<PoolRes> {
    switch (req.op) {
      case 'lease': return { id: req.id, ok: true, op: 'lease', lease: await this.#lease(req, owner) }
      case 'release':
        if (this.#leases.get(req.leaseId)?.owner !== owner) throw new Error('pg-pool: unknown lease or wrong owner')
        return { id: req.id, ok: true, op: 'release', release: await this.#release(req.leaseId, req.dirty) }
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
    const sealed = this.#o.persist && (await this.#admin.queryParams(
      "SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = $1 AND datistemplate AND NOT datallowconn", [db]
    )).rows[0]?.[0] === `template v2 ${sha}`
    await restoreRoleSettings(this.#admin, this.#roles)
    if (sealed) await this.#cloner.query(`ALTER DATABASE ${q(db)} ALLOW_CONNECTIONS true IS_TEMPLATE false`)
    else {
      await this.#cloner.query(`DROP DATABASE IF EXISTS ${q(db)} WITH (FORCE)`)
      await this.#cloner.query(`CREATE DATABASE ${q(db)} TEMPLATE template0`)
      const conn = await this.#connect(db)
      try {
        await this.#migrate(conn, dir, sha)
        await prepareSlotTables(conn)
      } finally { await conn.close() }
    }
    const probe = await this.#connect(db)
    let baseline: SlotBaseline
    try { baseline = await captureSlotBaseline(probe) } finally { await probe.close() }
    this.#roles = await roleSettings(this.#admin)
    await this.#cloner.query(`ALTER DATABASE ${q(db)} WITH ALLOW_CONNECTIONS false IS_TEMPLATE true;
      COMMENT ON DATABASE ${q(db)} IS 'template v2 ${sha}'`)
    const tpl: Tpl = { name, sha, db, baseline, stamp: cleanSlotStamp(sha, baseline), out: 0, ready: [], idle: [], waiters: [], filling: 0, retired: false }
    const old = this.#tpls.get(name)
    this.#tpls.set(name, tpl)
    if (old) this.#retire(old)
    const stamp = stampFile(this.#o.stateDir, name)
    writeFileWhole(stamp, sha)
    if (!sealed) this.#buildCount++
    this.#log(`template ${db} built in ${(performance.now() - t0).toFixed(1)} ms`)
    this.#refill(tpl)
    return tpl
  }
  #retire(t: Tpl): void {
    t.retired = true
    for (const w of t.waiters.splice(0)) w.fail(new Error('pg-pool: schema changed'))
    for (const db of [...t.ready.splice(0), ...t.idle.splice(0).map((w) => w.db), t.db]) void this.#drop(db)
  }
  async #drop(db: string): Promise<void> {
    this.#slots.get(db)?.close()
    this.#slots.delete(db)
    try {
      if (db.startsWith('tpl_')) await this.#cloner.query(`ALTER DATABASE ${q(db)} IS_TEMPLATE false`)
      await this.#cloner.query(`DROP DATABASE IF EXISTS ${q(db)} WITH (FORCE)`)
    } catch (e: unknown) {
      if (!this.#stopping) this.#log(`drop ${db}: ${String(e)}`)
    }
  }
  async #cloneIntoRing(t: Tpl, db: string): Promise<void> {
    try {
      await this.#cloner.query(`CREATE DATABASE ${q(db)} TEMPLATE ${q(t.db)} STRATEGY = ${this.#strategy} ALLOW_CONNECTIONS false`)
      await this.#cloner.query(`COMMENT ON DATABASE ${q(db)} IS '${t.stamp}'`)
      t.filling--
      const w = t.waiters.shift()
      if (w) w.ok(db)
      else if (t.retired || this.#stopping) void this.#drop(db)
      else t.ready.push(db)
      this.#refill(t)
    } catch (e: unknown) {
      t.filling--
      void this.#drop(db)
      const err = e instanceof Error ? e : new Error(String(e))
      for (const w of t.waiters.splice(0)) w.fail(err)
      if (!this.#stopping) this.#log(`clone ${db} failed: ${err.message}`)
    }
  }
  #refill(t: Tpl): void {
    while (!t.retired && !this.#stopping && t.ready.length + t.filling < Math.max(0, this.#o.ringSize - t.out) + t.waiters.length) {
      t.filling++
      const db = `${t.db.replace(/^tpl_/, 'p_')}_${++this.#seq}`
      void this.#cloneIntoRing(t, db)
    }
  }
  #connect(database: string): Promise<PgConn> {
    return PgConn.connect({ socketDir: this.#pgDir, port: PORT, database })
  }
  #fresh(t: Tpl): Promise<string> {
    if (this.#stopping || t.retired) throw new Error('pg-pool: stopping or retired template')
    const db = t.ready.shift()
    const p = db !== undefined ? Promise.resolve(db) : new Promise<string>((ok, fail) => { t.waiters.push({ ok, fail }) })
    this.#refill(t)
    return p
  }
  async #newWorker(t: Tpl): Promise<Worker> {
    const db = await this.#fresh(t)
    await this.#admin.query(`COMMENT ON DATABASE ${q(db)} IS NULL; ALTER DATABASE ${q(db)} ALLOW_CONNECTIONS true`)
    // A slot returning from clone duty already has maintenance commits.
    const stats = await this.#admin.queryParams('SELECT xact_commit, sessions FROM pg_stat_database WHERE datname = $1', [db])
    return { db, commits: Number(stats.rows[0]?.[0] ?? 0), sessions: Number(stats.rows[0]?.[1] ?? 0) }
  }
  // ---- lease / release --------------------------------------------------------------------------------------------
  async #lease(req: LeaseReq, owner: Socket): Promise<LeaseInfo> {
    if (!/^[a-z][a-z0-9_]{0,23}$/.test(req.template)) throw new Error(`pg-pool: template "${req.template}" must match [a-z][a-z0-9_]{0,23}`)
    const leaseId = `L${++this.#seq}`
    const base = { leaseId, tier: req.tier, template: req.template, schemaSha: req.schemaSha, user: 'postgres', pgBin: this.#o.pgBin }
    if (req.tier === 'cluster') return this.#leaseCluster(req, base, owner)
    const tpl = await this.#template(req.template, req.migrationsDir, req.schemaSha)
    if (req.tier === 'clone') return this.#leaseClone(tpl, base, owner)
    await restoreRoleSettings(this.#admin, this.#roles)
    const worker = tpl.idle.pop() ?? await this.#newWorker(tpl)
    const database = worker.db
    let socketDir = this.#pgDir
    if (this.#o.useNativeProxy) {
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
    if (owner.destroyed || this.#stopping) { await this.#drop(database); throw new Error('pg-pool: stopping or lease cancelled') }
    const info: LeaseInfo = { ...base, socketDir, port: PORT, database, dataDir: null }
    this.#leases.set(leaseId, { info, owner, tpl, worker, clusterDir: null })
    return info
  }
  // The guard is a dedicated session in postgres. Its advisory key is the slot OID, stable
  // across both renames. A connection lost at any point prevents publication of a clean stamp.
  async #leaseClone(t: Tpl, base: Omit<LeaseInfo, 'socketDir' | 'port' | 'database' | 'dataDir'>, owner: Socket): Promise<LeaseInfo> {
    t.out++
    let db: string | undefined, guard: PgConn | undefined
    try {
      db = await this.#fresh(t)
      await restoreRoleSettings(this.#admin, this.#roles)
      guard = this.#guards.pop() ?? await this.#connect('postgres')
      const lock = await guard.queryParams(`SELECT pg_try_advisory_lock(oid::bigint), shobj_description(oid, 'pg_database')
        FROM pg_database WHERE datname = $1 AND NOT datallowconn`, [db])
      if (lock.rows[0]?.[0] === 'f') {
        db = undefined // Another session owns it. Never terminate its backends or drop it.
        throw new Error('pg-pool: ring slot locked')
      }
      if (lock.rows[0]?.[1] !== t.stamp) throw new Error('pg-pool: unverified ring slot')
      const database = `lease_${++this.#seq}`
      await guard.query(`ALTER DATABASE ${q(db)} RENAME TO ${q(database)};
        COMMENT ON DATABASE ${q(database)} IS NULL; ALTER DATABASE ${q(database)} ALLOW_CONNECTIONS true`)
      db = database
      if (owner.destroyed || t.retired || this.#stopping) throw new Error('pg-pool: stopping or lease cancelled')
      const info: LeaseInfo = { ...base, socketDir: this.#pgDir, port: PORT, database, dataDir: null }
      this.#leases.set(info.leaseId, { info, owner, tpl: t, worker: null, clusterDir: null, guard })
      return info
    } catch (e) {
      t.out--
      await guard?.close()
      if (db) await this.#drop(db)
      this.#refill(t)
      if (this.#stopping) throw new Error('pg-pool: stopping', { cause: e })
      throw e
    }
  }
  async #returnClone(t: Tpl, database: string, guard: PgConn, dirty: boolean): Promise<ReleaseInfo> {
    let db = database, parked = false
    try {
      await guard.query(`ALTER DATABASE ${q(db)} ALLOW_CONNECTIONS false`)
      await this.#admin.queryParams('SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = $1', [db])
      if (await restoreRoleSettings(this.#admin, this.#roles)) throw new Error('catalog drift in db_role_settings')
      if (dirty || t.retired || this.#stopping) throw new Error(dirty ? 'caller marked dirty' : 'schema changed')
      const ring = `ring_${++this.#seq}`
      await guard.query(`ALTER DATABASE ${q(db)} RENAME TO ${q(ring)}; ALTER DATABASE ${q(ring)} ALLOW_CONNECTIONS true`)
      db = ring
      const conn = await this.#connect(ring)
      try { await resetSlotContents(conn, t.baseline) } finally { await conn.close() }
      await guard.query(`ALTER DATABASE ${q(ring)} ALLOW_CONNECTIONS false; COMMENT ON DATABASE ${q(ring)} IS '${t.stamp}'; SELECT pg_advisory_unlock_all()`)
      if (t.retired || this.#stopping || t.ready.length >= this.#o.ringSize) throw new Error('slot retired')
      // Only idle, explicitly unlocked sessions can be shared across leases. Avoid a
      // postmaster fork on the warm path without keeping one session per template.
      if (this.#guards.length < this.#o.ringSize) { this.#guards.push(guard); parked = true }
      t.ready.unshift(ring)
      return { recycled: false, reason: 'clean' }
    } catch (e) {
      this.#recycled++
      await this.#drop(db)
      return { recycled: true, reason: e instanceof Error ? e.message : 'slot quarantined' }
    } finally {
      if (!parked) await guard.close()
      t.out--
      this.#refill(t)
    }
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
      tpl.idle.push(await this.#newWorker(tpl))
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
    if (!tpl) throw new Error('pg-pool: missing template')
    if (!worker && l.guard) return this.#returnClone(tpl, l.info.database, l.guard, dirty)
    if (!worker) throw new Error('pg-pool: missing worker')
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
    for (const [id, l] of this.#leases) if (l.owner === sock) {
      this.#busy++
      void this.#release(id, true).catch((e: unknown) => { this.#log(String(e)) }).finally(() => { this.#busy-- })
    }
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
    if (this.#stopping) return
    if (this.#idle) clearTimeout(this.#idle)
    this.#idle = setTimeout(() => {
      if (this.#leases.size || this.#busy || (this.#o.persist && this.#clients)) this.#touch()
      else void this.stop('idle')
    }, this.#o.idleMs)
  }
  stop(reason: string): Promise<void> {
    this.#stopping ??= (async () => {
      this.#log(`stopping: ${reason}`)
      if (this.#idle) clearTimeout(this.#idle)
      this.#server?.close()
      // Send cancellations before acknowledging shutdown. The caller can close its socket
      // immediately on acknowledgement, even while CREATE DATABASE is still unwinding.
      for (const { owner, id } of this.#pending) {
        if (!owner.destroyed) owner.write(encode({ id, ok: false, error: 'pg-pool: stopping' }))
      }
      this.#pending.clear()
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
      let keep = this.#o.persist && reason === 'idle' && !this.#leases.size && !this.#busy
      if (keep) {
        try { await restoreRoleSettings(this.#admin, this.#roles) } catch { keep = false }
      }
      const sessions = [this.#admin, this.#cloner, ...this.#guards]
      for (const lease of this.#leases.values()) if (lease.guard) sessions.push(lease.guard)
      await mapBounded(sessions, 8, (session) => session.close())
      // The primary is a disposable temp cluster: give a fast stop 2 s (an in-flight CREATE DATABASE can hold it far
      // longer), then stop it immediately. pg_ctl's last -t wins over pgCtl's default 60.
      const primary = join(this.#pgDir, 'primary')
      await pgCtl(this.#o.pgBin, primary, '-m', 'fast', '-t', String(FAST_STOP_S), 'stop')
        .catch(() => { keep = false; return pgCtl(this.#o.pgBin, primary, '-m', 'immediate', 'stop') })
        .catch((e: unknown) => { this.#log(`stop primary: ${String(e)}`) })
      if (keep) writeFileWhole(join(this.#pgDir, 'hibernated-v2'), this.#o.pgBin)
      else rmSync(this.#pgDir, { recursive: true, force: true })
      rmSync(sockFile(this.#o.stateDir), { force: true })
      rmSync(join(this.#o.stateDir, 'daemon.json'), { force: true })
      this.#unlock()
      this.#onStopped()
    })()
    return this.#stopping
  }
}
export function temporaryPoolDir(preferred = process.env['SISO_PG_TMP']): string {
  const fallback = (): string => mkdtempSync(join(tmpdir(), 'siso-pg-'))
  if (preferred) {
    try {
      const fs = statfsSync(preferred)
      if (fs.bavail * fs.bsize >= 512 * 1024 * 1024) return mkdtempSync(join(preferred, 'siso-pg-'))
    } catch { return fallback() }
  }
  return fallback()
}
async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    persist: { type: 'boolean' }, 'state-dir': { type: 'string' }, 'idle-ms': { type: 'string' }, ring: { type: 'string' }, 'max-clusters': { type: 'string' },
  } })
  const resolvedDir = resolve(values['state-dir'] ?? temporaryPoolDir())
  const daemon = await PoolDaemon.start({
    stateDir: resolvedDir, persist: values.persist === true, pgBin: findPgBin(), idleMs: Number(values['idle-ms'] ?? 900_000),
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
