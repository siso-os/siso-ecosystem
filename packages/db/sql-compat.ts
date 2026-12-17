// sql-compat: previous-release SQL x new schema, proven before deploy. Rolling the code back after a migration is only
// safe if every query the PREVIOUS release ships still resolves on the NEW schema, as the app role.
// Each query, inside BEGIN READ ONLY + SET LOCAL ROLE <role>, gets:
//   1. extended-protocol Parse+Describe (a real PREPARE): dropped/renamed columns or tables, type changes, bad casts
//      fail with Postgres's own SQLSTATE (42703, 42P01, 42804, ...); multi-statement text is refused by the protocol
//   2. EXPLAIN (GENERIC_PLAN) <sql> (PG16+): planned with $n unbound and permission-checked like a real run (PREPARE
//      alone ignores grants), so a REVOKE fails 42501. EXPLAIN without ANALYZE never executes, and the
//      transaction is read-only and rolled back regardless.
// The database comes from the pg-pool daemon (tier `clone`, built from the new migrations), so the gate costs ms.
// CLI: node sql-compat.ts --manifest prev.json --migrations <dir> --role <app_role> --state-dir <dir> [--template name]
//      exit 0 = all prepare, 1 = some query broke (each named with SQLSTATE), 2 = usage or infrastructure error.
import { readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { PgPoolClient } from './pg-pool-client.ts'
import { PgConn, PgError, quoteIdent } from './pg-wire.ts'
import { parseJson } from '../contract/contract.api.ts'

export interface CompatQuery { readonly id: string; readonly sql: string }
/** What the previous release ships: e.g. sql-prepare-check's extracted `.query()` sites at the prior tag. */
export interface CompatManifest { readonly release: string; readonly queries: readonly CompatQuery[] }
export interface CompatFailure {
  readonly id: string; readonly sql: string; readonly phase: 'prepare' | 'permission'; readonly sqlstate: string; readonly message: string
}
export interface CompatReport {
  readonly release: string; readonly role: string; readonly checked: number; readonly passed: number
  readonly failures: readonly CompatFailure[]; readonly ms: number
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export function parseManifest(text: string): CompatManifest {
  const m: unknown = parseJson(text)
  if (!isRec(m) || typeof m['release'] !== 'string' || !Array.isArray(m['queries'])) throw new Error('sql-compat: manifest needs {release, queries[]}')
  const ids = new Set<string>()
  const queries = m['queries'].map((q: unknown, i: number): CompatQuery => {
    if (!isRec(q) || typeof q['id'] !== 'string' || typeof q['sql'] !== 'string') throw new Error(`sql-compat: queries[${i}] needs {id, sql}`)
    if (ids.has(q['id'])) throw new Error(`sql-compat: duplicate query id ${q['id']}`)
    ids.add(q['id'])
    return { id: q['id'], sql: q['sql'] }
  })
  return { release: m['release'], queries }
}

/** Checks every manifest query on `conn` as `role`. Never executes a statement; never leaves a transaction open. */
export async function checkCompat(conn: PgConn, manifest: CompatManifest, role: string): Promise<CompatReport> {
  const t0 = performance.now()
  const failures: CompatFailure[] = []
  const runNext = async (idx: number): Promise<void> => {
    const q = manifest.queries[idx]
    if (!q) return
    let phase: CompatFailure['phase'] = 'prepare'
    try {
      await conn.query(`BEGIN READ ONLY; SET LOCAL ROLE ${quoteIdent(role)}`)
      await conn.prepare(q.sql)
      phase = 'permission'
      await conn.query(`EXPLAIN (GENERIC_PLAN) ${q.sql}`)
    } catch (e) {
      if (!(e instanceof PgError)) throw e
      if (e.code === '42704' || e.code === '22023') throw new Error(`sql-compat: role ${role} unusable: ${e.message}`, { cause: e })
      failures.push({ id: q.id, sql: q.sql, phase, sqlstate: e.code, message: e.message.replace(/^\w{5}: /, '') })
    } finally {
      await conn.query('ROLLBACK')
    }
    return runNext(idx + 1)
  }
  await runNext(0)
  const checked = manifest.queries.length
  return { release: manifest.release, role, checked, passed: checked - failures.length, failures, ms: performance.now() - t0 }
}

/** The lookahead ring a daemon spawned by the gate keeps: none, it leases exactly one clone. */
const COMPAT_RING = 0

export interface GateOptions {
  readonly manifestPath: string; readonly migrationsDir: string; readonly role: string; readonly stateDir: string; readonly template?: string
}

/** Leases a fresh clone of the NEW schema from the pool daemon (spawning it if cold) and checks the OLD queries on it. */
export async function runGate(o: GateOptions): Promise<CompatReport & { readonly schemaSha: string }> {
  const manifest = parseManifest(readFileSync(o.manifestPath, 'utf8'))
  // One lease, one shot: a daemon this gate spawns keeps no lookahead ring (ringSize 0 clones on demand only), so it
  // never churns 4 background CREATE DATABASE + DROP DATABASE WITH (FORCE) it will not use. A running daemon keeps its own.
  const client = await PgPoolClient.open({ stateDir: o.stateDir, ringSize: COMPAT_RING })
  try {
    const lease = await client.lease({ template: o.template ?? 'compat', migrationsDir: o.migrationsDir, tier: 'clone' })
    try {
      const conn = await PgConn.connect(lease)
      try { return { ...(await checkCompat(conn, manifest, o.role)), schemaSha: lease.schemaSha } } finally { await conn.close() }
    } finally { await client.release(lease.leaseId) }
  } finally { client.close() }
}

export function formatReport(r: CompatReport & { readonly schemaSha: string }): string {
  const lines = r.failures.map((f) => `FAIL ${f.id} [${f.phase}] SQLSTATE ${f.sqlstate}: ${f.message}\n     sql: ${f.sql.replace(/\s+/g, ' ').trim()}`)
  const verdict = r.failures.length ? 'BLOCK' : 'PASS'
  lines.push(`sql-compat ${verdict}: ${r.passed}/${r.checked} queries of release ${r.release} prepare on schema ${r.schemaSha.slice(0, 12)} ` +
    `as role ${r.role} (${r.ms.toFixed(1)} ms)`)
  return `${lines.join('\n')}\n`
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: {
    manifest: { type: 'string' }, migrations: { type: 'string' }, role: { type: 'string' }, 'state-dir': { type: 'string' }, template: { type: 'string' },
  } })
  const { manifest, migrations, role } = values
  const stateDir = values['state-dir']
  if (!manifest || !migrations || !role || !stateDir) {
    process.stderr.write('usage: sql-compat.ts --manifest <prev.json> --migrations <dir> --role <role> --state-dir <dir> [--template <name>]\n')
    return 2
  }
  const report = await runGate({ manifestPath: manifest, migrationsDir: migrations, role, stateDir, ...(values.template ? { template: values.template } : {}) })
  process.stdout.write(formatReport(report))
  return report.failures.length ? 1 : 0
}

if (process.argv[1] !== undefined && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  void (async () => {
    try {
      process.exitCode = await main()
    } catch (e: unknown) {
      process.stderr.write(`sql-compat: ${e instanceof Error ? e.message : String(e)}\n`)
      process.exitCode = 2
    }
  })()
}
