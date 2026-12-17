// Killing test for the previous-release x new-schema SQL PREPARE gate, on a real PG16 leased from the pool daemon.
// Run: TZ=UTC node --test --test-concurrency=2 sql-compat.test.ts
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { PgPoolClient } from './pg-pool-client.ts'
import { PgConn } from './pg-wire.ts'
import { checkCompat, parseManifest } from './sql-compat.ts'

const CLI = fileURLToPath(new URL('./sql-compat.ts', import.meta.url))
const V1 = `DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_rw') THEN CREATE ROLE app_rw NOLOGIN; END IF; END $$;
CREATE TABLE orders (id bigserial PRIMARY KEY, customer text NOT NULL, note text, amount_cents int NOT NULL);
GRANT SELECT, INSERT, UPDATE ON orders TO app_rw;
GRANT USAGE ON SEQUENCE orders_id_seq TO app_rw;
`
const PREV_RELEASE = {
  release: 'v1.4.0',
  queries: [
    { id: 'orders.by_id', sql: 'SELECT id, customer, note FROM orders WHERE id = $1' },
    { id: 'orders.create', sql: 'INSERT INTO orders (customer, amount_cents) VALUES ($1, $2) RETURNING id' },
    { id: 'orders.total', sql: 'SELECT sum(amount_cents) FROM orders WHERE customer = $1' },
    { id: 'orders.reprice', sql: 'UPDATE orders SET amount_cents = $2 WHERE id = $1' },
  ],
}

function cli(args: string[]): Promise<{ code: number | null; out: string; err: string; ms: number }> {
  const t0 = performance.now()
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    p.stdout.on('data', (b: Buffer) => { out += b.toString() })
    p.stderr.on('data', (b: Buffer) => { err += b.toString() })
    p.once('error', reject)
    p.once('close', (code) => { resolve({ code, out, err, ms: performance.now() - t0 }) })
  })
}

test('sql-compat: previous-release queries x new schema, as the app role', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sqlcompat-t-'))
  const stateDir = join(root, 's')
  const mig = join(root, 'mig')
  mkdirSync(mig)
  writeFileSync(join(mig, '001_orders.sql'), V1)
  const manifest = join(root, 'prev.json')
  writeFileSync(manifest, JSON.stringify(PREV_RELEASE))
  const args = ['--manifest', manifest, '--migrations', mig, '--role', 'app_rw', '--state-dir', stateDir]
  t.after(async () => {
    let pids: unknown[] = []
    try { pids = Object.values(JSON.parse(readFileSync(join(stateDir, 'daemon.json'), 'utf8')) as Record<string, unknown>) } catch { pids = [] }
    try {
      const c = await PgPoolClient.open({ stateDir, spawn: false })
      await c.shutdown()
    } catch (e: unknown) {
      t.diagnostic(`cleanup shutdown: ${String(e)}`)
    }
    for (const pid of pids) {
      if (typeof pid === 'number') {
        try { process.kill(pid, 'SIGKILL') } catch (e: unknown) {
          if (!(e instanceof Error && 'code' in e && e.code === 'ESRCH')) throw e
        }
      }
    }
    rmSync(root, { recursive: true, force: true })
  })

  await t.test('T5a baseline: every v1.4.0 query prepares on the unchanged schema (exit 0)', async (st) => {
    const r = await cli(args)
    st.diagnostic(`T5a cold CLI (daemon spawn + build + gate): ${r.ms.toFixed(0)} ms :: ${r.out.trim()}`)
    assert.equal(r.code, 0, r.out + r.err)
    assert.match(r.out, /sql-compat PASS: 4\/4 queries of release v1\.4\.0/)
    // The one-shot gate spawns its daemon with no lookahead ring: it clones only the database it leases.
    const log = readFileSync(join(stateDir, 'daemon.log'), 'utf8')
    assert.match(log, /ready pid=\d+ pg=\d+ strategy=\w+ ring=0\b/, log)
    assert.equal(log.match(/clone \S+ failed/g), null, log)
  })

  await t.test('T5 killing: planted DROP COLUMN + REVOKE INSERT -> exit 1 naming each query and SQLSTATE', async (st) => {
    writeFileSync(join(mig, '002_break.sql'), 'ALTER TABLE orders DROP COLUMN note;\nREVOKE INSERT ON orders FROM app_rw;\n')
    const r = await cli(args)
    st.diagnostic(`T5 warm CLI (template rebuild + gate): ${r.ms.toFixed(0)} ms`)
    for (const line of r.out.trim().split('\n')) st.diagnostic(line)
    assert.equal(r.code, 1, r.out + r.err)
    assert.match(r.out, /FAIL orders\.by_id \[prepare\] SQLSTATE 42703: column "note" does not exist/)
    assert.match(r.out, /FAIL orders\.create \[permission\] SQLSTATE 42501: permission denied for table orders/)
    assert.doesNotMatch(r.out, /FAIL orders\.(total|reprice)/)
    assert.match(r.out, /sql-compat BLOCK: 2\/4 queries/)
  })

  await t.test('gate never executes: INSERT leaves no row, multi-statement text is refused (42601)', async () => {
    const client = await PgPoolClient.open({ stateDir, spawn: false })
    try {
      const lease = await client.lease({ template: 'compat', migrationsDir: mig, tier: 'clone' })
      const conn = await PgConn.connect(lease)
      try {
        const m = parseManifest(JSON.stringify({ release: 'x', queries: [
          { id: 'ins', sql: "INSERT INTO orders (customer, amount_cents) VALUES ('c', 1)" },
          { id: 'smuggle', sql: 'SELECT 1; DELETE FROM orders' },
        ] }))
        await conn.query("INSERT INTO orders (customer, amount_cents) VALUES ('keep', 7)")
        const rep = await checkCompat(conn, m, 'postgres')
        assert.deepEqual(rep.failures.map((f) => [f.id, f.sqlstate]), [['smuggle', '42601']])
        assert.deepEqual((await conn.query('SELECT customer FROM orders ORDER BY id')).rows, [['keep']])
        assert.equal((await conn.query('SELECT 1')).txStatus, 'I', 'no transaction left open')
      } finally { await conn.close() }
      await client.release(lease.leaseId)
    } finally { client.close() }
  })
})
