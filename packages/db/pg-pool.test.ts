// Killing tests for the warm PG16 pool daemon against a real PostgreSQL 16 (no mocks).
// Run: TZ=UTC node --test --test-concurrency=2 pg-pool.test.ts
import assert from 'node:assert/strict'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { isPidAlive } from '../contract/contract.api.ts'
import { copyData, initCluster, pgCtl, setInstance } from './pg-pool-daemon.ts'
import { PgPoolClient, readStamp, restartCluster } from './pg-pool-client.ts'
import type { LeaseInfo } from './pg-pool-protocol.ts'
import { PgConn, findPgBin } from './pg-wire.ts'
import { timeBudget } from '../../test-support/time-budget.ts'

const MIGRATIONS = 24
const median = (xs: readonly number[]): number => {
  const s = xs.toSorted((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] ?? 0 : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2
}
const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms) })
const alive = isPidAlive

function writeMigrations(dir: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '001_init.sql'), 'CREATE TABLE sentinel (id serial PRIMARY KEY, note text NOT NULL);\n' +
    'CREATE TABLE widget (id int PRIMARY KEY, name text NOT NULL);\n')
  for (let i = 2; i <= MIGRATIONS; i++) {
    const n = String(i).padStart(3, '0')
    writeFileSync(join(dir, `${n}_t${i}.sql`), `CREATE TABLE t${i} (id bigserial PRIMARY KEY, widget_id int REFERENCES widget(id), ` +
      `payload jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now());\nCREATE INDEX t${i}_w ON t${i} (widget_id, created_at);\n`)
  }
}

/** Reads inside BEGIN .. ROLLBACK, as a savepoint-tier test must: a bare autocommit SELECT would (rightly) count as dirty. */
async function scalar(lease: LeaseInfo, sql: string): Promise<string | null> {
  const c = await PgConn.connect(lease)
  try { return (await c.query(`BEGIN; ${sql}; ROLLBACK`)).rows[0]?.[0] ?? null } finally { await c.close() }
}

/** One daemon per test file, torn down (postmasters, PGDATA, socket, temp dirs) in t.after even if a test fails. */
async function startPool(t: TestContext): Promise<{ client: PgPoolClient; root: string; mig: string; stateDir: string }> {
  const root = mkdtempSync(join(tmpdir(), 'pgpool-t-'))
  const stateDir = join(root, 's')
  const mig = join(root, 'mig')
  writeMigrations(mig)
  const client = await PgPoolClient.open({ stateDir, idleMs: 120_000, ringSize: 4 })
  t.after(async () => {
    let info: unknown = null
    try { info = JSON.parse(readFileSync(join(stateDir, 'daemon.json'), 'utf8')) } catch { info = null }
    try { await client.shutdown() } catch (e: unknown) { t.diagnostic(`cleanup shutdown: ${String(e)}`) }
    if (typeof info === 'object' && info !== null) {
      for (const pid of Object.values(info)) if (typeof pid === 'number' && alive(pid)) process.kill(pid, 'SIGKILL')
    }
    rmSync(root, { recursive: true, force: true })
  })
  return { client, root, mig, stateDir }
}

async function ringFull(client: PgPoolClient, template: string, want: number): Promise<void> {
  for (const until = Date.now() + 30_000; Date.now() < until; await sleep(5)) {
    const h = await client.health()
    if ((h.templates.find((x) => x.name === template)?.ready ?? 0) >= want) return
  }
  throw new Error(`ring for ${template} never refilled to ${want}`)
}

test('pg-pool daemon on real PG16', async (t) => {
  const { client, root, mig, stateDir } = await startPool(t)

  await t.test('T1 warm lease latency: median of 10 < 15 ms vs initdb+migrate baseline', async (st) => {
    const bin = findPgBin()
    const base = join(root, 'baseline')
    mkdirSync(base)
    const b0 = performance.now()
    await initCluster(bin, join(base, 'data'))
    setInstance(join(base, 'data'), base, 5432)
    await pgCtl(bin, join(base, 'data'), 'start')
    const conn = await PgConn.connect({ socketDir: base, port: 5432, database: 'postgres' })
    for (let i = 1; i <= MIGRATIONS; i++) {
      const file = i === 1 ? '001_init.sql' : `${String(i).padStart(3, '0')}_t${i}.sql`
      await conn.query(readFileSync(join(mig, file), 'utf8'))
    }
    await conn.close()
    await pgCtl(bin, join(base, 'data'), '-m', 'immediate', 'stop')
    const baselineMs = performance.now() - b0

    const c0 = performance.now()
    const cold = await client.lease({ template: 'main', migrationsDir: mig, tier: 'savepoint' })
    const coldMs = performance.now() - c0
    await client.release(cold.leaseId)

    const savepointMs: number[] = []
    for (let i = 0; i < 10; i++) {
      const s0 = performance.now()
      const l = await client.lease({ template: 'main', migrationsDir: mig, tier: 'savepoint' })
      savepointMs.push(performance.now() - s0)
      assert.equal(await scalar(l, 'SELECT count(*) FROM widget'), '0')
      await client.release(l.leaseId)
    }
    const cloneMs: number[] = []
    for (let i = 0; i < 10; i++) {
      await ringFull(client, 'main', 4)
      const s0 = performance.now()
      const l = await client.lease({ template: 'main', migrationsDir: mig, tier: 'clone' })
      cloneMs.push(performance.now() - s0)
      await client.release(l.leaseId)
    }
    const report = {
      baselineInitdbMigrateMs: Number(baselineMs.toFixed(1)), coldFirstLeaseMs: Number(coldMs.toFixed(1)),
      savepointMedianMs: Number(median(savepointMs).toFixed(2)), cloneMedianMs: Number(median(cloneMs).toFixed(2)),
      savepointMs: savepointMs.map((x) => Number(x.toFixed(2))), cloneMs: cloneMs.map((x) => Number(x.toFixed(2))),
    }
    st.diagnostic(`T1 ${JSON.stringify(report)}`)
    // 15 ms on a quiet run; a loaded one (the cert's mutant wave, CI's proof shards) scales it: the cert's 16-vCPU wave
    // read a 17.0 ms clone median on the unmutated copy (v2.11.25 try 1). The 10x margin over initdb+migrate is unscaled.
    assert.ok(median(savepointMs) < timeBudget(15), `savepoint median ${median(savepointMs)} ms`)
    assert.ok(median(cloneMs) < timeBudget(15), `clone median ${median(cloneMs)} ms`)
    assert.ok(baselineMs > 10 * median(cloneMs), 'warm lease must beat initdb+migrate by 10x+')
  })

  await t.test('T2 leak killing: a COMMIT that escaped the savepoint is dropped and re-cloned', async () => {
    // clean use (BEGIN .. ROLLBACK) keeps the same worker DB: no false positive
    const a = await client.lease({ template: 'main', migrationsDir: mig, tier: 'savepoint' })
    const ca = await PgConn.connect(a)
    await ca.query("BEGIN; SAVEPOINT tx_base; INSERT INTO sentinel (note) VALUES ('scoped'); ROLLBACK")
    await ca.close()
    assert.deepEqual(await client.release(a.leaseId), { recycled: false, reason: 'clean' })
    const b = await client.lease({ template: 'main', migrationsDir: mig, tier: 'savepoint' })
    assert.equal(b.database, a.database, 'a clean worker DB is reused')

    // buggy test: autocommit INSERT (a real COMMIT) and the connection is even left open at release
    const leaky = await PgConn.connect(b)
    await leaky.query("INSERT INTO sentinel (note) VALUES ('escaped')")
    const before = (await client.health()).recycled
    const rel = await client.release(b.leaseId, false)
    assert.equal(rel.recycled, true)
    assert.match(rel.reason, /1 committed transaction\(s\) escaped the savepoint/)
    assert.equal((await client.health()).recycled, before + 1)

    const c = await client.lease({ template: 'main', migrationsDir: mig, tier: 'savepoint' })
    assert.notEqual(c.database, b.database)
    assert.equal(await scalar(c, 'SELECT count(*) FROM sentinel'), '0', 'next lease must not see the leaked row')
    await client.release(c.leaseId)
  })

  await t.test('T3 migration edit flips schemaSha, rebuilds the template, new column visible at once', async (st) => {
    const evo = join(root, 'evo')
    writeMigrations(evo)
    const colSql = "SELECT count(*) FROM information_schema.columns WHERE table_name = 'widget' AND column_name = 'color'"
    const old = await client.lease({ template: 'evolve', migrationsDir: evo, tier: 'savepoint' })
    const sha1 = readStamp(stateDir, 'evolve')
    assert.equal(sha1, old.schemaSha)
    assert.equal(await scalar(old, colSql), '0')
    const builds = (await client.health()).builds

    appendFileSync(join(evo, '001_init.sql'), "ALTER TABLE widget ADD COLUMN color text NOT NULL DEFAULT 'red';\n")
    const r0 = performance.now()
    const neu = await client.lease({ template: 'evolve', migrationsDir: evo, tier: 'savepoint' })
    const rebuildMs = performance.now() - r0
    assert.notEqual(neu.schemaSha, old.schemaSha)
    assert.equal(readStamp(stateDir, 'evolve'), neu.schemaSha, 'stamp file follows the new schema')
    assert.equal(await scalar(neu, colSql), '1', 'edited migration is visible on the very next lease')
    assert.equal((await client.health()).builds, builds + 1)
    // a lease still holding the old schema is never recycled into the new pool
    assert.deepEqual(await client.release(old.leaseId), { recycled: true, reason: 'schema changed' })
    await client.release(neu.leaseId)
    const again = await client.lease({ template: 'evolve', migrationsDir: evo, tier: 'savepoint' })
    assert.equal((await client.health()).builds, builds + 1, 'unchanged migrations never rebuild')
    await client.release(again.leaseId)
    st.diagnostic(`T3 rebuild+lease after migration edit: ${rebuildMs.toFixed(1)} ms`)
  })

  await t.test('T4 Tier-C: committed row survives pg_ctl -m immediate; primary daemon + postmaster untouched', async (st) => {
    const h0 = await client.health()
    const l = await client.lease({ template: 'crash', migrationsDir: mig, tier: 'cluster' })
    assert.ok(l.dataDir)
    assert.notEqual(l.socketDir, h0.socketDir)
    const c = await PgConn.connect(l)
    await c.query("SET synchronous_commit = on; INSERT INTO sentinel (note) VALUES ('durable')")
    await c.close()
    const r0 = performance.now()
    await restartCluster(l, 'immediate')
    const crashRestartMs = performance.now() - r0
    const log = readFileSync(join(l.dataDir, 'server.log'), 'utf8')
    assert.match(log, /not properly shut down; automatic recovery in progress/, 'restart must replay WAL after a real crash')
    assert.equal(await scalar(l, "SELECT note FROM sentinel WHERE note = 'durable'"), 'durable')
    const h1 = await client.health()
    assert.equal(h1.pid, h0.pid)
    assert.equal(h1.pgPid, h0.pgPid)
    assert.ok(alive(h0.pgPid))
    await client.release(l.leaseId)
    assert.equal(existsSync(l.dataDir), false, 'cluster PGDATA removed on release')
    st.diagnostic(`T4 crash (-m immediate) + WAL-recovery restart: ${crashRestartMs.toFixed(1)} ms`)
  })

  await t.test('T4b Tier-C semaphore: a third concurrent cluster waits for a release', async () => {
    const lease = (): Promise<LeaseInfo> => client.lease({ template: 'crash', migrationsDir: mig, tier: 'cluster' })
    const [x, y] = await Promise.all([lease(), lease()])
    let third: LeaseInfo | null = null
    const pending = lease().then((l) => { third = l; return l })
    for (const until = Date.now() + 10_000; (await client.health()).clusterWaiters < 1 && Date.now() < until;) await sleep(10)
    assert.equal((await client.health()).clusterWaiters, 1)
    assert.equal(third, null)
    await client.release(x.leaseId)
    const z = await pending
    assert.equal((await client.health()).clusters, 2)
    await Promise.all([client.release(y.leaseId), client.release(z.leaseId)])
  })
})

test('shutdown mid-refill: no ring clone outlives stop, the postmaster and PGDATA are gone within the fast-stop bound', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pgpool-halt-'))
  const stateDir = join(root, 's'), mig = join(root, 'mig')
  writeMigrations(mig)
  const client = await PgPoolClient.open({ stateDir, idleMs: 120_000, ringSize: 4 })
  const info: unknown = JSON.parse(readFileSync(join(stateDir, 'daemon.json'), 'utf8'))
  const pids = typeof info === 'object' && info !== null ? Object.values(info).filter((p): p is number => typeof p === 'number') : []
  t.after(() => { // the test shuts the daemon down itself; only a failed run leaves anything to kill
    for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGKILL')
    rmSync(root, { recursive: true, force: true })
  })
  const pgPid = typeof info === 'object' && info !== null ? Number(Reflect.get(info, 'pgPid')) : 0
  assert.ok(pgPid > 0 && alive(pgPid))
  const lease = await client.lease({ template: 'halt', migrationsDir: mig, tier: 'clone' })
  // Queue additional clone leases behind the drained ring so stop() must retire templates and fail pending waiters.
  const next = (): Promise<LeaseInfo> => client.lease({ template: 'halt', migrationsDir: mig, tier: 'clone' })
  const queued = Promise.allSettled([next(), next(), next(), next()])
  const t0 = performance.now()
  await client.shutdown() // the 4-deep ring is still filling behind the lease; this returns once the socket refuses
  const settled = await queued
  assert.ok(settled.some((r) => r.status === 'rejected' && /pg-pool: stopping/i.test(String(r.reason))),
    `pending waiters must fail with pg-pool: stopping, got ${JSON.stringify(settled.map((s) => (s.status === 'rejected' ? String(s.reason) : 'ok')))}`)
  const gone = (): boolean => !alive(pgPid) && !existsSync(join(stateDir, 'pg')) && existsSync(join(stateDir, 'daemon.json')) === false
  for (const until = Date.now() + 12_000; !gone() && Date.now() < until;) await sleep(10)
  const ms = performance.now() - t0
  assert.equal(alive(pgPid), false, `postmaster still up ${ms.toFixed(0)} ms after shutdown`)
  assert.equal(existsSync(join(stateDir, 'pg')), false, 'PGDATA removed')
  t.diagnostic(`shutdown mid-refill: postmaster + PGDATA gone in ${ms.toFixed(0)} ms`)
  const log = readFileSync(join(stateDir, 'daemon.log'), 'utf8')
  assert.match(log, /stopping: shutdown request/)
  assert.doesNotMatch(log, /stop primary:/, 'fast or immediate stop succeeded')
  assert.ok(lease.database.length > 0)
})

test('a client that finds a live process holding the spawn lock starts no second daemon', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'pg-pool-held-'))
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }) })
  writeFileSync(join(stateDir, 'spawn.lock'), `${process.pid}\n`)
  await assert.rejects(PgPoolClient.open({ stateDir, startTimeoutMs: 300, idleMs: 1_000 }), /pg-pool: daemon did not answer/)
  assert.equal(existsSync(join(stateDir, 'daemon.log')), false, 'it waited for the holder instead of spawning')
  assert.equal(readFileSync(join(stateDir, 'spawn.lock'), 'utf8'), `${process.pid}\n`, 'and left its lock alone')
})

test('a throwaway cluster has 1 MB of WAL and waits for no disk, and a copy of it is whole with and without --reflink', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pgpool-copy-')), bin = findPgBin(), base = join(dir, 'base'), path = process.env['PATH'] ?? ''
  t.after(() => { process.env['PATH'] = path; rmSync(dir, { recursive: true, force: true }) })
  await initCluster(bin, base)
  // A `cp` that does not know the flag and fails half way: what it left must not end up in the copy, nor the copy inside of it.
  const old = join(dir, 'old'), said = join(dir, 'said')
  mkdirSync(old)
  writeFileSync(join(old, 'cp'), `#!/bin/sh\necho "$2" >> '${said}'\ncase "$2" in --reflink*) mkdir "$4"; echo half > "$4/half"; exit 1;; esac\n`
    + `PATH='${path}' exec cp "$@"\n`)
  chmodSync(join(old, 'cp'), 0o755)
  for (const [name, from] of [['new', path], ['fallback', `${old}:${path}`]] as const) {
    const copy = join(dir, name)
    process.env['PATH'] = from
    await copyData(base, copy, true)
    process.env['PATH'] = path
    assert.deepEqual(readdirSync(copy).toSorted(), readdirSync(base).toSorted())
    setInstance(copy, dir, 5432)
    await pgCtl(bin, copy, 'start')
    try {
      const conn = await PgConn.connect({ socketDir: dir, port: 5432, database: 'postgres' })
      const shown: Record<string, string | null | undefined> = {}
      for (const what of ['wal_segment_size', 'fsync', 'synchronous_commit', 'full_page_writes', 'max_wal_size', 'min_wal_size'])
        shown[what] = (await conn.query(`SHOW ${what}`)).rows[0]?.[0]
      await conn.close()
      assert.deepEqual(shown, { wal_segment_size: '1MB', fsync: 'off', synchronous_commit: 'off', full_page_writes: 'off',
        max_wal_size: '1GB', min_wal_size: '80MB' })
    } finally { await pgCtl(bin, copy, '-m', 'immediate', 'stop') }
  }
  assert.deepEqual(readFileSync(said, 'utf8').split('\n').slice(0, 2), ['--reflink=auto', base])
})
