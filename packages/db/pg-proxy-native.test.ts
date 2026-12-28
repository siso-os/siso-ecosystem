// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createConnection, createServer, type Server } from 'node:net'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { findPgBin } from './find-pg-bin.ts'
import { initCluster, pgCtl, setInstance } from './pg-pool-daemon.ts'
import { cloneDir, startProxy, type NativeProxy } from './pg-proxy-native.ts'
import { PgConn } from './pg-wire.ts'

let ownTarget: string | null = null
const target = process.env['CARGO_TARGET_DIR'] ?? (ownTarget = mkdtempSync(join(tmpdir(), 'siso-pg-proxy-')))
const binary = join(target, 'release', 'siso-pg-proxy')
after(() => { if (ownTarget) rmSync(ownTarget, { recursive: true, force: true }) })
const run = promisify(execFile)
const host = '127.0.0.1'
const user = 'slot_user'
const database = 'slot_worker'

before(async () => {
  const manifest = fileURLToPath(new URL('../../crates/siso-pg-proxy/Cargo.toml', import.meta.url))
  await run('cargo', ['build', '--locked', '--offline', '--release', '--manifest-path', manifest, '--target-dir', target])
})

test('clone-dir reports real bytes and never overwrites a snapshot', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pg-cow-'))
  try {
    const src = join(root, 'source'), dst = join(root, 'clone')
    const initdb = findPgBin('initdb')
    assert.ok(initdb)
    await initCluster(dirname(initdb), src)
    const result = await cloneDir(binary, src, dst)
    assert.ok(result.files > 100 && result.bytes > 0)
    assert.equal(readFileSync(join(dst, 'PG_VERSION'), 'utf8').trim(), '16')
    writeFileSync(join(dst, 'PG_VERSION'), 'changed')
    assert.equal(readFileSync(join(src, 'PG_VERSION'), 'utf8').trim(), '16')
    await assert.rejects(cloneDir(binary, src, dst))
    t.diagnostic(JSON.stringify(result))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

async function freePort(): Promise<number> {
  const server = createServer().listen(0, host)
  await once(server, 'listening')
  const addr = server.address()
  server.close()
  assert.ok(addr && typeof addr !== 'string')
  return addr.port
}

// PgConn uses a Unix socket. Keep its actual v3 encoder and decoder for the TCP proxy.
async function bridge(dir: string, port: number): Promise<Server> {
  const server = createServer((local) => {
    const remote = createConnection({ host, port }).setNoDelay()
    remote.on('error', () => { local.destroy() })
    local.on('error', () => { remote.destroy() })
    local.on('close', () => { remote.destroy() })
    remote.on('close', () => { local.destroy() })
    local.pipe(remote).pipe(local)
  }).listen(join(dir, '.s.PGSQL.1'))
  await once(server, 'listening')
  return server
}

async function seed(admin: PgConn, socketDir: string, port: number): Promise<void> {
  await admin.query(`CREATE ROLE ${user} LOGIN`)
  await admin.query('CREATE DATABASE slot_template TEMPLATE template0')
  const tpl = await PgConn.connect({ socketDir, port, database: 'slot_template' })
  try {
    await tpl.query(`
      CREATE TABLE records (id int PRIMARY KEY, tenant name NOT NULL DEFAULT current_user);
      INSERT INTO records VALUES (-1, 'postgres');
      ALTER TABLE records ENABLE ROW LEVEL SECURITY;
      CREATE POLICY tenant_rows ON records USING (tenant = current_user) WITH CHECK (tenant = current_user);
      CREATE TABLE audit (id int);
      CREATE FUNCTION log_insert() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN INSERT INTO audit VALUES (NEW.id); RETURN NEW; END $$;
      CREATE TRIGGER logged AFTER INSERT ON records FOR EACH ROW EXECUTE FUNCTION log_insert();
      GRANT SELECT, INSERT ON records, audit TO ${user};
    `)
  } finally { await tpl.close() }
  await admin.query('ALTER DATABASE slot_template WITH ALLOW_CONNECTIONS false IS_TEMPLATE true')
  await admin.query(`CREATE DATABASE ${database} TEMPLATE slot_template`)
}

async function clean(pg: PgConn): Promise<void> {
  const result = await pg.query(`SELECT (SELECT count(*) FROM records), (SELECT count(*) FROM audit),
    to_regclass('pg_temp.scratch_rows') IS NULL`)
  assert.deepEqual(result.rows, [['0', '0', 't']], 'cross-test state leak')
  assert.equal(result.txStatus, 'T')
}

async function exercise(pg: PgConn, proxy: NativeProxy): Promise<void> {
  await clean(pg)
  await pg.query('INSERT INTO records(id) VALUES (99)')
  await assert.rejects(clean(pg), /cross-test state leak/) // planted missing RESET
  await proxy.reset()
  for (let i = 0; i < 50; i++) {
    await clean(pg)
    await pg.queryParams('INSERT INTO records(id) VALUES ($1)', [String(i + 1)])
    await pg.query('BEGIN; INSERT INTO records(id) VALUES (100); COMMIT; CREATE TEMP TABLE scratch_rows(id int)')
    await pg.query('BEGIN; BEGIN; INSERT INTO records(id) VALUES (101); ROLLBACK; COMMIT')
    const rows = await pg.query('SELECT id FROM records JOIN audit USING (id) ORDER BY id')
    assert.deepEqual(rows.rows, [[String(i + 1)], ['100']])
    assert.equal((await pg.query("SELECT to_regclass('pg_temp.scratch_rows') IS NOT NULL")).rows[0]?.[0], 't')
    await proxy.reset()
  }
  await clean(pg)
  const stats = await proxy.stats()
  assert.equal(stats.resets, 51)
  assert.equal(stats.tx_depth, 0)
  assert.equal(stats.state, 'T')
  assert.ok(stats.p95_us > 0 && stats.avg_us > 0)
}

async function guards(pg: PgConn, proxy: NativeProxy): Promise<void> {
  for (const sql of ['LISTEN channel', 'NOTIFY channel', 'SET search_path TO public', 'SELECT pg_advisory_lock(1)', 'RELEASE siso_slot']) {
    await assert.rejects(pg.query(sql), /0A000/)
  }
  await assert.rejects(pg.queryParams('SELECT pg_advisory_lock($1)', ['1']), /0A000/)
  await assert.rejects(pg.query('INSERT INTO records(id) VALUES (10); /* hidden */ COMMIT AND CHAIN'), /0A000/)
  await clean(pg)
  await pg.query('COMMIT')
  await pg.queryParams('BEGIN', [])
  await pg.queryParams('INSERT INTO records(id) VALUES ($1)', ['50'])
  assert.equal((await proxy.stats()).tx_depth, 1)
  await pg.queryParams('COMMIT', [])
  assert.deepEqual((await pg.query('SELECT id FROM records')).rows, [['50']])
  await proxy.reset()
  await clean(pg)
  await pg.queryParams('BEGIN', [])
  await pg.queryParams('INSERT INTO records(id) VALUES ($1)', ['78'])
  await pg.queryParams('ROLLBACK', [])
  await clean(pg)
  await pg.query('BEGIN')
  await assert.rejects(pg.query("INSERT INTO records VALUES (55, 'postgres')"), /42501/)
  assert.equal((await proxy.stats()).state, 'E')
  await assert.rejects(proxy.reset(), /not in T state/)
  await pg.query('ROLLBACK')
  await clean(pg)
}

async function benchmark(admin: PgConn, proxy: NativeProxy) {
  const files: number[] = [], resets: number[] = [], internal: number[] = []
  for (let i = 0; i < 20; i++) {
    const start = performance.now()
    await admin.query('CREATE DATABASE bench_worker TEMPLATE slot_template STRATEGY FILE_COPY')
    await admin.query('DROP DATABASE bench_worker')
    files.push(performance.now() - start)
  }
  for (let i = 0; i < 20; i++) {
    const start = performance.now()
    internal.push(await proxy.reset())
    resets.push(performance.now() - start)
  }
  const mean = (xs: number[]): number => xs.reduce((sum, x) => sum + x, 0) / xs.length
  const median = (xs: number[]): number => mean(xs.toSorted((a, b) => a - b).slice(9, 11))
  return {
    pg16_file_copy_ms: mean(files), pg16_proxy_reset_ms: mean(resets), speedup_x: mean(files) / mean(resets),
    median_file_ms: median(files), median_reset_ms: median(resets), median_internal_us: median(internal),
    mean_internal_us: mean(internal), max_internal_us: Math.max(...internal),
  }
}

test('PG16 rollback boundary, planted leak, error state and 20 paired reset costs', async (t) => {
  const ctl = findPgBin('pg_ctl')
  assert.ok(ctl)
  const bin = dirname(ctl)
  const root = mkdtempSync('/tmp/pg-native-'), data = join(root, 'data')
  try {
    await initCluster(bin, data)
    const port = await freePort()
    // initdb -A trust is for the private Unix socket. Limit TCP to this worker's unprivileged role.
    writeFileSync(join(data, 'pg_hba.conf'), `local all postgres trust\nhost ${database} ${user} ${host}/32 trust\n`)
    setInstance(data, root, port)
    appendFileSync(join(data, 'instance.conf'), `listen_addresses = '${host}'\n`)
    await pgCtl(bin, data, 'start')
    const admin = await PgConn.connect({ socketDir: root, port, database: 'postgres' })
    try {
      const version = (await admin.query('SHOW server_version')).rows[0]?.[0] ?? ''
      assert.match(version, /^16\./)
      await seed(admin, root, port)
      const proxy = await startProxy(binary, port, database, user)
      try {
        // libpq negotiates SSL before its v3 StartupMessage. Terminate must leave the backend warm.
        const { stdout } = await run(join(bin, 'psql'), ['-XAt', '-h', host, '-p', String(proxy.port), '-U', user,
          '-d', database, '-c', 'SELECT pg_backend_pid()'], { env: { ...process.env, PGSSLMODE: 'prefer' } })
        const server = await bridge(root, proxy.port)
        try {
          const pg = await PgConn.connect({ socketDir: root, port: 1, database, user })
          try {
            await exercise(pg, proxy)
            await guards(pg, proxy)
            const timing = await benchmark(admin, proxy)
            t.diagnostic(JSON.stringify({ version, ...timing, stats: await proxy.stats(), binary_bytes: statSync(binary).size }))
            const pid = (await pg.query('SELECT pg_backend_pid()')).rows[0]?.[0]
            assert.ok(pid)
            assert.equal(pid, stdout.trim())
            await admin.queryParams('SELECT pg_terminate_backend($1, 5000)', [pid])
            await assert.rejects(proxy.reset(), /ERR/)
            assert.equal((await proxy.stats()).state, '!')
            await assert.rejects(proxy.reset(), /poisoned/)
          } finally { await pg.close() }
        } finally { server.close() }
      } finally { await proxy.close() }
      // The superuser sees through RLS. Only the template sentinel may have survived.
      const observer = await PgConn.connect({ socketDir: root, port, database })
      try {
        const rows = await observer.query('SELECT id, (SELECT count(*) FROM audit) FROM records')
        assert.deepEqual(rows.rows, [['-1', '0']])
      } finally { await observer.close() }
    } finally { await admin.close() }
  } finally {
    if (existsSync(join(data, 'postmaster.pid'))) await pgCtl(bin, data, '-m', 'immediate', 'stop')
    rmSync(root, { recursive: true, force: true })
  }
})
