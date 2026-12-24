// pull-deploy's rules, judged without starting a process. The real run, with real apps, archives and a restore: pull-deploy-real.test.ts.
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { packTarGz } from '../archive/index.ts'
import { makeTmp, must, put } from '../../test-support/harness.ts'
import * as pd from './pull-deploy.ts'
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

const DOMAIN = 'app.acme.test'
const releasesOf = (root: string): string[] => readdirSync(join(root, 'releases')).toSorted()

const baseConfig = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: pd.CONFIG_SCHEMA, app: 'acme-web', domain: DOMAIN, source: { owner: 'acme', repo: 'web' }, allowedSources: ['acme/web'],
  publicKeyFile: '/etc/acme-web/release.pub', root: '/srv/acme-web', units: { nodeBin: process.execPath }, ...over,
})
const cfgOf = (over: Record<string, unknown> = {}): pd.DeployConfig => okv(pd.parseDeployConfig(JSON.stringify(baseConfig(over))))

function registerGateTests(): void {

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

test('a foreign app (P8) and an artifact one byte over the cap (P9) are refused before a byte of it is fetched; the cap itself is fetched', async (t) => {
  const k = keys(), root = makeTmp(t, 'pull-refuse')
  put(root, { 'app/server.mjs': 'x' })
  const poll = async (app: string, spare?: number): Promise<{ r: pd.PollResult; fetched: string[] }> => {
    const p = okv(pd.packRelease(join(root, 'app'), { app, version: '2.0.0', commit: commitFor(app), repo: 'acme/web', tag: 'v2.0.0',
      privateKeyPem: k.priv }))
    const text = pd.renderManifest(p.manifest), fetched: string[] = []
    const never = (): never => assert.fail('nothing may start')
    const io: pd.PollIo = { startSlot: never, stopSlot: never, switchTraffic: never, get: never, sleep: never,
      readText: (f) => (f === '/etc/release.pub' ? k.pub : null), now: () => '', log: () => {},
      fetchBytes: async (url) => {
        fetched.push(url)
        if (url.endsWith('.tar.gz')) throw new Error('fetched')
        return Buffer.from(url.endsWith('.sig') ? pd.signManifest(text, k.priv) : text)
      } }
    const cap = spare === undefined ? {} : { maxArtifactBytes: p.manifest.artifact.bytes + spare }
    const r = await pd.pollOnce(cfgOf({ root: join(root, `srv-${app}-${String(spare)}`), publicKeyFile: '/etc/release.pub', ...cap }), io)
    return { r, fetched: fetched.filter((u) => u.endsWith('.tar.gz')) }
  }
  const foreign = await poll('acme-wec'), over = await poll('acme-web', -1), exact = await poll('acme-web', 0)
  assert.deepEqual([foreign.r.outcome, foreign.r.exit, foreign.fetched.length], ['rejected', 1, 0], foreign.r.detail)
  assert.match(foreign.r.detail, /manifest is for acme-wec, this box runs acme-web/)
  assert.deepEqual([over.r.outcome, over.r.exit, over.fetched.length], ['rejected', 1, 0], over.r.detail)
  assert.match(over.r.detail, /artifact is (\d+) bytes, over maxArtifactBytes \d+/)
  assert.equal(exact.fetched.length, 1, exact.r.detail)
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
}

function registerInfraTests(): void {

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
  registerGateTests()
  registerUnitTests()
  registerInfraTests()
})
