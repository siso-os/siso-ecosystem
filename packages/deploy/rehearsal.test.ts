// P17: a real deploy rehearsal, the production topology on loopback. No stand-in proxy and no rendered-only drill: a real
// Caddy (2.11.x, static config) fronts a real kamal-proxy (v0.10.4), which pollOnce drives with the exact argv pull-deploy
// ships (kamalProxyArgv) to move traffic between two real app versions under a request loop; a planted bad release ends
// rolled back with the good one still serving; a wrongly signed manifest is refused; then the box's own rendered restore
// drill runs with a real restic against a real PG16, and the snapshot is restored into a fresh cluster whose row counts
// equal the source. Caddy is not the switch: a Caddy /load reload drops in-flight connections (measured: ~7 in 3.7k
// requests over 20 reloads), which is why the box swaps through kamal-proxy. Caddy, kamal-proxy, restic and PG16 are
// required host tools (CADDY_BIN, KAMAL_PROXY_BIN, RESTIC_BIN, PG_BIN): missing is a failure, never a skip. Every process
// and temp dir it starts is stopped and removed in t.after.
import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { accessSync, chmodSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { findPgBin, TempCluster } from '../db/index.ts'
import { findHostTool } from '../host/index.ts'
import { loopbackPorts, makeTmp, must, put } from '../../test-support/harness.ts'
import * as pd from './pull-deploy.ts'

const DOMAIN = 'app.acme.test'
const SERVER = `import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
const meta = JSON.parse(readFileSync(new URL('./meta.json', import.meta.url), 'utf8'))
const server = createServer((req, res) => {
  if (req.url === '/up') { res.writeHead(meta.up); res.end('up'); return }
  if (req.url === '/healthz') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ version: meta.smokeVersion ?? meta.version })); return }
  res.writeHead(200, { 'content-type': 'text/plain' }); res.end('hello from ' + meta.version)
})
server.listen(Number(process.env.PORT), '127.0.0.1')
process.on('SIGTERM', () => { server.close(() => process.exit(0)); server.closeIdleConnections() })
`
const okv = <T>(p: { ok: true; value: T } | { ok: false; error: string }): T => { if (!p.ok) assert.fail(p.error); return p.value }

const caddyBin = (): string => must(findHostTool('caddy', 'CADDY_BIN', { dir: 'caddy', inner: () => 'caddy' }), 'caddy 2.11.x (set CADDY_BIN): a required host tool, never a skip')
const REPO = join(import.meta.dirname, '..', '..')
/** envVar, then PATH, then the extra paths; a candidate counts only if `<bin> version` exits 0 (restic and kamal-proxy
 *  have no --version). */
function findBin(bin: string, envVar: string, extra: readonly string[] = []): string | null {
  const works = (p: string): boolean => { try { accessSync(p, constants.X_OK) } catch { return false } return spawnSync(p, ['version'], { encoding: 'utf8', timeout: 10_000 }).status === 0 }
  const fromEnv = process.env[envVar]
  if (fromEnv && works(fromEnv)) return fromEnv
  const onPath = (process.env['PATH'] ?? '').split(delimiter).filter((d) => d !== '' && !d.includes('mise/shims')).map((d) => join(d, bin))
  return [...onPath, ...extra].find(works) ?? null
}
const resticBin = (): string => must(findBin('restic', 'RESTIC_BIN'), 'restic (set RESTIC_BIN): a required host tool, never a skip')
const kamalBin = (): string => must(findBin('kamal-proxy', 'KAMAL_PROXY_BIN', [join(REPO, '.siso', 'tools', 'kamal-proxy')]),
  'kamal-proxy v0.10.4 (go install github.com/basecamp/kamal-proxy/cmd/kamal-proxy@v0.10.4; set KAMAL_PROXY_BIN): a required host tool, never a skip')
const pgBin = (): string => must(findPgBin(), 'PG16 binaries (pg_ctl, initdb, psql 16.x; set PG_BIN): a required host tool, never a skip')

async function waitFor(what: string, ok: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 400; i++) { if (await ok()) return; await delay(25) }
  throw new Error(`${what} never came up`)
}
async function stopChild(c: ChildProcess): Promise<void> {
  if (c.exitCode !== null || c.signalCode !== null) return
  await new Promise<void>((r) => { c.once('exit', () => r()); c.kill('SIGTERM') })
}

/** A real Caddy on loopback with a STATIC config: the public front, reverse-proxying to kamal-proxy as on the box. */
async function startCaddy(t: TestContext, dir: string, upstream: number): Promise<number> {
  const [port = 0, admin = 0] = await loopbackPorts(2)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'Caddyfile'), `{\n\tadmin 127.0.0.1:${admin}\n\tauto_https off\n\tpersist_config off\n}\nhttp://${DOMAIN}:${port} {\n\tbind 127.0.0.1\n\treverse_proxy 127.0.0.1:${upstream}\n}\n`)
  const env = { PATH: process.env['PATH'] ?? '', HOME: dir, XDG_DATA_HOME: join(dir, 'data'), XDG_CONFIG_HOME: join(dir, 'config') }
  const child = spawn(caddyBin(), ['run', '--config', join(dir, 'Caddyfile'), '--adapter', 'caddyfile'], { env, stdio: 'ignore' })
  t.after(() => stopChild(child))
  await waitFor('caddy', async () => (await pd.httpGet(`http://127.0.0.1:${admin}/config/`, 500, null)).status === 200)
  return port
}

/** A real kamal-proxy started with pull-deploy's own `run` argv; its socket and state live under `dir`. */
async function startKamal(t: TestContext, dir: string, cfg: pd.DeployConfig): Promise<{ exec(argv: readonly string[]): Promise<void> }> {
  mkdirSync(dir, { recursive: true })
  const bin = kamalBin()
  const env = { PATH: process.env['PATH'] ?? '', HOME: dir, XDG_RUNTIME_DIR: dir, KAMAL_PROXY_SOCKET: join(dir, 'kamal-proxy.sock') }
  const child = spawn(bin, [...pd.kamalProxyArgv(cfg).run], { env, stdio: 'ignore' })
  t.after(() => stopChild(child))
  await waitFor('kamal-proxy', async () => (await pd.httpGet(`http://127.0.0.1:${cfg.proxy.httpPort}/`, 500, DOMAIN)).status !== 0)
  return {
    exec: (argv) => new Promise<void>((resolve, reject) => {
      execFile(bin, [...argv], { env, timeout: 120_000 }, (err, stdout, stderr) => { if (err) reject(new Error(`kamal-proxy ${argv[0] ?? ''}: ${err.message} ${stdout}${stderr}`)); else resolve() })
    }),
  }
}

test('P17 rehearsal: real Caddy -> kamal-proxy swap with zero refused requests, bad release rolled back, unsigned refused, restic + PG16 restore counts equal', async (t) => {
  const tmp = makeTmp(t, 'rehearsal')
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pub = publicKey.export({ type: 'spki', format: 'pem' }).toString(), priv = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const [blue = 0, green = 0, http = 0, https = 0] = await loopbackPorts(4)
  put(tmp, { 'etc/release.pub': pub, 'etc/release-config.json': JSON.stringify({ schema: 'siso.release-config/2', killSwitch: { global: false, backends: [], brands: [] }, caps: { maxCommits: 60, maxMigrations: 8 }, flags: [] }) })
  const root = join(tmp, 'srv'), store = join(tmp, 'store')

  // The box's own rendered drill, run for real: PG16 dump -> restic backup -> check --read-data -> restore -> row counts.
  // It shares nothing with the deploy half (own clusters, own restic repo, own ports), so it runs as a child while the
  // swap is rehearsed below and is awaited and asserted after it.
  const bin = pgBin(), restic = resticBin()
  // The clusters live outside `tmp`: makeTmp's rm runs first among the after hooks, and a cluster whose data dir is gone
  // can no longer be stopped by pg_ctl. One hook stops every cluster, then removes their base.
  const pgBase = mkdtempSync(join(tmpdir(), 'bedrock-rehearsal-pg-'))
  const clusters: TempCluster[] = []
  const drillAbort = new AbortController()
  t.after(() => { drillAbort.abort(); for (const c of clusters) c.stop(); rmSync(pgBase, { recursive: true, force: true }) })
  const source = new TempCluster(bin, { baseDir: pgBase, port: 55_431 })
  clusters.push(source)
  source.start()
  const psql = (cl: TempCluster, db: string, sql: string): string => {
    const r = spawnSync(join(bin, 'psql'), ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-h', cl.socketDir, '-p', String(cl.port), '-U', 'postgres', '-d', db, '-c', sql], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  psql(source, 'postgres', 'CREATE DATABASE app')
  psql(source, 'app', 'CREATE TABLE orders (id bigint PRIMARY KEY, total_cents bigint NOT NULL); INSERT INTO orders SELECT g, g * 100 FROM generate_series(1, 1234) g; CREATE TABLE creators (id bigint PRIMARY KEY); INSERT INTO creators SELECT generate_series(1, 56)')
  put(tmp, {
    'etc/pg_service.conf': `[app]\nhost=${source.socketDir}\nport=${source.port}\ndbname=app\nuser=postgres\n`,
    'etc/restic-pass': `${randomUUID()}\n`,
  })
  chmodSync(join(tmp, 'etc', 'restic-pass'), 0o600)
  const drillCfg = okv(pd.parseDeployConfig(JSON.stringify({
    schema: pd.CONFIG_SCHEMA, app: 'acme-web', domain: DOMAIN, source: { owner: 'acme', repo: 'web' }, allowedSources: ['acme/web'], publicKeyFile: join(tmp, 'etc', 'release.pub'), root,
    backup: { kind: 'postgres', database: 'app', minRows: { orders: 1000, creators: 50 }, repository: join(tmp, 'restic-repo'), passwordFile: join(tmp, 'etc', 'restic-pass') },
  })))
  const script = must(pd.renderDrill(drillCfg), 'a postgres backup config renders a drill')
  writeFileSync(join(tmp, 'drill.sh'), script, { mode: 0o700 })
  const PATH = `${bin}:${join(restic, '..')}:${process.env['PATH'] ?? ''}`
  const drillEnv = { PATH, HOME: tmp, TMPDIR: tmp, PGSERVICEFILE: join(tmp, 'etc', 'pg_service.conf') }
  const drillRun = new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
    execFile('bash', [join(tmp, 'drill.sh')], { env: drillEnv, encoding: 'utf8', timeout: 120_000, signal: drillAbort.signal },
      (error, stdout, stderr) => done({ status: error === null ? 0 : typeof error.code === 'number' ? error.code : null, stdout, stderr }))
  })
  // the FRESH cluster the snapshot is restored into, brought up while the drill runs
  const fresh = new TempCluster(bin, { baseDir: pgBase, port: 55_432 })
  clusters.push(fresh)
  fresh.start()
  psql(fresh, 'postgres', 'CREATE DATABASE app')

  const cfg = okv(pd.parseDeployConfig(JSON.stringify({
    schema: pd.CONFIG_SCHEMA, app: 'acme-web', domain: DOMAIN, source: { owner: 'acme', repo: 'web' }, allowedSources: ['acme/web'],
    publicKeyFile: join(tmp, 'etc', 'release.pub'), root, slots: { blue, green }, proxy: { httpPort: http, httpsPort: https, deploySeconds: 30, drainSeconds: 2 },
    health: { path: '/up', smokePath: '/healthz', attempts: 80, intervalMs: 25, timeoutMs: 1000 }, keepReleases: 3,
    killSwitch: { file: join(tmp, 'etc', 'release-config.json'), backend: 'web', brand: 'acme' },
  })))
  const kamal = await startKamal(t, join(tmp, 'kp'), cfg)
  const caddyPort = await startCaddy(t, join(tmp, 'caddy'), cfg.proxy.httpPort)
  const children = new Map<pd.Slot, ChildProcess>()
  const stopSlot = async (slot: pd.Slot): Promise<void> => {
    const c = children.get(slot)
    children.delete(slot)
    if (c !== undefined) await stopChild(c)
  }
  t.after(async () => { for (const s of pd.SLOTS) await stopSlot(s) })
  const io: pd.PollIo = {
    fetchBytes: async (url, maxBytes) => {
      const bytes = readFileSync(join(store, new URL(url).pathname.replace(/^\/acme\/web\/releases\//, '')))
      if (bytes.byteLength > maxBytes) throw new Error(`over ${maxBytes} bytes`)
      return new Uint8Array(bytes)
    },
    startSlot: async (slot) => {
      await stopSlot(slot)
      const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(cfg.slots[slot]) }
      delete env['NODE_TEST_CONTEXT']
      children.set(slot, spawn(process.execPath, [join(root, `slot-${slot}`, 'server.mjs')], { env, stdio: 'ignore' }))
    },
    stopSlot,
    switchTraffic: (slot) => kamal.exec(pd.kamalProxyArgv(cfg).deploy[slot]),
    get: pd.httpGet,
    sleep: (ms) => delay(ms),
    readText: (p) => { try { return readFileSync(p, 'utf8') } catch { return null } },
    now: () => '2026-12-09T00:00:00.000Z',
    log: () => {},
  }
  const publish = (version: string, o: { up?: number; smokeVersion?: string; signWith?: string } = {}): void => {
    const src = join(tmp, 'src', `${version}-${randomUUID()}`)
    put(src, { 'server.mjs': SERVER, 'meta.json': { version, up: o.up ?? 200, ...(o.smokeVersion === undefined ? {} : { smokeVersion: o.smokeVersion }) } })
    const commit = createHash('sha256').update(version).digest('hex').slice(0, 40)
    const packed = okv(pd.packRelease(src, { app: 'acme-web', version, commit, repo: 'acme/web', tag: `v${version}`, privateKeyPem: priv }))
    const text = pd.renderManifest(packed.manifest)
    put(store, { [`download/v${version}/${packed.assetName}`]: '', 'latest/download/manifest.json': text, 'latest/download/manifest.json.sig': `${pd.signManifest(text, o.signWith ?? priv)}\n` })
    writeFileSync(join(store, 'download', `v${version}`, packed.assetName), packed.artifact)
  }
  const viaCaddy = (path = '/'): Promise<pd.HttpResult> => pd.httpGet(`http://127.0.0.1:${caddyPort}${path}`, 2000, DOMAIN)

  publish('1.0.0')
  const first = await pd.pollOnce(cfg, io)
  assert.equal(first.outcome, 'deployed', first.detail)
  assert.equal((await viaCaddy()).body, 'hello from 1.0.0')

  // v1 -> v2 under a request loop through Caddy and kamal-proxy: not one refused or failed request across the swap.
  publish('1.1.0')
  const seen: string[] = [], failed: string[] = []
  const ctl = { stop: false }
  const load = (async () => { while (!ctl.stop) { const r = await viaCaddy(); if (r.status === 200) seen.push(r.body); else failed.push(`${r.status} ${r.error ?? ''}`) } })()
  const second = await pd.pollOnce(cfg, io)
  await delay(150)
  ctl.stop = true
  await load
  assert.equal(second.outcome, 'deployed', second.detail)
  assert.deepEqual(failed, [], `requests refused or failed across the kamal-proxy swap: ${failed.slice(0, 5).join('; ')}`)
  assert.ok(seen.length >= 20, `the loop ran (${seen.length} requests)`)
  assert.ok(seen.includes('hello from 1.0.0') && seen.at(-1) === 'hello from 1.1.0', 'both versions served, the new one last')
  assert.equal(seen.slice(seen.indexOf('hello from 1.1.0')).every((b) => b === 'hello from 1.1.0'), true, 'never flipped back')

  // A planted bad v1.2.0 (its smoke reports the wrong version) is rolled back; v1.1.0 keeps serving through Caddy.
  publish('1.2.0', { smokeVersion: '9.9.9' })
  const bad = await pd.pollOnce(cfg, io)
  assert.equal(bad.outcome, 'rolled-back', bad.detail)
  assert.equal((await viaCaddy()).body, 'hello from 1.1.0')

  // An unsigned (wrongly signed) manifest is refused before anything is fetched or started.
  const other = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  publish('1.3.0', { signWith: other })
  const unsigned = await pd.pollOnce(cfg, io)
  assert.equal(unsigned.outcome, 'rejected', unsigned.detail)
  assert.match(unsigned.detail, /signature/i)
  assert.equal((await viaCaddy()).body, 'hello from 1.1.0')

  // The drill started above: it passed its own checks, end to end.
  const drill = await drillRun
  assert.equal(drill.status, 0, `${drill.stdout}${drill.stderr}`)
  assert.match(drill.stdout, /drill: orders 1234 rows restored/)
  assert.match(drill.stdout, /drill: creators 56 rows restored/)
  assert.match(drill.stdout, /drill: OK snapshot [0-9a-f]{8}/)

  // The snapshot restored into the FRESH cluster: same row counts as the source, table by table.
  const out = join(tmp, 'restored')
  const rr = spawnSync(restic, ['--no-cache', 'restore', 'latest', '--target', out], { env: { ...drillEnv, RESTIC_REPOSITORY: join(tmp, 'restic-repo'), RESTIC_PASSWORD_FILE: join(tmp, 'etc', 'restic-pass') }, encoding: 'utf8' })
  assert.equal(rr.status, 0, rr.stderr)
  const dump = must(spawnSync('find', [out, '-name', 'db.pgdump', '-type', 'f'], { encoding: 'utf8' }).stdout.trim().split('\n')[0], 'the snapshot holds db.pgdump')
  const restore = spawnSync(join(bin, 'pg_restore'), ['--no-owner', '-h', fresh.socketDir, '-p', String(fresh.port), '-U', 'postgres', '-d', 'app', dump], { encoding: 'utf8' })
  assert.equal(restore.status, 0, restore.stderr)
  for (const sql of ['SELECT count(*) FROM orders', 'SELECT count(*) FROM creators']) assert.equal(psql(fresh, 'app', sql), psql(source, 'app', sql), sql)
  assert.equal(psql(fresh, 'app', 'SELECT sum(total_cents) FROM orders'), psql(source, 'app', 'SELECT sum(total_cents) FROM orders'))
})
