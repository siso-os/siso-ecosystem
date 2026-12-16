// pg-pool-protocol: NDJSON over one unix socket between test workers and the warm PG16 pool daemon.
// One JSON object per line, every request carries `id`, every response echoes it. Tiers:
//   savepoint: long-lived worker DB, test runs inside BEGIN/SAVEPOINT/ROLLBACK, release is dirty-checked (xact_commit)
//   clone:     fresh FILE_COPY clone from the lookahead ring, always dropped on release
//   cluster:   private postmaster on a PGDATA snapshot copy (real crash/restart tests), at most 2 at once
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseJson } from '../contract/contract.api.ts'

export type Tier = 'savepoint' | 'clone' | 'cluster'
export const TIERS: readonly Tier[] = ['savepoint', 'clone', 'cluster']

export type PoolReq =
  | { readonly id: number; readonly op: 'lease'; readonly template: string; readonly migrationsDir: string; readonly schemaSha: string; readonly tier: Tier }
  | { readonly id: number; readonly op: 'release'; readonly leaseId: string; readonly dirty: boolean }
  | { readonly id: number; readonly op: 'health' }
  | { readonly id: number; readonly op: 'shutdown' }

export interface LeaseInfo {
  readonly leaseId: string; readonly tier: Tier; readonly template: string; readonly schemaSha: string
  readonly socketDir: string; readonly port: number; readonly database: string; readonly user: string
  /** Tier `cluster` only: the private PGDATA the caller may crash and restart with pg_ctl. */
  readonly dataDir: string | null
  readonly pgBin: string
}
export interface ReleaseInfo { readonly recycled: boolean; readonly reason: string }
export interface TemplateHealth { readonly name: string; readonly schemaSha: string; readonly ready: number; readonly idle: number }
export interface HealthInfo {
  readonly pid: number; readonly pgPid: number; readonly socketDir: string; readonly port: number; readonly uptimeMs: number
  readonly templates: readonly TemplateHealth[]; readonly leases: number; readonly clusters: number; readonly clusterWaiters: number
  readonly recycled: number; readonly builds: number
}

export type PoolRes =
  | { readonly id: number; readonly ok: true; readonly op: 'lease'; readonly lease: LeaseInfo }
  | { readonly id: number; readonly ok: true; readonly op: 'release'; readonly release: ReleaseInfo }
  | { readonly id: number; readonly ok: true; readonly op: 'health'; readonly health: HealthInfo }
  | { readonly id: number; readonly ok: true; readonly op: 'shutdown' }
  | { readonly id: number; readonly ok: false; readonly error: string }

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (r: Record<string, unknown>, k: string): string => {
  const v = r[k]
  if (typeof v !== 'string' || v === '') throw new Error(`pg-pool: field "${k}" must be a non-empty string`)
  return v
}

/** Validates one request line; throws on anything malformed (the daemon answers `ok: false`). */
export function parseReq(line: string): PoolReq {
  const r: unknown = parseJson(line)
  if (!isRec(r) || typeof r['id'] !== 'number') throw new Error('pg-pool: request needs a numeric id')
  const id = r['id']
  if (r['op'] === 'health' || r['op'] === 'shutdown') return { id, op: r['op'] }
  if (r['op'] === 'release') return { id, op: 'release', leaseId: str(r, 'leaseId'), dirty: r['dirty'] === true }
  if (r['op'] !== 'lease') throw new Error(`pg-pool: unknown op ${JSON.stringify(r['op'])}`)
  const tier = TIERS.find((t) => t === r['tier'])
  if (!tier) throw new Error(`pg-pool: tier must be one of ${TIERS.join('|')}`)
  const schemaSha = str(r, 'schemaSha')
  if (!/^[0-9a-f]{64}$/.test(schemaSha)) throw new Error('pg-pool: schemaSha must be 64 hex chars')
  return { id, op: 'lease', template: str(r, 'template'), migrationsDir: str(r, 'migrationsDir'), schemaSha, tier }
}

const num = (r: Record<string, unknown>, k: string): number => {
  const v = r[k]
  if (typeof v !== 'number') throw new Error(`pg-pool: field "${k}" must be a number`)
  return v
}
const parseLeaseInfo = (r: Record<string, unknown>): LeaseInfo => {
  const tier = TIERS.find((t) => t === r['tier'])
  if (!tier) throw new Error('pg-pool: invalid lease tier')
  const dataDir = r['dataDir']
  return {
    leaseId: str(r, 'leaseId'), tier, template: str(r, 'template'), schemaSha: str(r, 'schemaSha'),
    socketDir: str(r, 'socketDir'), port: num(r, 'port'), database: str(r, 'database'), user: str(r, 'user'),
    dataDir: typeof dataDir === 'string' ? dataDir : null, pgBin: str(r, 'pgBin'),
  }
}
const parseReleaseInfo = (r: Record<string, unknown>): ReleaseInfo => ({
  recycled: r['recycled'] === true, reason: typeof r['reason'] === 'string' ? r['reason'] : '',
})
const parseHealthInfo = (r: Record<string, unknown>): HealthInfo => ({
  pid: num(r, 'pid'), pgPid: num(r, 'pgPid'), socketDir: str(r, 'socketDir'), port: num(r, 'port'), uptimeMs: num(r, 'uptimeMs'),
  templates: Array.isArray(r['templates']) ? r['templates'].filter(isRec).map((t) => ({
    name: str(t, 'name'), schemaSha: str(t, 'schemaSha'), ready: num(t, 'ready'), idle: num(t, 'idle'),
  })) : [],
  leases: num(r, 'leases'), clusters: num(r, 'clusters'), clusterWaiters: num(r, 'clusterWaiters'),
  recycled: num(r, 'recycled'), builds: num(r, 'builds'),
})

/** The client validates its daemon's response fields at the boundary (zero casts). */
export function parseRes(line: string): PoolRes {
  const r: unknown = parseJson(line)
  if (!isRec(r) || typeof r['id'] !== 'number' || typeof r['ok'] !== 'boolean') throw new Error(`pg-pool: bad response ${line.slice(0, 120)}`)
  const id = r['id']
  if (!r['ok']) return { id, ok: false, error: typeof r['error'] === 'string' ? r['error'] : 'unknown error' }
  const op = r['op']
  if (op === 'shutdown') return { id, ok: true, op: 'shutdown' }
  if (op === 'lease' && isRec(r['lease'])) return { id, ok: true, op: 'lease', lease: parseLeaseInfo(r['lease']) }
  if (op === 'release' && isRec(r['release'])) return { id, ok: true, op: 'release', release: parseReleaseInfo(r['release']) }
  if (op === 'health' && isRec(r['health'])) return { id, ok: true, op: 'health', health: parseHealthInfo(r['health']) }
  throw new Error(`pg-pool: malformed ok response ${line.slice(0, 120)}`)
}

export const encode = (msg: PoolReq | PoolRes): string => `${JSON.stringify(msg)}\n`

/** Splits a byte stream into complete lines; a partial line waits for its newline. */
export function lineSplitter(onLine: (line: string) => void): (chunk: Buffer) => void {
  let pending = ''
  return (chunk) => {
    pending += chunk.toString('utf8')
    let nl = pending.indexOf('\n')
    while (nl >= 0) {
      const line = pending.slice(0, nl).trim()
      pending = pending.slice(nl + 1)
      if (line) onLine(line)
      nl = pending.indexOf('\n')
    }
  }
}

// ---- schema-hash manifest -------------------------------------------------------------------------------------------
export interface MigrationEntry { readonly file: string; readonly bytes: number; readonly sha256: string }
export interface SchemaManifest { readonly dir: string; readonly schemaSha: string; readonly files: readonly MigrationEntry[] }

/** sha256 over every `*.sql` in name order (name, length and bytes): any edit, rename, add or delete flips it. */
export function schemaManifest(dir: string): SchemaManifest {
  const all = createHash('sha256')
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).toSorted().map((file) => {
    const bytes = readFileSync(join(dir, file))
    all.update(`${file}\0${bytes.length}\0`).update(bytes)
    return { file, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
  })
  if (files.length === 0) throw new Error(`pg-pool: no *.sql migrations in ${dir}`)
  return { dir, schemaSha: all.digest('hex'), files }
}
export const stampFile = (stateDir: string, template: string): string => join(stateDir, `stamp-${template}.sha256`)
export const sockFile = (stateDir: string): string => join(stateDir, 'pool.sock')
