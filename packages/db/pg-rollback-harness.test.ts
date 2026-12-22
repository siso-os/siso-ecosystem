import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { must } from '../../test-support/support.ts'
import { RetryBudget, type RetryOptions, type WideEventRecord } from '../contract/reliability.api.ts'
import { classifyTx, CLONE_RETRY, cloneWorkerDb, createWorkerDbSql, dropWorkerDbSql, findPgBin, PsqlSession, RollbackHarness, TempCluster, TestScope, TxControlLeakError, workerDbName, type Conn } from './pg-rollback-harness.ts'

/** Tiny transaction model: rows, savepoints, commit. Just enough to prove "nothing survives a test". */
class ModelConn implements Conn {
  committed: string[] = []
  rows: string[] = []
  open = false
  snaps = new Map<string, string[]>()
  log: string[] = []
  async exec(sql: string): Promise<string> {
    let out = ''
    for (const raw of sql.split(';')) {
      const s = raw.replace(/\/\*.*?\*\//g, '').trim()
      if (!s) continue
      this.log.push(s)
      const u = s.toUpperCase()
      if (u === 'BEGIN') { this.open = true; this.rows = [...this.committed] }
      else if (u.startsWith('SET LOCAL')) continue
      else if (u.startsWith('SAVEPOINT ')) this.snaps.set(s.slice(10), [...this.rows])
      else if (u.startsWith('RELEASE SAVEPOINT ')) this.snaps.delete(s.slice(18))
      else if (u.startsWith('ROLLBACK TO SAVEPOINT ')) this.rows = [...(this.snaps.get(s.slice(22)) ?? [])]
      else if (u === 'ROLLBACK') { this.open = false; this.rows = [...this.committed]; this.snaps.clear() }
      else if (u === 'COMMIT') { this.committed = [...this.rows]; this.open = false }
      else if (u.startsWith('INSERT ')) this.rows.push(s.slice(7))
      else if (u === 'SELECT COUNT') out = String(this.rows.length)
    }
    return out
  }
}

test('classifyTx recognises whole-statement transaction control only', () => {
  assert.equal(classifyTx('BEGIN'), 'begin')
  assert.equal(classifyTx(' start transaction isolation level serializable; '), 'begin')
  assert.equal(classifyTx('COMMIT;'), 'commit')
  assert.equal(classifyTx('end work'), 'commit')
  assert.equal(classifyTx('ROLLBACK'), 'rollback')
  assert.equal(classifyTx('ROLLBACK TO SAVEPOINT x'), 'none')
  assert.equal(classifyTx('SELECT 1'), 'none')
})

test('scope rewrites BEGIN/COMMIT/ROLLBACK to nested savepoints and ends with ROLLBACK', () => {
  const s = new TestScope()
  assert.equal(s.start(), 'BEGIN; SET LOCAL synchronous_commit = off; SAVEPOINT tx_base')
  assert.equal(s.rewrite('BEGIN'), 'SAVEPOINT tx_n1')
  assert.equal(s.rewrite('begin'), 'SAVEPOINT tx_n2')
  assert.equal(s.rewrite('COMMIT'), 'RELEASE SAVEPOINT tx_n2')
  assert.equal(s.rewrite('ROLLBACK'), 'ROLLBACK TO SAVEPOINT tx_n1; RELEASE SAVEPOINT tx_n1')
  assert.match(s.rewrite('COMMIT'), /swallowed/)
  assert.equal(s.rewrite('INSERT INTO t VALUES (1)'), 'INSERT INTO t VALUES (1)')
  assert.equal(s.end(), 'ROLLBACK')
  assert.throws(() => s.rewrite('SELECT 1'), /outside a test scope/)
})

test('a COMMIT in code under test never leaks into the next test (and the raw COMMIT does: planted bug RED)', async () => {
  const good = new ModelConn()
  const h = new RollbackHarness(good)
  await h.test(async (c) => { await c.exec('BEGIN'); await c.exec('INSERT a'); await c.exec('COMMIT') })
  assert.deepEqual(good.committed, [])
  assert.equal(await h.test((c) => c.exec('SELECT COUNT')), '0')

  // mutant: no rewriting, the harness trusts the test's own COMMIT
  const leaky = new ModelConn()
  await leaky.exec('BEGIN'); await leaky.exec('INSERT a'); await leaky.exec('COMMIT'); await leaky.exec('ROLLBACK')
  assert.deepEqual(leaky.committed, ['a'], 'the leak oracle sees the mutant leak')
})

test('rows inserted before a user ROLLBACK are gone, rows before the nested BEGIN stay', async () => {
  const m = new ModelConn()
  const n = await new RollbackHarness(m).test(async (c) => {
    await c.exec('INSERT keep'); await c.exec('BEGIN'); await c.exec('INSERT drop'); await c.exec('ROLLBACK')
    return c.exec('SELECT COUNT')
  })
  assert.equal(n, '1')
})

test('the final ROLLBACK runs when the test throws; a hidden COMMIT in a multi-statement string is refused', async () => {
  const m = new ModelConn()
  const h = new RollbackHarness(m)
  await assert.rejects(h.test(async () => { throw new Error('boom') }), /boom/)
  assert.equal(m.log.at(-1), 'ROLLBACK')
  await assert.rejects(h.test((c) => c.exec('INSERT x; COMMIT')), TxControlLeakError)
  assert.equal(m.log.at(-1), 'ROLLBACK')
  assert.deepEqual(m.committed, [])
})

test('worker databases: names are checked, SQL names the template', () => {
  assert.equal(workerDbName('app_tpl', 3), 'app_tpl_w3')
  assert.equal(createWorkerDbSql('app_tpl', 1), 'CREATE DATABASE "app_tpl_w1" TEMPLATE "app_tpl"')
  assert.equal(dropWorkerDbSql('app_tpl', 1), 'DROP DATABASE IF EXISTS "app_tpl_w1"')
  assert.throws(() => createWorkerDbSql('x"; DROP DATABASE prod; --', 0), /plain lower-case identifier/)
  assert.throws(() => workerDbName('t', -1), /non-negative/)
})

test('cloneWorkerDb: a busy template is retried through retry(), 10 attempts at most; any other error is fatal at once', async () => {
  const fast = (): RetryOptions => ({ ...CLONE_RETRY, budget: new RetryBudget(), sleep: () => Promise.resolve() })
  const conn = (busyFor: number, why = 'is being accessed by other users') => {
    let calls = 0
    return { calls: () => calls, exec: async (): Promise<string> => { calls++; if (calls <= busyFor) throw new Error(`psql: ERROR:  source database "app_tpl" ${why}`); return '' } }
  }
  const soon = conn(3)
  const events: WideEventRecord[] = []
  await cloneWorkerDb(soon, 'app_tpl', 0, fast(), (e) => { events.push(e) })
  assert.equal(soon.calls(), 4, 'three busy answers, then the clone')
  assert.deepEqual(events.map((e) => [e.name, e.outcome, e.fields['attempts'], e.fields['template']]), [['db.clone_worker', 'ok', 4, 'app_tpl']], 'one wide event per clone, with its attempts')
  const stuck = conn(1_000)
  await assert.rejects(cloneWorkerDb(stuck, 'app_tpl', 0, fast(), (e) => { events.push(e) }), /being accessed by other users/)
  assert.deepEqual([events[1]?.outcome, events[1]?.fields['attempts']], ['error', 10], 'a failed clone still emits its one event')
  assert.equal(stuck.calls(), 10, 'bounded: the old recursion made 201 attempts')
  const denied = conn(1_000, 'permission denied')
  await assert.rejects(cloneWorkerDb(denied, 'app_tpl', 0, fast()), /permission denied/)
  assert.equal(denied.calls(), 1, 'not a busy template: fatal at once')
})

test('PsqlSession.exec gives up at its deadline when psql never answers (it used to poll by recursion forever)', async () => {
  const silent = PsqlSession.spawn(process.execPath, ['-e', 'process.stdin.resume()'], 200)
  try {
    await assert.rejects(silent.exec('SELECT 1'), /psql did not answer within 200 ms: SELECT 1/)
  } finally { silent.close() }
})

const bin = findPgBin()
// The two clusters are independent (own data dir and socket dir, no TCP listener), so they run side by side: the 5 s that
// Postgres itself waits on a busy template overlaps the 300-test rollback run instead of following it.
describe('REAL PG16 clusters', { concurrency: 2 }, () => {
  test('REAL PG16: template clone per worker, per-test ROLLBACK, nothing survives, synchronous_commit off', async () => {
    const cl = new TempCluster(must(bin, 'PG16 binaries (pg_ctl, initdb, psql 16.x; set PG_BIN): a required host tool, never a skip'))
    try {
      cl.start()
      const admin = cl.open('postgres')
      await admin.exec('CREATE DATABASE app_tpl')
      const tpl = cl.open('app_tpl')
      await tpl.exec('CREATE TABLE creators (id serial PRIMARY KEY, name text NOT NULL); INSERT INTO creators(name) VALUES (\'seed\')')
      tpl.close()
      const t0 = performance.now()
      for (const w of [0, 1]) await cl.cloneTemplate(admin, 'app_tpl', w)
      const cloneMs = (performance.now() - t0) / 2
      const sessions = [0, 1].map((w) => cl.open(workerDbName('app_tpl', w)))
      const N = 300
      const t1 = performance.now()
      for (let i = 0; i < N; i++) {
        const h = new RollbackHarness(must(sessions[i % 2]))
        const seen = await h.test(async (c) => {
          const before = await c.exec('SELECT count(*) FROM creators')
          await c.exec('BEGIN'); await c.exec("INSERT INTO creators(name) VALUES ('t')"); await c.exec('COMMIT') // user COMMIT -> RELEASE
          assert.equal(await c.exec('SHOW synchronous_commit'), 'off')
          return before
        })
        assert.equal(seen, '1', `test ${i} must start from the template state`)
      }
      const perTest = (performance.now() - t1) / N
      assert.equal(await must(sessions[0]).exec('SELECT count(*) FROM creators'), '1')
      assert.equal(await must(sessions[1]).exec('SELECT count(*) FROM creators'), '1')
      // planted bug: a raw COMMIT outside the harness persists, and the same oracle catches it
      await must(sessions[0]).exec("INSERT INTO creators(name) VALUES ('leak')")
      assert.equal(await must(sessions[0]).exec('SELECT count(*) FROM creators'), '2')
      assert.equal(await must(sessions[1]).exec('SELECT count(*) FROM creators'), '1', 'workers are isolated from each other')
      // Both slow down together on a busy machine. A limit in ms turned main red at 7.4 ms with nothing broken.
      assert.ok(perTest < cloneMs, `undoing a test (${perTest.toFixed(3)} ms) must cost less than a fresh copy (${cloneMs.toFixed(1)} ms)`)
      console.log(`# pg-rollback real PG16: clone ${cloneMs.toFixed(1)} ms/worker, ${perTest.toFixed(3)} ms/test over ${N} tests (psql pipe, 3 round trips)`)
    } finally { cl.stop() }
  })

  test('REAL PG16: a clone waits out a session still on the template through retry(); a missing template is fatal at once', async () => {
    const cl = new TempCluster(must(bin, 'PG16 binaries (pg_ctl, initdb, psql 16.x; set PG_BIN): a required host tool, never a skip'))
    try {
      cl.start()
      const admin = cl.open('postgres')
      await admin.exec('CREATE DATABASE app_tpl')
      const holder = cl.open('app_tpl')
      await holder.exec('SELECT 1')
      let busy = 0
      // Postgres waits 5 s for the holder, then reports the template busy; the holder leaves and the next attempt clones.
      const watched: Conn = { exec: (sql) => admin.exec(sql).catch((e: unknown) => { busy++; holder.close(); throw e }) }
      await cl.cloneTemplate(watched, 'app_tpl', 0)
      assert.ok(busy >= 1 && busy < 10, `the first CREATE DATABASE met the session on the template and was retried (${busy} busy)`)
      assert.equal(await cl.open(workerDbName('app_tpl', 0)).exec('SELECT 1'), '1')
      let calls = 0
      await assert.rejects(cl.cloneTemplate({ exec: (sql) => { calls++; return admin.exec(sql) } }, 'no_such_tpl', 0), /does not exist/)
      assert.equal(calls, 1, 'a missing template is not retried')
    } finally { cl.stop() }
  })
})
