import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { makeTmp, must, put } from '../../test-support/support.ts'
import { findPgBin, PsqlSession, TempCluster } from './pg-rollback-harness.ts'
import { checkQueries, extractFrom, extractQueries, rollbackSafe, sqlstate, type SqlSite } from './sql-prepare-check.ts'

const SRC = [
  "await db.query('SELECT asked FROM rooms WHERE id = $1', [id])",
  'await db.query(`INSERT INTO rooms (id, asked) VALUES ($1, $2)`, [1, 2])',
  'await db.query(`SELECT * FROM ${table}`)',
  'await db.query(sqlText)',
  "await db.query('BEGIN')",
  "await db.query('hello world')",
  "// await db.query('SELECT gone FROM nowhere') is a comment, never read",
  "const s = \"db.query('SELECT inside a string')\"",
  "await db.query<{ n: number }>('SELECT \\'it\\'\\'s\\' AS n')",
  "await db.query('SELECT 1 ' + extra)",
].join('\n')

test('extraction: literals by file:line through the shared lexer; templates, variables, utility and prose are counted apart (pure)', () => {
  const x = extractFrom('apps/box/room.ts', SRC)
  assert.deepEqual(x.sites.map((s) => [s.line, s.sql]), [
    [1, 'SELECT asked FROM rooms WHERE id = $1'],
    [2, 'INSERT INTO rooms (id, asked) VALUES ($1, $2)'],
    [9, "SELECT 'it''s' AS n"],
  ])
  assert.deepEqual({ dynamic: x.dynamic, nonLiteral: x.nonLiteral, utility: x.utility, notSql: x.notSql }, { dynamic: 2, nonLiteral: 1, utility: 1, notSql: 1 })
})

test('extractQueries walks a tree, skipping tests, fixtures and declaration files', (t) => {
  const root = makeTmp(t, 'sqlx')
  put(root, {
    'src/a.ts': "db.query('SELECT 1')\n", 'src/a.test.ts': "db.query('SELECT 2')\n", 'src/fixtures/f.ts': "db.query('SELECT 3')\n",
    'src/t.d.ts': "db.query('SELECT 4')\n", 'src/b.tsx': "\n\ndb.query('DELETE FROM x')\n",
  })
  assert.deepEqual(extractQueries(root, 'src').sites.map((s) => `${s.file}:${s.line}`).toSorted(), ['src/a.ts:1', 'src/b.tsx:3'])
})

test('sqlstate reads the code psql prints under VERBOSITY verbose (pure)', () => {
  assert.deepEqual(sqlstate('psql: ERROR:  42703: column "asked" does not exist'), { code: '42703', error: 'column "asked" does not exist' })
  assert.deepEqual(sqlstate('psql: ERROR:  permission denied for table rooms'), { code: 'unknown', error: 'permission denied for table rooms' })
})

// ---- the same proof on two real engines ------------------------------------------------------------------------------
const V1 = 'CREATE TABLE rooms (id int PRIMARY KEY, asked int NOT NULL, name text)'
const V2 = `${V1}; CREATE TABLE tips (room int NOT NULL, cents bigint NOT NULL); ALTER TABLE rooms ADD COLUMN mode text`
const site = (line: number, sql: string): SqlSite => ({ file: 'apps/box/room.ts', line, sql })
const OLD = [site(10, 'SELECT asked FROM rooms WHERE id = $1'), site(11, 'INSERT INTO rooms (id, asked) VALUES ($1, $2)')]
const NEW = [...OLD, site(12, 'SELECT mode FROM rooms WHERE id = $1'), site(13, 'INSERT INTO tips (room, cents) VALUES ($1, $2)')]

interface Engine { readonly name: string; open(db: string): PsqlSession; stop(): void }

async function proveOn(engine: Engine): Promise<void> {
  const admin = engine.open('postgres')
  try {
    await admin.exec('CREATE DATABASE v1'); await admin.exec('CREATE DATABASE v2')
    const v1 = engine.open('v1'); const v2 = engine.open('v2')
    await v1.exec(V1); await v2.exec(V2)

    const fresh = await checkQueries(v2, NEW)
    assert.deepEqual(fresh.failed, [], `${engine.name}: new code on the new schema prepares`)
    assert.equal((await rollbackSafe(v2, OLD)).safe, true, `${engine.name}: an additive migration is rollback-safe`)

    const reverse = await checkQueries(v1, NEW)
    assert.deepEqual(reverse.failed.map((f) => `${f.at} ${f.code}`), ['apps/box/room.ts:12 42703', 'apps/box/room.ts:13 42P01'],
      `${engine.name}: the reverse (new code, old schema) fails by file:line, so the check discriminates`)

    await v2.exec('ALTER TABLE rooms RENAME COLUMN asked TO asked_renamed')
    const renamed = await rollbackSafe(v2, OLD)
    assert.equal(renamed.safe, false, `${engine.name}: a renamed column breaks the previous release`)
    assert.deepEqual(renamed.report.failed.map((f) => `${f.at} ${f.code}`), ['apps/box/room.ts:10 42703', 'apps/box/room.ts:11 42703'])
    await v2.exec('ALTER TABLE rooms RENAME COLUMN asked_renamed TO asked')

    // Non-superuser pass: the app role may read rooms and write tips; INSERT on rooms was revoked.
    await v2.exec('CREATE ROLE app NOLOGIN; GRANT SELECT ON rooms TO app; GRANT INSERT ON tips TO app')
    assert.equal((await rollbackSafe(v2, OLD)).safe, true, `${engine.name}: PREPARE as superuser misses a revoked grant`)
    const asApp = await rollbackSafe(v2, OLD, { role: 'app' })
    assert.equal(asApp.safe, false, `${engine.name}: the role pass catches the revoked INSERT`)
    assert.deepEqual(asApp.report.failed.map((f) => `${f.at} ${f.code}`), ['apps/box/room.ts:11 42501'])
    await v2.exec('GRANT INSERT ON rooms TO app')
    assert.equal((await rollbackSafe(v2, OLD, { role: 'app' })).safe, true, `${engine.name}: granted again, the role pass is green`)
    assert.equal(await v2.exec('SELECT current_user'), 'postgres', 'the role is reset after the pass')
    await assert.rejects(checkQueries(v2, OLD, { role: 'app; DROP TABLE rooms' }), /not a plain role name/)
    assert.equal(await v2.exec('SELECT count(*) FROM rooms'), '0', 'nothing was executed: no row was written by any check')
    console.log(`# sql-prepare-check ${engine.name}: ${NEW.length} sites, reverse ${reverse.failed.length} fail, rename ${renamed.report.failed.length} fail, role pass ${asApp.report.failed.length} fail`)
  } finally { admin.close(); engine.stop() }
}

const psqlArgs = (db: string): string[] => ['-X', '-q', '-A', '-t', '-v', 'VERBOSITY=verbose', '-U', 'postgres', '-d', db]
const pg16 = findPgBin()
test('REAL PG16: renamed column and reverse schema fail, rollback stays safe for additive change, the role pass catches a revoked grant', async () => {
  const bin = must(pg16, 'PG16 binaries (pg_ctl, initdb, psql 16.x; set PG_BIN): a required host tool, never a skip')
  const cl = new TempCluster(bin)
  cl.start()
  const sessions: PsqlSession[] = []
  await proveOn({
    name: 'PG16',
    open: (db) => { const s = PsqlSession.spawn(join(bin, 'psql'), [...psqlArgs(db), '-h', cl.socketDir]); sessions.push(s); return s },
    stop: () => { for (const s of sessions) s.close(); cl.stop() },
  })
})

const IMAGE = 'postgres:18-bookworm'
const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8' })
const present = (): boolean => docker('image', 'inspect', '--format', '{{.Id}}', IMAGE).status === 0
// A GitHub machine starts empty and this is the only test that needs the image, so it is fetched here, by digest, and not in every job.
if (process.env['GITHUB_ACTIONS'] === 'true' && !present()) {
  const list = readFileSync(new URL('../../.github/ci-tools.sh', import.meta.url), 'utf8')
  const pinned = /^PG18=(postgres@sha256:[0-9a-f]{64}) /m.exec(list)?.[1] ?? 'no digest in ci-tools.sh'
  const from = [pinned, `mirror.gcr.io/library/${pinned}`].find((image) => docker('pull', '-q', image).status === 0)
  if (from) docker('tag', from, IMAGE)
}
test('REAL PG18 (local image, no network): the same breaks fail and the same safe change passes', async () => {
  assert.ok(present(), `${IMAGE} must be present locally (docker pull it once; a test never pulls on your machine): a required host image, never a skip`)
  const name = `siso-bedrock-pg18-${process.pid}`
  const run = docker('run', '-d', '--rm', '--network', 'none', '--name', name, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
    '--tmpfs', '/var/lib/postgresql:rw', IMAGE, '-c', 'fsync=off', '-c', 'synchronous_commit=off')
  assert.equal(run.status, 0, run.stderr)
  const sessions: PsqlSession[] = []
  const stop = (): void => { for (const s of sessions) s.close(); docker('rm', '-f', name) }
  try {
    // The entrypoint's init server listens on the socket only; TCP on the container's loopback answers once the real one is up.
    const deadline = Date.now() + 60_000
    let ready = false
    while (!ready && Date.now() < deadline) ready = docker('exec', name, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-tAc', 'SELECT 1').stdout.trim() === '1'
    assert.ok(ready, 'PG18 container never became ready')
    assert.match(docker('exec', name, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-tAc', 'SHOW server_version').stdout, /^18\./)
  } catch (e) { stop(); throw e }
  await proveOn({
    name: 'PG18',
    open: (db) => { const s = PsqlSession.spawn('docker', ['exec', '-i', name, 'psql', ...psqlArgs(db), '-h', '127.0.0.1']); sessions.push(s); return s },
    stop,
  })
})
