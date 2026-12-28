import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { PgPoolClient } from './pg-pool-client.ts'
import { PoolDaemon, proxyMode, temporaryPoolDir } from './pg-pool-daemon.ts'
import { captureSlotBaseline } from './pg-slot-recycle.ts'
import { findPgBin, PgConn, type PgTarget } from './pg-wire.ts'

const migration = `
  CREATE ROLE slot_reader;
  ALTER ROLE slot_reader SET work_mem = '6MB';
  CREATE SCHEMA "Test Data";
  CREATE TABLE "Test Data"."Items" (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, note text);
  CREATE TABLE links (id bigint REFERENCES "Test Data"."Items");
  CREATE TABLE "owner's ""notes""" (id int);
  CREATE TABLE seeds (k int PRIMARY KEY, label text);
  INSERT INTO seeds VALUES (1, 'original');
  CREATE SEQUENCE counter START 17;
  SELECT setval('counter', 41, false);
  CREATE POLICY visible ON seeds TO slot_reader USING (k > 0);
`
async function scalar(target: PgTarget, sql: string, params?: readonly string[]): Promise<string> {
  const conn = await PgConn.connect(target)
  try { return (await (params ? conn.queryParams(sql, params) : conn.query(sql))).rows[0]?.[0] ?? '' } finally { await conn.close() }
}
const oid = (target: PgTarget): Promise<string> => scalar(target, 'SELECT oid FROM pg_database WHERE datname = current_database()')
async function until(t: TestContext, check: () => boolean | Promise<boolean>): Promise<void> {
  await t.waitFor(async () => { assert.ok(await check()) }, { timeout: 15_000 })
}

test('shared socket selects auto proxy, explicit off wins and unknown modes fail closed', () => {
  const env = { SISO_PG_POOL_SOCK: '/tmp/pool.sock' }
  assert.equal(proxyMode({}), 'off')
  assert.equal(proxyMode(env), 'auto')
  assert.equal(proxyMode({ ...env, SISO_PG_PROXY_MODE: 'off' }), 'off')
  assert.throws(() => proxyMode({ SISO_PG_PROXY_MODE: 'unknown' }), /invalid/)
})

test('PG16 clone leases isolate writes, drift, concurrent builders and disconnected holders', async (t) => {
  const stateDir = temporaryPoolDir('/dev/shm'), migrationsDir = join(stateDir, 'm')
  mkdirSync(migrationsDir)
  writeFileSync(join(migrationsDir, '001.sql'), migration)
  const options = { stateDir, pgBin: findPgBin(), idleMs: 60_000, ringSize: 1, maxClusters: 1, useNativeProxy: false }
  const daemon = await PoolDaemon.start(options)
  t.after(async () => {
    await daemon.stop('test complete')
    rmSync(stateDir, { recursive: true, force: true })
  })
  await daemon.listen()
  await assert.rejects(PoolDaemon.start(options), /state directory busy/)
  const open = (): Promise<PgPoolClient> => PgPoolClient.open({ stateDir, spawn: false })
  const client = await open()
  const original = process.env['SISO_PG_POOL_SOCK']
  process.env['SISO_PG_POOL_SOCK'] = join(stateDir, 'pool.sock')
  let other: PgPoolClient
  try { other = await PgPoolClient.open() } finally {
    if (original === undefined) delete process.env['SISO_PG_POOL_SOCK']
    else process.env['SISO_PG_POOL_SOCK'] = original
  }
  t.after(() => { client.close(); other.close() })
  const request = { template: 'example', migrationsDir, tier: 'clone' } as const
  const lease = () => client.lease(request)

  await t.test('one builder, distinct locked databases, only the owner can return a lease', async () => {
    const [a, b] = await Promise.all([lease(), other.lease(request)])
    assert.equal((await client.health()).builds, 1)
    assert.notEqual(await oid(a), await oid(b))
    assert.equal(await scalar(a, "SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND granted"), '2')
    await assert.rejects(other.release(a.leaseId), /wrong owner/)
    const conn = await PgConn.connect(a)
    try { assert.equal((await captureSlotBaseline(conn)).catalog.size, 22) } finally { await conn.close() }
    await other.release(b.leaseId, true)
    assert.deepEqual(await client.release(a.leaseId), { recycled: false, reason: 'clean' })
  })

  await t.test('dirty rows and both kinds of sequence reset on the same physical slot', async () => {
    const a = await lease(), before = await oid(a)
    assert.equal(await scalar(a, 'SHOW autovacuum'), 'on')
    await scalar(a, `INSERT INTO "owner's ""notes""" VALUES (1)`)
    assert.equal(await scalar(a, "SELECT reloptions FROM pg_class WHERE relname = 'Items'"), '{autovacuum_enabled=false}')
    await scalar(a, `INSERT INTO "Test Data"."Items"(note) VALUES ('leak'); INSERT INTO links VALUES (1); SELECT nextval('counter')`)
    assert.deepEqual(await client.release(a.leaseId), { recycled: false, reason: 'clean' })
    await assert.rejects(PgConn.connect(a), /does not exist/)
    const admin = { ...a, database: 'postgres' }
    const stamp = await scalar(admin, `SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE oid = $1 AND NOT datallowconn`, [before])
    assert.match(stamp, new RegExp(`^clean v2 tpl=${a.schemaSha} fp=[0-9a-f]{64}$`))
    const b = await lease()
    assert.notEqual(a.database, b.database)
    assert.equal(await oid(b), before)
    assert.equal(await scalar(b, `SELECT count(*) FROM "owner's ""notes"""`), '0')
    assert.equal(await scalar(b, 'SELECT (SELECT count(*) FROM links) + count(*) FROM "Test Data"."Items"'), '0')
    assert.equal(await scalar(b, 'INSERT INTO "Test Data"."Items" DEFAULT VALUES RETURNING id'), '1')
    assert.equal(await scalar(b, "SELECT nextval('counter')"), '41')
    assert.equal(await scalar(b, 'SELECT label FROM seeds'), 'original')
    await client.release(b.leaseId)
  })

  await t.test('a recycled clone can become a clean savepoint worker', async () => {
    const worker = await client.lease({ ...request, tier: 'savepoint' })
    await scalar(worker, 'BEGIN; SELECT 1; ROLLBACK')
    assert.deepEqual(await client.release(worker.leaseId), { recycled: false, reason: 'clean' })
  })

  const faults = [
    ['migration', 'ALTER TABLE seeds ADD COLUMN unexpected text', "SELECT count(*) FROM information_schema.columns WHERE column_name='unexpected'", '0'],
    ['role setting', "ALTER ROLE slot_reader SET work_mem = '9MB'", "SELECT rolconfig[1] FROM pg_roles WHERE rolname='slot_reader'", 'work_mem=6MB'],
    ['global login setting', "ALTER ROLE postgres SET statement_timeout = '3s'", 'SHOW statement_timeout', '0'],
    ['index', 'CREATE INDEX extra_index ON seeds(label)', "SELECT count(*) FROM pg_indexes WHERE indexname='extra_index'", '0'],
    ['extension', 'ALTER EXTENSION plpgsql ADD TABLE seeds', "SELECT count(*) FROM pg_depend WHERE objid = 'seeds'::regclass AND deptype = 'e'", '0'],
    ['seed row', "UPDATE seeds SET label='edited'", 'SELECT label FROM seeds', 'original'],
    [
      'database role', 'ALTER ROLE slot_reader IN DATABASE "$slot" SET work_mem = \'8MB\'',
      "SELECT count(*) FROM pg_db_role_setting WHERE setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())", '0',
    ],
    ['policy', 'DROP POLICY visible ON seeds', "SELECT count(*) FROM pg_policies WHERE policyname='visible'", '1'],
  ] as const
  for (const [kind, plant, check, expected] of faults) {
    await t.test(`${kind} drift drops the database and rebuilds from the template`, async () => {
      const a = await lease(), before = await oid(a)
      await scalar(a, plant.replace('$slot', a.database))
      const released = await client.release(a.leaseId)
      assert.equal(released.recycled, true)
      assert.match(released.reason, /drift/)
      const b = await lease()
      assert.notEqual(await oid(b), before)
      assert.equal(await scalar(b, `SELECT count(*) FROM pg_database WHERE oid = $1`, [before]), '0')
      assert.equal(await scalar(b, check), expected)
      assert.deepEqual(await client.release(b.leaseId), { recycled: false, reason: 'clean' })
    })
  }

  await t.test('an advisory session lost mid-lease cannot return a clean slot', async () => {
    const a = await lease(), before = await oid(a)
    assert.equal(await scalar(a, `SELECT pg_terminate_backend(pid, 5000) FROM pg_locks
      WHERE locktype = 'advisory' AND objid = $1 AND granted`, [before]), 't')
    assert.equal((await client.release(a.leaseId)).recycled, true)
    const b = await lease()
    assert.notEqual(await oid(b), before)
    await client.release(b.leaseId)
  })

  await t.test('dead holder is quarantined even with an open writer', async () => {
    const a = await other.lease(request), before = await oid(a)
    const writer = await PgConn.connect(a)
    await writer.query('INSERT INTO links DEFAULT VALUES')
    other.close()
    await until(t, async () => (await client.health()).leases === 0)
    const b = await lease()
    assert.notEqual(await oid(b), before)
    assert.equal(await scalar(b, 'SELECT count(*) FROM links'), '0')
    await until(t, async () => await scalar(b, `SELECT count(*) FROM pg_database WHERE oid = $1`, [before]) === '0')
    await writer.close()
    await client.release(b.leaseId)
  })
})

test('persistent CLI idles to stopped PGDATA and reuses only a sealed template on wake', async (t) => {
  const stateDir = temporaryPoolDir('/missing-pool-directory'), migrationsDir = join(stateDir, 'm')
  mkdirSync(migrationsDir)
  writeFileSync(join(migrationsDir, '001.sql'), migration)
  const opts = { stateDir, persist: true, idleMs: 200, ringSize: 1 }
  const req = { template: 'warm', migrationsDir, tier: 'clone' } as const
  let client = await PgPoolClient.open(opts)
  t.after(async () => {
    client.close()
    await until(t, () => !existsSync(join(stateDir, 'daemon.lock')))
    rmSync(stateDir, { recursive: true, force: true })
  })
  const a = await client.lease(req)
  await scalar(a, 'INSERT INTO links DEFAULT VALUES')
  await client.release(a.leaseId)
  client.close()
  await until(t, () => !existsSync(join(stateDir, 'daemon.lock')))
  assert.equal(existsSync(join(stateDir, 'pg', 'primary', 'postmaster.pid')), false)
  assert.equal(existsSync(join(stateDir, 'pg', 'hibernated-v2')), true)
  client = await PgPoolClient.open(opts)
  const b = await client.lease(req)
  assert.equal((await client.health()).builds, 0)
  assert.equal(await scalar(b, 'SELECT count(*) FROM links'), '0')
  await client.release(b.leaseId)
  await client.shutdown()
})
