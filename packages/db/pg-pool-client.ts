// pg-pool-client: connects to the warm PG16 pool daemon unix socket, auto-spawning once behind contract/pid-lock.
import { execFile, spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { takePidLock } from '../contract/contract.api.ts'
import { encode, lineSplitter, parseRes, schemaManifest, sockFile, stampFile } from './pg-pool-protocol.ts'
import type { HealthInfo, LeaseInfo, PoolReq, PoolRes, ReleaseInfo, Tier } from './pg-pool-protocol.ts'
const DAEMON = fileURLToPath(new URL('./pg-pool-daemon.ts', import.meta.url))
type Body<R> = R extends unknown ? Omit<R, 'id'> : never
function waitWithDeadline<T>(timeoutMs: number, intervalMs: number, check: () => Promise<T | null>, timeoutError: string): Promise<T> {
  return new Promise<T>((ok, fail) => {
    let settled = false, inflight = false
    const done = (fn: () => void): void => { if (settled) return; settled = true; clearInterval(iv); clearTimeout(tm); fn() }
    const attempt = async (): Promise<void> => {
      if (settled || inflight) return
      inflight = true
      try { const res = await check(); if (res !== null) done(() => { ok(res) }) }
      catch (e: unknown) { done(() => { fail(e instanceof Error ? e : new Error(String(e))) }) }
      finally { inflight = false }
    }
    const tm = setTimeout(() => { done(() => { fail(new Error(timeoutError)) }) }, timeoutMs)
    const iv = setInterval(() => { void attempt() }, intervalMs)
    void attempt()
  })
}
export interface ClientOptions {
  readonly persist?: boolean
  readonly stateDir: string; readonly spawn?: boolean; readonly idleMs?: number
  readonly ringSize?: number; readonly maxClusters?: number; readonly startTimeoutMs?: number
}
const connectOnce = (path: string): Promise<Socket> => new Promise((ok, fail) => {
  const s = createConnection(path)
  s.once('connect', () => { s.removeAllListeners('error'); ok(s) })
  s.once('error', fail)
})
const pidAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
const readStampLike = (file: string): string | null => { try { return readFileSync(file, 'utf8').trim() } catch { return null } }
export const readStamp = (stateDir: string, template: string): string | null => readStampLike(stampFile(stateDir, template))
async function connectOrSpawn(o: ClientOptions): Promise<Socket> {
  const path = sockFile(o.stateDir), lock = join(o.stateDir, 'spawn.lock')
  const timeoutMs = o.startTimeoutMs ?? 60_000, deadline = Date.now() + timeoutMs
  mkdirSync(o.stateDir, { recursive: true, mode: 0o700 })
  let spawned = false
  return waitWithDeadline<Socket>(timeoutMs, 25, async () => {
    try { return await connectOnce(path) } catch (e) { if (o.spawn === false) throw e }
    if (!spawned) {
      // A hibernating daemon removes its socket before the stopped PGDATA is safe to open.
      const holder = Number(readStampLike(join(o.stateDir, 'daemon.lock')))
      if (holder > 0 && pidAlive(holder)) return null
      // Another client spawning, or a dead one's lock being cleared: try again next turn. Up, the daemon's socket releases it.
      if (takePidLock(lock).ok) {
        const log = openSync(join(o.stateDir, 'daemon.log'), 'a')
        const args = [DAEMON, '--state-dir', resolve(o.stateDir), '--idle-ms', String(o.idleMs ?? 900_000),
          '--ring', String(o.ringSize ?? 4), '--max-clusters', String(o.maxClusters ?? 2)]
        if (o.persist) args.push('--persist')
        const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', log, log] })
        child.unref(); closeSync(log); spawned = true
        rmLockWhenUp(path, lock, child.pid ?? 0, deadline)
      }
    }
    return null
  }, `pg-pool: daemon did not answer on ${path} (see ${join(o.stateDir, 'daemon.log')})`)
}
function rmLockWhenUp(path: string, lock: string, daemonPid: number, deadline: number): void {
  let inflight = false
  const iv = setInterval(() => {
    if (inflight) return
    inflight = true
    void (async () => {
      try { (await connectOnce(path)).destroy(); rmSync(lock, { force: true }); clearInterval(iv) }
      catch (e: unknown) { if (e instanceof Error && (Date.now() > deadline || !pidAlive(daemonPid))) { rmSync(lock, { force: true }); clearInterval(iv) } }
      finally { inflight = false }
    })()
  }, 25)
  iv.unref()
}
export class PgPoolClient {
  readonly stateDir: string; readonly #sock: Socket
  readonly #pending = new Map<number, (r: PoolRes) => void>(); #seq = 0
  private constructor(stateDir: string, sock: Socket) {
    this.stateDir = stateDir; this.#sock = sock
    sock.on('data', lineSplitter((line) => { const res = parseRes(line); this.#pending.get(res.id)?.(res); this.#pending.delete(res.id) }))
    sock.on('close', () => {
      for (const done of this.#pending.values()) done({ id: -1, ok: false, error: 'pg-pool: daemon connection closed' })
      this.#pending.clear()
    })
  }
  /** With no options, attach to the shared pool advertised by the runner. */
  static async open(o?: ClientOptions): Promise<PgPoolClient> {
    if (o) return new PgPoolClient(o.stateDir, await connectOrSpawn(o))
    const path = process.env['SISO_PG_POOL_SOCK']
    if (!path) throw new Error('pg-pool: set SISO_PG_POOL_SOCK or supply a stateDir')
    return new PgPoolClient(dirname(path), await connectOnce(path))
  }
  async #rpc(body: Body<PoolReq>): Promise<Extract<PoolRes, { ok: true }>> {
    const id = ++this.#seq
    const res = await new Promise<PoolRes>((r) => { this.#pending.set(id, r); this.#sock.write(encode({ ...body, id })) })
    if (!res.ok) throw new Error(res.error)
    return res
  }
  async lease(o: { readonly template: string; readonly migrationsDir: string; readonly tier: Tier }): Promise<LeaseInfo> {
    const migrationsDir = resolve(o.migrationsDir), { schemaSha } = schemaManifest(migrationsDir)
    const res = await this.#rpc({ op: 'lease', template: o.template, migrationsDir, schemaSha, tier: o.tier })
    if (res.op !== 'lease') throw new Error('pg-pool: lease answered with another op')
    const stamp = readStamp(this.stateDir, o.template)
    if (o.tier !== 'cluster' && stamp !== schemaSha) throw new Error(`pg-pool: stamp ${stamp ?? 'missing'} != schema ${schemaSha} for ${o.template}`)
    return res.lease
  }
  async release(leaseId: string, dirty = false): Promise<ReleaseInfo> {
    const res = await this.#rpc({ op: 'release', leaseId, dirty })
    if (res.op !== 'release') throw new Error('pg-pool: release answered with another op')
    return res.release
  }
  async health(): Promise<HealthInfo> {
    const res = await this.#rpc({ op: 'health' })
    if (res.op !== 'health') throw new Error('pg-pool: health answered with another op')
    return res.health
  }
  async shutdown(): Promise<void> {
    const closed = new Promise<void>((r) => { this.#sock.once('close', () => { r() }) })
    await this.#rpc({ op: 'shutdown' }); this.#sock.end(); await closed
    await waitWithDeadline<boolean>(10_000, 20, async () => {
      try { (await connectOnce(sockFile(this.stateDir))).destroy(); return null }
      catch (e: unknown) { if (e instanceof Error && 'code' in e) return true; throw e }
    }, 'pg-pool: daemon still answering 10 s after shutdown')
  }
  close(): void { this.#sock.end() }
}
export async function restartCluster(lease: LeaseInfo, mode: 'immediate' | 'fast' = 'immediate'): Promise<void> {
  const { dataDir } = lease, env = { ...process.env, LC_ALL: 'C' } // macOS: no locale = multithreaded postmaster
  if (!dataDir) throw new Error('pg-pool: restartCluster needs a tier=cluster lease')
  const ctl = (...args: string[]): Promise<unknown> =>
    promisify(execFile)(join(lease.pgBin, 'pg_ctl'), ['-D', dataDir, '-w', '-t', '60', '-l', join(dataDir, 'server.log'), ...args], { env })
  await ctl('-m', mode, 'stop'); await ctl('start')
}
