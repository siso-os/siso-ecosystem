// pull-deploy: the $0, GitHub-first way a VPS takes a release. The box reaches out; nothing reaches in: no inbound
// deploy port, no SSH key in CI, no paid control plane, no R2. CI publishes a GitHub Release (a deterministic .tar.gz,
// manifest.json and manifest.json.sig, an Ed25519 signature); a systemd timer on the box runs `poll`, which
//   0. refuses every forward move while the release-gate kill switch covers this app (global, backend or brand level),
//      before any network call; `rollback` never reads the switch, so the way back is always open
//   1. fetches manifest.json + .sig from https://github.com/<owner>/<repo>/releases/latest/download/ (redirects only to
//      GitHub's https asset hosts), verifies the signature with the one public key the box holds, parses strictly
//   2. refuses anything not strictly newer (monotonic semver); a version or commit seen before with other bytes is a
//      tag mutation and is refused; a release that failed its health gate, or was rolled back, is never retried
//   3. accepts only a tag-pinned https://github.com/<owner>/<repo>/releases/download/<tag>/<asset> of an allowed repo,
//      then checks length and SHA-256 BEFORE unpacking a byte (packages/archive/ustar.ts unpacks fail-closed)
//   4. starts the release on the idle blue/green slot and health-gates it there: a release that never answers never
//      takes traffic and never moves `current`
//   5. swaps `current` atomically (symlink + rename), moves traffic (kamal-proxy deploy: health-checked, drained),
//      then smoke-checks the public path for the new version; a failure rolls symlink and traffic back to the previous
//      healthy release, stops the new slot, records the release as failed and exits non-zero
// R2 is only ever an optional restic backup target for a client (renderDrill), never a release source.
// The generators (render) write the Caddyfile, kamal-proxy argv, systemd units + timers, polkit rule, slot env files,
// restic restore drill and release workflow; each passes its validator before a file is written.
import { execFile } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign as cryptoSign, timingSafeEqual, verify as cryptoVerify } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync, writeSync, realpathSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { err, ok, type Parsed } from '../contract/index.ts'
import { findSecrets, isRecord, parseStrictJson, redact, shape, unknownKeys } from '../contract/contract.api.ts'
import { formatProbe, probeTool } from '../host/index.ts'
import { RetryBudget, retry, withWideEvent, type WideEventRecord } from '../contract/reliability.api.ts'
import { collectDir, packTarGz, readTarGz, TAR_LIMITS, unsafePath, writeEntries } from '../archive/index.ts'
import { activeLevels, killedFor, loadReleaseConfig } from './release-gate.ts'

// ---------------------------------------------------------------------------------------------------------- names
export const SLOTS = ['blue', 'green'] as const
export type Slot = (typeof SLOTS)[number]
export const otherSlot = (s: Slot): Slot => (s === 'blue' ? 'green' : 'blue')

export const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/
const OWNER = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/
const REPO = /^[a-z0-9_.-]{1,100}$/
const TAG = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/
const ASSET = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,254}$/
export const SHA256_HEX = /^[0-9a-f]{64}$/
const COMMIT = /^[0-9a-f]{40}$/
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const ABS = /^\/(?:[A-Za-z0-9._@+-]+\/)*[A-Za-z0-9._@+-]+$/
const URL_PATH = /^\/[A-Za-z0-9._~/-]{0,200}$/
const UNIX_USER = /^[a-z_][a-z0-9_-]{0,31}$/
const SOURCE_ID = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/

export const GITHUB_HOST = 'github.com'
export const GITHUB_ASSET_HOSTS = ['objects.githubusercontent.com', 'release-assets.githubusercontent.com', 'github-releases.githubusercontent.com'] as const
export const MANIFEST_ASSET = 'manifest.json'
export const SIGNATURE_ASSET = 'manifest.json.sig'
export const MANIFEST_MAX_BYTES = 16 * 1024

const absOk = (p: string): boolean => ABS.test(p) && !p.split('/').some((s) => s === '.' || s === '..')

// ------------------------------------------------------------------------------------------------- release URLs
export interface ReleaseUrl { readonly owner: string; readonly repo: string; readonly tag: string | null; readonly asset: string }

/** A GitHub release-asset URL, canonical and strict: https, github.com, no port/credentials/query/fragment/escapes. */
export function parseReleaseUrl(raw: unknown): Parsed<ReleaseUrl> {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return err('release URL must be a non-empty string of at most 2048 chars')
  if (/[^\x21-\x7e]/.test(raw) || raw.includes('\\') || raw.includes('%')) return err('release URL has whitespace, control, non-ASCII, backslash or percent-encoded characters')
  let u: URL
  try { u = new URL(raw) } catch { return err('release URL does not parse') }
  if (u.protocol !== 'https:') return err(`release URL must use https:, not ${u.protocol}`)
  if (u.username !== '' || u.password !== '') return err('release URL carries credentials')
  if (u.hostname !== GITHUB_HOST) return err(`release URL host must be ${GITHUB_HOST}, not ${u.hostname}`)
  if (u.port !== '') return err(`release URL names port ${u.port}`)
  if (u.search !== '' || u.hash !== '' || raw.includes('?') || raw.includes('#')) return err('release URL has a query or fragment')
  if (u.href !== raw) return err(`release URL is not canonical (it normalizes to ${u.href})`)
  const p = u.pathname.split('/')
  const owner = (p[1] ?? '').toLowerCase(), repo = (p[2] ?? '').toLowerCase()
  if (!OWNER.test(owner) || !REPO.test(repo) || repo === '.' || repo === '..') return err('release URL owner/repo is malformed')
  if (p.length === 7 && p[3] === 'releases' && p[4] === 'download') {
    const tag = p[5] ?? '', asset = p[6] ?? ''
    if (!TAG.test(tag) || !ASSET.test(asset)) return err('release URL tag or asset name is malformed')
    return ok({ owner, repo, tag, asset })
  }
  if (p.length === 7 && p[3] === 'releases' && p[4] === 'latest' && p[5] === 'download') {
    const asset = p[6] ?? ''
    if (!ASSET.test(asset)) return err('release URL asset name is malformed')
    return ok({ owner, repo, tag: null, asset })
  }
  return err('release URL path must be /<owner>/<repo>/releases/download/<tag>/<asset> (manifest: releases/latest/download/<asset>)')
}

export const sourceAllowed = (u: ReleaseUrl, allowedSources: readonly string[]): boolean => allowedSources.some((s) => s.toLowerCase() === `${u.owner}/${u.repo}`)

/** The artifact URL: a tag-pinned (never `latest`) release asset of an allowed owner/repo. */
export function checkArtifactUrl(url: unknown, allowedSources: readonly string[]): Parsed<ReleaseUrl> {
  const u = parseReleaseUrl(url)
  if (!u.ok) return u
  if (u.value.tag === null) return err('artifact URL must pin a tag (releases/download/<tag>/...), never releases/latest')
  if (!sourceAllowed(u.value, allowedSources)) return err(`artifact source ${u.value.owner}/${u.value.repo} is not in allowedSources`)
  return u
}

// ---------------------------------------------------------------------------------------------------- versions
const SEMVER = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})(?:-((?:0|[1-9][0-9]{0,8}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]{0,8}|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?$/
export const isVersion = (v: unknown): v is string => typeof v === 'string' && v.length <= 64 && SEMVER.test(v)

function compareDigits(a: string, b: string): number {
  if (a.length !== b.length) return Math.sign(a.length - b.length)
  return a === b ? 0 : a < b ? -1 : 1
}

/** SemVer 2.0 precedence (no build metadata: two artifacts must never share a precedence). */
export function compareVersions(a: string, b: string): number {
  const pa = SEMVER.exec(a), pb = SEMVER.exec(b)
  if (pa === null || pb === null) throw new Error(`not a version: ${pa === null ? a : b}`)
  for (let i = 1; i <= 3; i++) {
    const d = compareDigits(pa[i] ?? '', pb[i] ?? '')
    if (d !== 0) return d
  }
  const ra = pa[4], rb = pb[4]
  if (ra === undefined || rb === undefined) return ra === rb ? 0 : ra === undefined ? 1 : -1
  const xa = ra.split('.'), xb = rb.split('.')
  for (let i = 0; i < Math.min(xa.length, xb.length); i++) {
    const x = xa[i] ?? '', y = xb[i] ?? ''
    const nx = /^[0-9]+$/.test(x), ny = /^[0-9]+$/.test(y)
    if (nx && ny) { const d = compareDigits(x, y); if (d !== 0) return d; continue }
    if (nx !== ny) return nx ? -1 : 1
    if (x !== y) return x < y ? -1 : 1
  }
  return Math.sign(xa.length - xb.length)
}

// ---------------------------------------------------------------------------------------------------- manifest
export const MANIFEST_SCHEMA = 'siso.release-manifest/1'
export interface Artifact { readonly url: string; readonly sha256: string; readonly bytes: number }
export interface ReleaseManifest { readonly schema: typeof MANIFEST_SCHEMA; readonly app: string; readonly version: string; readonly commit: string; readonly artifact: Artifact }

export function parseManifest(text: string): Parsed<ReleaseManifest> {
  const j = parseStrictJson(text, { maxBytes: MANIFEST_MAX_BYTES, maxDepth: 4 })
  if (!j.ok) return err(`manifest: ${j.error}`)
  const m = j.value
  if (!isRecord(m)) return err('manifest must be a JSON object')
  const extra = unknownKeys(m, ['schema', 'app', 'version', 'commit', 'artifact'])
  if (extra.length > 0) return err(`manifest has unknown keys: ${extra.join(', ')}`)
  if (m['schema'] !== MANIFEST_SCHEMA) return err(`manifest schema must be ${MANIFEST_SCHEMA}`)
  const app = m['app'], version = m['version'], commit = m['commit'], a = m['artifact']
  if (typeof app !== 'string' || !SLUG.test(app)) return err('manifest app must be a slug')
  if (!isVersion(version)) return err('manifest version must be MAJOR.MINOR.PATCH[-PRERELEASE] (no build metadata)')
  if (typeof commit !== 'string' || !COMMIT.test(commit)) return err('manifest commit must be a 40-char lowercase hex git SHA')
  if (!isRecord(a)) return err('manifest artifact must be an object')
  const extraA = unknownKeys(a, ['url', 'sha256', 'bytes'])
  if (extraA.length > 0) return err(`manifest artifact has unknown keys: ${extraA.join(', ')}`)
  const url = a['url'], sha256 = a['sha256'], bytes = a['bytes']
  const u = parseReleaseUrl(url)
  if (!u.ok) return err(`manifest artifact: ${u.error}`)
  if (typeof sha256 !== 'string' || !SHA256_HEX.test(sha256)) return err('manifest artifact sha256 must be 64 lowercase hex chars')
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 1) return err('manifest artifact bytes must be a positive integer')
  return ok({ schema: MANIFEST_SCHEMA, app, version, commit, artifact: { url: url as string, sha256, bytes } })
}

/** Canonical manifest text (fixed key order): the exact bytes CI signs and the box verifies. */
export const renderManifest = (m: ReleaseManifest): string =>
  `${JSON.stringify({ schema: m.schema, app: m.app, version: m.version, commit: m.commit, artifact: { url: m.artifact.url, sha256: m.artifact.sha256, bytes: m.artifact.bytes } }, null, 2)}\n`

export function signManifest(text: string, privateKeyPem: string): string {
  const key = createPrivateKey(privateKeyPem)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('the signing key must be Ed25519')
  return cryptoSign(null, Buffer.from(text, 'utf8'), key).toString('base64')
}

export function verifyManifestSignature(text: string, signatureB64: string, publicKeyPem: string): Parsed<true> {
  let key
  try { key = createPublicKey(publicKeyPem) } catch { return err('the box public key does not parse') }
  if (key.asymmetricKeyType !== 'ed25519') return err(`the box public key must be Ed25519, not ${key.asymmetricKeyType ?? 'unknown'}`)
  const sig = signatureB64.trim()
  if (!/^[A-Za-z0-9+/]{86}==$/.test(sig)) return err('the signature must be 64 bytes of base64')
  return cryptoVerify(null, Buffer.from(text, 'utf8'), key, Buffer.from(sig, 'base64')) ? ok(true) : err('manifest signature does not verify against the box public key')
}

export const keyFingerprint = (publicKeyPem: string): string =>
  createHash('sha256').update(createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16)

export interface VerifiedArtifact { readonly source: ReleaseUrl; readonly sha256: string; readonly bytes: number }

/**
 * The bytes are the release, or not. Mandatory pinned SHA-256 (64 lowercase hex; empty or missing refuses), the
 * manifest must name the same SHA-256 and length, the URL must be a tag-pinned https GitHub release asset of an
 * allowed repo, and the digest is compared in constant time. Runs before a single byte is unpacked.
 */
export function verifyReleaseArtifact(manifest: ReleaseManifest, bytes: Uint8Array, expectedSha256: string, allowedSources: readonly string[]): Parsed<VerifiedArtifact> {
  const source = checkArtifactUrl(manifest.artifact.url, allowedSources)
  if (!source.ok) return source
  if (typeof expectedSha256 !== 'string' || !SHA256_HEX.test(expectedSha256)) return err('a pinned SHA-256 is mandatory: 64 lowercase hex chars')
  if (manifest.artifact.sha256 !== expectedSha256) return err('the manifest SHA-256 differs from the pinned SHA-256')
  if (bytes.byteLength !== manifest.artifact.bytes) return err(`artifact is ${bytes.byteLength} bytes, the manifest says ${manifest.artifact.bytes}`)
  const got = createHash('sha256').update(bytes).digest()
  if (!timingSafeEqual(got, Buffer.from(expectedSha256, 'hex'))) return err(`SHA-256 mismatch: got ${got.toString('hex')}, pinned ${expectedSha256}`)
  return ok({ source: source.value, sha256: expectedSha256, bytes: bytes.byteLength })
}

// ------------------------------------------------------------------------------------------------------ ledger
export const LEDGER_SCHEMA = 'siso.pull-deploy-ledger/1'
export const ENTRY_STATUSES = ['live', 'retired', 'failed', 'rolled-back'] as const
export type EntryStatus = (typeof ENTRY_STATUSES)[number]
export interface LedgerEntry { readonly version: string; readonly commit: string; readonly sha256: string; readonly dir: string; readonly status: EntryStatus; readonly at: string; readonly reason: string | null }
export interface Ledger { readonly schema: typeof LEDGER_SCHEMA; readonly current: string | null; readonly previous: string | null; readonly liveSlot: Slot | null; readonly entries: readonly LedgerEntry[] }
export const EMPTY_LEDGER: Ledger = { schema: LEDGER_SCHEMA, current: null, previous: null, liveSlot: null, entries: [] }
const RELEASE_DIR = /^[0-9A-Za-z.-]{5,64}-[0-9a-f]{12}$/

export function parseLedger(text: string): Parsed<Ledger> {
  const j = parseStrictJson(text, { maxBytes: 4 * 1024 * 1024, maxDepth: 6 })
  if (!j.ok) return err(`ledger: ${j.error}`)
  const l = j.value
  if (!isRecord(l) || l['schema'] !== LEDGER_SCHEMA || unknownKeys(l, ['schema', 'current', 'previous', 'liveSlot', 'entries']).length > 0) return err(`ledger is not a ${LEDGER_SCHEMA} object`)
  const entriesRaw = l['entries']
  if (!Array.isArray(entriesRaw)) return err('ledger entries must be a list')
  const entries: LedgerEntry[] = []
  for (const e of entriesRaw) {
    if (!isRecord(e) || unknownKeys(e, ['version', 'commit', 'sha256', 'dir', 'status', 'at', 'reason']).length > 0) return err('ledger entry has unknown keys')
    const { version, commit, sha256, dir, status, at, reason } = { version: e['version'], commit: e['commit'], sha256: e['sha256'], dir: e['dir'], status: e['status'], at: e['at'], reason: e['reason'] }
    if (!isVersion(version) || typeof commit !== 'string' || !COMMIT.test(commit) || typeof sha256 !== 'string' || !SHA256_HEX.test(sha256)) return err('ledger entry version/commit/sha256 malformed')
    if (typeof dir !== 'string' || !RELEASE_DIR.test(dir) || typeof at !== 'string' || !(reason === null || typeof reason === 'string')) return err('ledger entry dir/at/reason malformed')
    if (!ENTRY_STATUSES.includes(status as EntryStatus)) return err('ledger entry status malformed')
    if (entries.some((x) => x.version === version)) return err(`ledger has two entries for ${version}`)
    entries.push({ version, commit, sha256, dir, status: status as EntryStatus, at, reason })
  }
  const current = l['current'], previous = l['previous'], liveSlot = l['liveSlot']
  const known = (v: unknown): v is string | null => v === null || (typeof v === 'string' && entries.some((e) => e.version === v))
  if (!known(current) || !known(previous)) return err('ledger current/previous must name ledger entries')
  if (!(liveSlot === null || liveSlot === 'blue' || liveSlot === 'green')) return err('ledger liveSlot must be blue, green or null')
  if ((current === null) !== (liveSlot === null)) return err('ledger current and liveSlot must both be set or both be null')
  return ok({ schema: LEDGER_SCHEMA, current, previous, liveSlot, entries })
}

export type Decision = { readonly kind: 'new' } | { readonly kind: 'up-to-date' } | { readonly kind: 'refused'; readonly reason: string }

/** Strictly forward only: a version or commit seen before with other bytes is a tag mutation; failures stay failed. */
export function checkMonotonic(ledger: Ledger, m: ReleaseManifest): Decision {
  const same = ledger.entries.find((e) => e.version === m.version)
  if (same !== undefined) {
    if (same.sha256 !== m.artifact.sha256 || same.commit !== m.commit) return { kind: 'refused', reason: `tag mutation: ${m.version} was seen before as commit ${same.commit.slice(0, 12)} sha256 ${same.sha256.slice(0, 12)}, now ${m.commit.slice(0, 12)} ${m.artifact.sha256.slice(0, 12)}` }
    if (same.status === 'failed') return { kind: 'refused', reason: `quarantined: ${m.version} failed before (${same.reason ?? 'no reason'}); publish a newer version` }
    if (same.status === 'rolled-back') return { kind: 'refused', reason: `quarantined: ${m.version} was rolled back; publish a newer version` }
    if (ledger.current === m.version) return { kind: 'up-to-date' }
    return { kind: 'refused', reason: `${m.version} was already superseded` }
  }
  const reused = ledger.entries.find((e) => e.commit === m.commit)
  if (reused !== undefined) return { kind: 'refused', reason: `commit ${m.commit.slice(0, 12)} already shipped as ${reused.version}` }
  const newest = ledger.entries.map((e) => e.version).toSorted(compareVersions).at(-1)
  if (newest !== undefined && compareVersions(m.version, newest) <= 0) return { kind: 'refused', reason: `${m.version} is not newer than ${newest}` }
  return { kind: 'new' }
}

// ------------------------------------------------------------------------------------------------------ config
export const CONFIG_SCHEMA = 'siso.pull-deploy/1'
export interface BackupConfig {
  readonly kind: 'sqlite' | 'postgres'
  /** sqlite: absolute path of the database file; postgres: a pg_service.conf service name (no credentials here) */
  readonly database: string
  readonly minRows: Readonly<Record<string, number>>
  readonly repository: string
  readonly passwordFile: string
  readonly scriptPath: string
  /** Optional client plug-in: an R2 bucket as the restic repository; keys come from envFile via the unit, never here. */
  readonly r2: { readonly accountId: string; readonly bucket: string; readonly envFile: string } | null
}
export interface DeployConfig {
  readonly app: string
  readonly domain: string
  readonly source: { readonly owner: string; readonly repo: string }
  readonly allowedSources: readonly string[]
  readonly publicKeyFile: string
  readonly root: string
  readonly entry: string
  readonly slots: Readonly<Record<Slot, number>>
  readonly proxy: { readonly bin: string; readonly httpPort: number; readonly httpsPort: number; readonly deploySeconds: number; readonly drainSeconds: number }
  readonly health: { readonly path: string; readonly smokePath: string; readonly attempts: number; readonly intervalMs: number; readonly timeoutMs: number }
  readonly keepReleases: number
  readonly maxArtifactBytes: number
  readonly killSwitch: { readonly file: string; readonly backend: string; readonly brand: string } | null
  readonly units: { readonly deployUser: string; readonly appUser: string; readonly nodeBin: string; readonly kitPath: string; readonly configPath: string; readonly memoryMax: string; readonly appMemoryMax: string; readonly pollEvery: string; readonly appOutbound: boolean }
  readonly caddy: { readonly maxBody: string; readonly csp: string }
  readonly release: { readonly buildCommand: string; readonly distDir: string; readonly kitPathInRepo: string }
  readonly backup: BackupConfig | null
}

const CSP_DEFAULT = "default-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'"

export function parseDeployConfig(text: string): Parsed<DeployConfig> {
  const j = parseStrictJson(text, { maxBytes: 65_536, maxDepth: 8 })
  if (!j.ok) return err(`config: ${j.error}`)
  const s = shape()
  const o = s.obj(j.value, '', ['schema', 'app', 'domain', 'source', 'allowedSources', 'publicKeyFile', 'root', 'entry', 'slots', 'proxy', 'health', 'keepReleases', 'maxArtifactBytes', 'killSwitch', 'units', 'caddy', 'release', 'backup'])
  if (o['schema'] !== CONFIG_SCHEMA) s.problems.push(`schema: must be ${CONFIG_SCHEMA}`)
  const app = s.str(o, 'app', '', SLUG)
  const domain = s.str(o, 'domain', '', HOSTNAME)
  const src = s.obj(o['source'], 'source.', ['owner', 'repo'])
  const source = { owner: s.str(src, 'owner', 'source.', OWNER), repo: s.str(src, 'repo', 'source.', REPO) }
  const allowedSources = s.strs(o, 'allowedSources', '', SOURCE_ID, 16)
  if (!allowedSources.includes(`${source.owner}/${source.repo}`)) s.problems.push('allowedSources: must include source owner/repo')
  const absPath = (x: string, at: string): string => { if (x !== '' && !absOk(x)) s.problems.push(`${at}: must be a plain absolute path`); return x }
  const publicKeyFile = absPath(s.str(o, 'publicKeyFile', '', ABS), 'publicKeyFile')
  const root = absPath(s.str(o, 'root', '', ABS), 'root')
  const entry = s.str(o, 'entry', '', /^[A-Za-z0-9._@+/-]{1,255}$/, 'server.mjs')
  if (unsafePath(entry) !== null) s.problems.push('entry: must be a plain relative path inside the release')
  const sl = s.obj(o['slots'], 'slots.', ['blue', 'green'], true)
  const slots = { blue: s.int(sl, 'blue', 'slots.', 1024, 65535, 3001), green: s.int(sl, 'green', 'slots.', 1024, 65535, 3002) }
  const px = s.obj(o['proxy'], 'proxy.', ['bin', 'httpPort', 'httpsPort', 'deploySeconds', 'drainSeconds'], true)
  const proxy = { bin: absPath(s.str(px, 'bin', 'proxy.', ABS, '/usr/local/bin/kamal-proxy'), 'proxy.bin'), httpPort: s.int(px, 'httpPort', 'proxy.', 1024, 65535, 8000), httpsPort: s.int(px, 'httpsPort', 'proxy.', 1024, 65535, 8443), deploySeconds: s.int(px, 'deploySeconds', 'proxy.', 1, 600, 60), drainSeconds: s.int(px, 'drainSeconds', 'proxy.', 0, 600, 30) }
  const ports = [slots.blue, slots.green, proxy.httpPort, proxy.httpsPort]
  if (new Set(ports).size !== ports.length) s.problems.push('slots and proxy ports must all differ')
  const h = s.obj(o['health'], 'health.', ['path', 'smokePath', 'attempts', 'intervalMs', 'timeoutMs'], true)
  const health = { path: s.str(h, 'path', 'health.', URL_PATH, '/up'), smokePath: s.str(h, 'smokePath', 'health.', URL_PATH, '/healthz'), attempts: s.int(h, 'attempts', 'health.', 1, 600, 30), intervalMs: s.int(h, 'intervalMs', 'health.', 10, 60_000, 1000), timeoutMs: s.int(h, 'timeoutMs', 'health.', 100, 60_000, 2000) }
  const keepReleases = s.int(o, 'keepReleases', '', 2, 50, 5)
  const maxArtifactBytes = s.int(o, 'maxArtifactBytes', '', 1, 2 ** 31, 256 * 1024 * 1024)
  let killSwitch: DeployConfig['killSwitch'] = null
  if (o['killSwitch'] !== undefined && o['killSwitch'] !== null) {
    const k = s.obj(o['killSwitch'], 'killSwitch.', ['file', 'backend', 'brand'])
    killSwitch = { file: absPath(s.str(k, 'file', 'killSwitch.', ABS), 'killSwitch.file'), backend: s.str(k, 'backend', 'killSwitch.', SLUG), brand: s.str(k, 'brand', 'killSwitch.', SLUG) }
  }
  const un = s.obj(o['units'], 'units.', ['deployUser', 'appUser', 'nodeBin', 'kitPath', 'configPath', 'memoryMax', 'appMemoryMax', 'pollEvery', 'appOutbound'], true)
  const units = {
    deployUser: s.str(un, 'deployUser', 'units.', UNIX_USER, 'siso-deploy'), appUser: s.str(un, 'appUser', 'units.', UNIX_USER, 'siso-app'),
    nodeBin: absPath(s.str(un, 'nodeBin', 'units.', ABS, '/usr/bin/node'), 'units.nodeBin'),
    kitPath: absPath(s.str(un, 'kitPath', 'units.', ABS, `/opt/${app}/kit/deploy/pull-deploy.ts`), 'units.kitPath'),
    configPath: absPath(s.str(un, 'configPath', 'units.', ABS, `/etc/${app}/pull-deploy.json`), 'units.configPath'),
    memoryMax: s.str(un, 'memoryMax', 'units.', /^[1-9][0-9]{0,5}[KMG]$/, '256M'), appMemoryMax: s.str(un, 'appMemoryMax', 'units.', /^[1-9][0-9]{0,5}[KMG]$/, '1G'),
    pollEvery: s.str(un, 'pollEvery', 'units.', /^[1-9][0-9]{0,4}(?:s|min|h)$/, '1min'), appOutbound: s.bool(un, 'appOutbound', 'units.', false),
  }
  for (const u of [units.deployUser, units.appUser]) if (u === 'root') s.problems.push('units: services never run as root')
  if (units.deployUser === units.appUser) s.problems.push('units: deployUser and appUser must differ (the app must not rewrite its own releases)')
  const cd = s.obj(o['caddy'], 'caddy.', ['maxBody', 'csp'], true)
  const caddy = { maxBody: s.str(cd, 'maxBody', 'caddy.', /^[1-9][0-9]{0,4}MB$/, '10MB'), csp: s.str(cd, 'csp', 'caddy.', /^[A-Za-z0-9 '":;/.*_+=-]{1,1000}$/, CSP_DEFAULT) }
  const rl = s.obj(o['release'], 'release.', ['buildCommand', 'distDir', 'kitPathInRepo'], true)
  const release = { buildCommand: s.str(rl, 'buildCommand', 'release.', /^[A-Za-z0-9 ._/:=&|@+-]{1,300}$/, 'npm ci && npm run build'), distDir: s.str(rl, 'distDir', 'release.', /^[A-Za-z0-9._/-]{1,200}$/, 'dist'), kitPathInRepo: s.str(rl, 'kitPathInRepo', 'release.', /^[A-Za-z0-9._/-]{1,200}$/, 'deploy/pull-deploy.ts') }
  for (const [k, v] of [['release.distDir', release.distDir], ['release.kitPathInRepo', release.kitPathInRepo]] as const) if (unsafePath(v) !== null) s.problems.push(`${k}: must be a plain relative path`)
  let backup: BackupConfig | null = null
  if (o['backup'] !== undefined && o['backup'] !== null) {
    const b = s.obj(o['backup'], 'backup.', ['kind', 'database', 'minRows', 'repository', 'passwordFile', 'scriptPath', 'r2'])
    const kind = b['kind'] === 'postgres' ? 'postgres' : 'sqlite'
    if (b['kind'] !== 'sqlite' && b['kind'] !== 'postgres') s.problems.push('backup.kind: must be sqlite or postgres')
    const database = kind === 'sqlite' ? absPath(s.str(b, 'database', 'backup.', ABS), 'backup.database') : s.str(b, 'database', 'backup.', /^[a-z0-9_-]{1,63}$/)
    const mr = s.obj(b['minRows'], 'backup.minRows.', Object.keys(isRecord(b['minRows']) ? b['minRows'] : {}))
    const minRows: Record<string, number> = {}
    for (const t of Object.keys(mr)) {
      if (!/^[a-z_][a-z0-9_]{0,62}$/.test(t)) s.problems.push(`backup.minRows.${t}: table names are [a-z_][a-z0-9_]*`)
      minRows[t] = s.int(mr, t, 'backup.minRows.', 0, 2 ** 40)
    }
    if (Object.keys(minRows).length === 0) s.problems.push('backup.minRows: name at least one table (a drill that counts nothing proves nothing)')
    let r2: BackupConfig['r2'] = null
    if (b['r2'] !== undefined && b['r2'] !== null) {
      const r = s.obj(b['r2'], 'backup.r2.', ['accountId', 'bucket', 'envFile'])
      r2 = { accountId: s.str(r, 'accountId', 'backup.r2.', /^[0-9a-f]{32}$/), bucket: s.str(r, 'bucket', 'backup.r2.', /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/), envFile: absPath(s.str(r, 'envFile', 'backup.r2.', ABS), 'backup.r2.envFile') }
    }
    if (r2 !== null && b['repository'] !== undefined) s.problems.push('backup.repository: leave it out when backup.r2 names the repository')
    const repository = r2 === null ? absPath(s.str(b, 'repository', 'backup.', ABS), 'backup.repository') : ''
    backup = { kind, database, minRows, repository, passwordFile: absPath(s.str(b, 'passwordFile', 'backup.', ABS), 'backup.passwordFile'), scriptPath: absPath(s.str(b, 'scriptPath', 'backup.', ABS, `/etc/${app}/restic-drill.sh`), 'backup.scriptPath'), r2 }
  }
  if (s.problems.length > 0) return err(s.problems.join('; '))
  return ok({ app, domain, source, allowedSources, publicKeyFile, root, entry, slots, proxy, health, keepReleases, maxArtifactBytes, killSwitch, units, caddy, release, backup })
}

// ------------------------------------------------------------------------------------------------- disk layout
export interface Layout { readonly root: string; readonly releases: string; readonly current: string; readonly previous: string; readonly ledger: string; readonly lock: string; readonly slot: (s: Slot) => string }
export const layout = (root: string): Layout => ({
  root, releases: join(root, 'releases'), current: join(root, 'current'), previous: join(root, 'previous'),
  ledger: join(root, 'ledger.json'), lock: join(root, '.deploy.lock'), slot: (s) => join(root, `slot-${s}`),
})
export const releaseDirName = (m: Pick<ReleaseManifest, 'version' | 'commit'>): string => `${m.version}-${m.commit.slice(0, 12)}`

/** Point `link` at `target` atomically: a new symlink beside it, renamed over it (rename(2) is atomic). */
export function atomicSymlink(target: string, link: string): void {
  const tmp = `${link}.tmp-${randomBytes(6).toString('hex')}`
  symlinkSync(target, tmp)
  renameSync(tmp, link)
}
export function atomicWrite(path: string, text: string): void {
  const tmp = `${path}.tmp-${randomBytes(6).toString('hex')}`
  const fd = openSync(tmp, 'wx', 0o600)
  try { writeSync(fd, text); fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(tmp, path)
}
export const linkTarget = (link: string): string | null => {
  try { return readlinkSync(link) } catch { return null }
}

export function readLedger(path: string): Parsed<Ledger> {
  let text: string
  try { text = readFileSync(path, 'utf8') } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? ok(EMPTY_LEDGER) : err(`ledger unreadable: ${(e as Error).message}`) }
  return parseLedger(text)
}
const writeLedger = (path: string, l: Ledger): void => atomicWrite(path, `${JSON.stringify(l, null, 2)}\n`)

/** The disk and the ledger must agree before anything moves; a crash mid-swap is fixed by a human, never guessed. */
export function checkConsistency(L: Layout, ledger: Ledger): string | null {
  const cur = linkTarget(L.current)
  if (ledger.current === null) return cur === null ? null : `current points at ${cur} but the ledger has no live release`
  const e = ledger.entries.find((x) => x.version === ledger.current)
  const want = `releases/${e?.dir ?? '?'}`
  return cur === want ? null : `current points at ${cur ?? 'nothing'} but the ledger says ${want}`
}

function acquireLock(path: string): Parsed<() => void> {
  const take = (): Parsed<() => void> => {
    const fd = openSync(path, 'wx', 0o600)
    writeSync(fd, `${process.pid}\n`)
    closeSync(fd)
    return ok(() => { rmSync(path, { force: true }) })
  }
  try { return take() } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return err(`cannot take ${path}: ${(e as Error).message}`)
  }
  let holder = Number.NaN
  try { holder = Number.parseInt(readFileSync(path, 'utf8'), 10) } catch { holder = Number.NaN } // vanished: treat as stale
  let alive = false
  try { process.kill(holder, 0); alive = true } catch (e) { alive = (e as NodeJS.ErrnoException).code === 'EPERM' }
  if (Number.isSafeInteger(holder) && holder > 0 && alive) return err(`another deploy (pid ${holder}) holds ${path}`)
  rmSync(path, { force: true }) // the holder is gone: a stale lock from a crash
  try { return take() } catch (e) { return err(`cannot take ${path}: ${(e as Error).message}`) }
}

// ------------------------------------------------------------------------------------------------- health gate
export interface HttpResult { readonly status: number; readonly body: string; readonly error: string | null }

/** GET over loopback http only (health checks never leave the box). Never throws. */
export function httpGet(url: string, timeoutMs: number, host: string | null): Promise<HttpResult> {
  return new Promise((resolve) => {
    let u: URL
    try { u = new URL(url) } catch { resolve({ status: 0, body: '', error: 'bad health URL' }); return }
    if (u.protocol !== 'http:' || (u.hostname !== '127.0.0.1' && u.hostname !== '[::1]')) { resolve({ status: 0, body: '', error: 'health checks are loopback http only' }); return }
    const req = httpRequest({ hostname: u.hostname === '[::1]' ? '::1' : u.hostname, port: u.port, path: `${u.pathname}${u.search}`, method: 'GET', agent: false, timeout: timeoutMs, headers: host === null ? {} : { host } }, (res) => {
      const parts: Buffer[] = []
      let n = 0
      res.on('data', (c: Buffer) => { n += c.length; if (n <= 65_536) parts.push(c) })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts).toString('utf8'), error: null }))
      res.on('error', (e) => resolve({ status: 0, body: '', error: e.message }))
    })
    req.on('timeout', () => req.destroy(new Error(`timeout after ${timeoutMs} ms`)))
    req.on('error', (e) => resolve({ status: 0, body: '', error: e.message }))
    req.end()
  })
}

export interface GateSpec { readonly url: string; readonly host: string | null; readonly attempts: number; readonly intervalMs: number; readonly timeoutMs: number; readonly expectVersion: string | null }

function judge(r: HttpResult, expectVersion: string | null): string | null {
  if (r.error !== null) return r.error
  if (r.status !== 200) return `HTTP ${r.status}`
  if (expectVersion === null) return null
  const j = parseStrictJson(r.body, { maxBytes: 65_536, maxDepth: 8 })
  if (!j.ok || !isRecord(j.value)) return 'smoke body is not a JSON object'
  const v = j.value['version']
  return v === expectVersion ? null : `serves version ${JSON.stringify(v)}, expected ${expectVersion}`
}

/** Poll until healthy (200, and the expected version when asked) or out of attempts; ok(n) = healthy on attempt n. */
export async function healthGate(spec: GateSpec, io: Pick<PollIo, 'get' | 'sleep'>): Promise<Parsed<number>> {
  let last = 'no attempt made'
  for (let i = 1; i <= spec.attempts; i++) {
    const why = judge(await io.get(spec.url, spec.timeoutMs, spec.host), spec.expectVersion)
    if (why === null) return ok(i)
    last = why
    if (i < spec.attempts) await io.sleep(spec.intervalMs)
  }
  return err(`${spec.url} not healthy after ${spec.attempts} attempts (last: ${last})`)
}

// ------------------------------------------------------------------------------------------------------- poll
export interface PollIo {
  /** Bytes of a GitHub release asset (the URL was validated before this is called). */
  fetchBytes(url: string, maxBytes: number): Promise<Uint8Array>
  /** (Re)start the app on `slot`; slot-<slot> already points at the release to run. */
  startSlot(slot: Slot): Promise<void>
  stopSlot(slot: Slot): Promise<void>
  /** Send public traffic to `slot` (kamal-proxy deploy: health-checked switch, old target drained). */
  switchTraffic(slot: Slot, port: number): Promise<void>
  get(url: string, timeoutMs: number, host: string | null): Promise<HttpResult>
  sleep(ms: number): Promise<void>
  readText(path: string): string | null
  now(): string
  log(line: string): void
}

export const EXIT = { ok: 0, failed: 1, usage: 2, killed: 3, locked: 75 } as const
export type Outcome = 'deployed' | 'up-to-date' | 'refused' | 'rejected' | 'failed-health' | 'rolled-back' | 'killed' | 'locked' | 'error'
export interface PollResult { readonly outcome: Outcome; readonly exit: number; readonly detail: string; readonly version: string | null }
const result = (outcome: Outcome, exit: number, detail: string, version: string | null = null): PollResult => ({ outcome, exit, detail, version })
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 300)

const slotGate = (cfg: DeployConfig, slot: Slot): GateSpec => ({ url: `http://127.0.0.1:${cfg.slots[slot]}${cfg.health.path}`, host: null, attempts: cfg.health.attempts, intervalMs: cfg.health.intervalMs, timeoutMs: cfg.health.timeoutMs, expectVersion: null })
const publicGate = (cfg: DeployConfig, version: string): GateSpec => ({ url: `http://127.0.0.1:${cfg.proxy.httpPort}${cfg.health.smokePath}`, host: cfg.domain, attempts: cfg.health.attempts, intervalMs: cfg.health.intervalMs, timeoutMs: cfg.health.timeoutMs, expectVersion: version })

async function withLock(cfg: DeployConfig, body: (L: Layout, ledger: Ledger) => Promise<PollResult>): Promise<PollResult> {
  const L = layout(cfg.root)
  mkdirSync(L.releases, { recursive: true, mode: 0o755 })
  const lock = acquireLock(L.lock)
  if (!lock.ok) return result('locked', EXIT.locked, lock.error)
  try {
    const ledger = readLedger(L.ledger)
    if (!ledger.ok) return result('error', EXIT.failed, ledger.error)
    const bad = checkConsistency(L, ledger.value)
    if (bad !== null) return result('error', EXIT.failed, `refusing to move: ${bad}`)
    return await body(L, ledger.value)
  } finally { lock.value() }
}

/** One poll: kill switch, manifest, signature, monotonic, artifact, unpack, idle slot, gates, swap or roll back. */
export async function pollOnce(cfg: DeployConfig, io: PollIo): Promise<PollResult> {
  if (cfg.killSwitch !== null) {
    const loaded = loadReleaseConfig(io.readText(cfg.killSwitch.file))
    const target = { backend: cfg.killSwitch.backend, brand: cfg.killSwitch.brand }
    if (killedFor(loaded.config.killSwitch, target)) {
      const why = loaded.problem === null ? '' : ` (release config unusable: ${loaded.problem}; failing closed)`
      return result('killed', EXIT.killed, `kill switch on (${activeLevels(loaded.config.killSwitch, target).join(', ')}): no forward move${why}; rollback stays open`)
    }
  }
  return withLock(cfg, (L, ledger) => pollLocked(cfg, io, L, ledger))
}

async function pollLocked(cfg: DeployConfig, io: PollIo, L: Layout, ledger0: Ledger): Promise<PollResult> {
  let ledger = ledger0
  const keyPem = io.readText(cfg.publicKeyFile)
  if (keyPem === null) return result('error', EXIT.failed, `no public key at ${cfg.publicKeyFile}: nothing can be verified, nothing moves`)
  const base = `https://${GITHUB_HOST}/${cfg.source.owner}/${cfg.source.repo}/releases/latest/download/`
  for (const asset of [MANIFEST_ASSET, SIGNATURE_ASSET]) {
    const u = parseReleaseUrl(`${base}${asset}`)
    if (!u.ok || !sourceAllowed(u.value, cfg.allowedSources)) return result('rejected', EXIT.failed, `manifest source refused: ${u.ok ? 'not in allowedSources' : u.error}`)
  }
  let manifestBytes: Uint8Array, sigBytes: Uint8Array
  try {
    [manifestBytes, sigBytes] = await Promise.all([io.fetchBytes(`${base}${MANIFEST_ASSET}`, MANIFEST_MAX_BYTES), io.fetchBytes(`${base}${SIGNATURE_ASSET}`, 1024)])
  } catch (e) { return result('error', EXIT.failed, `fetching the manifest: ${msg(e)}`) }
  const manifestText = Buffer.from(manifestBytes).toString('utf8')
  const sig = verifyManifestSignature(manifestText, Buffer.from(sigBytes).toString('utf8'), keyPem)
  if (!sig.ok) return result('rejected', EXIT.failed, sig.error)
  const parsed = parseManifest(manifestText)
  if (!parsed.ok) return result('rejected', EXIT.failed, parsed.error)
  const m = parsed.value
  if (m.app !== cfg.app) return result('rejected', EXIT.failed, `manifest is for ${m.app}, this box runs ${cfg.app}`, m.version)
  const d = checkMonotonic(ledger, m)
  if (d.kind === 'up-to-date') return result('up-to-date', EXIT.ok, `${m.version} is live`, m.version)
  if (d.kind === 'refused') return result('refused', EXIT.failed, d.reason, m.version)
  const pinned = checkArtifactUrl(m.artifact.url, cfg.allowedSources)
  if (!pinned.ok) return result('rejected', EXIT.failed, `artifact refused before download: ${pinned.error}`, m.version)
  if (m.artifact.bytes > cfg.maxArtifactBytes) return result('rejected', EXIT.failed, `artifact is ${m.artifact.bytes} bytes, over maxArtifactBytes ${cfg.maxArtifactBytes}`, m.version)
  let bytes: Uint8Array
  try { bytes = await io.fetchBytes(m.artifact.url, cfg.maxArtifactBytes) } catch (e) { return result('error', EXIT.failed, `fetching the artifact: ${msg(e)}`, m.version) }
  const verified = verifyReleaseArtifact(m, bytes, m.artifact.sha256, cfg.allowedSources)
  if (!verified.ok) return result('rejected', EXIT.failed, `${verified.error}; nothing unpacked`, m.version)
  const tar = readTarGz(bytes, { ...TAR_LIMITS, maxBytes: Math.min(TAR_LIMITS.maxBytes, cfg.maxArtifactBytes * 16) })
  if (!tar.ok) return result('rejected', EXIT.failed, `artifact refused by the unpacker: ${tar.error}; nothing written`, m.version)
  if (!tar.value.some((e) => e.type === 'file' && e.path === cfg.entry)) return result('rejected', EXIT.failed, `release has no ${cfg.entry}`, m.version)

  // unpack into a fresh staging dir, publish with one rename; stale staging dirs are leftovers of a crash
  for (const n of readdirSync(L.releases)) if (n.startsWith('.staging-')) rmSync(join(L.releases, n), { recursive: true, force: true })
  const name = releaseDirName(m)
  const finalDir = join(L.releases, name)
  if (existsSync(finalDir)) rmSync(finalDir, { recursive: true, force: true }) // unrecorded leftover of the same verified version
  const staging = mkdtempSync(join(L.releases, '.staging-'))
  try { writeEntries(tar.value, staging) } catch (e) {
    rmSync(staging, { recursive: true, force: true })
    return result('error', EXIT.failed, `unpack failed: ${msg(e)}`, m.version)
  }
  renameSync(staging, finalDir)
  const entryOf = (status: EntryStatus, reason: string | null): LedgerEntry => ({ version: m.version, commit: m.commit, sha256: m.artifact.sha256, dir: name, status, at: io.now(), reason })
  const fail = (reason: string): void => { ledger = { ...ledger, entries: [...ledger.entries, entryOf('failed', reason)] }; writeLedger(L.ledger, ledger) }

  // blue/green: the idle slot runs the new release and must pass its health gate before anything public moves
  const live = ledger.liveSlot
  const idle: Slot = live === null ? 'blue' : otherSlot(live)
  atomicSymlink(`releases/${name}`, L.slot(idle))
  io.log(`pull-deploy: ${m.version} unpacked (${verified.value.bytes} bytes, sha256 ${m.artifact.sha256.slice(0, 12)}), starting on ${idle}`)
  let pre: Parsed<number>
  try { await io.startSlot(idle); pre = await healthGate(slotGate(cfg, idle), io) } catch (e) { pre = err(`start failed: ${msg(e)}`) }
  if (!pre.ok) {
    await io.stopSlot(idle).catch((e: unknown) => { io.log(`pull-deploy: stopping ${idle} after it failed, failed too: ${msg(e)}`) })
    fail(`pre-swap health: ${pre.error}`)
    return result('failed-health', EXIT.failed, `${m.version} never became healthy on ${idle}; current and traffic untouched (${pre.error})`, m.version)
  }

  // swap current, move traffic, smoke the public path for the new version
  const oldCurrent = linkTarget(L.current)
  atomicSymlink(`releases/${name}`, L.current)
  let smoke: Parsed<number>
  try { await io.switchTraffic(idle, cfg.slots[idle]); smoke = await healthGate(publicGate(cfg, m.version), io) } catch (e) { smoke = err(`traffic switch failed: ${msg(e)}`) }
  if (!smoke.ok) {
    if (live === null || oldCurrent === null || ledger.current === null) {
      unlinkSync(L.current)
      await io.stopSlot(idle).catch((e: unknown) => { io.log(`pull-deploy: stopping ${idle} after it failed, failed too: ${msg(e)}`) })
      fail(`post-swap smoke: ${smoke.error}`)
      return result('failed-health', EXIT.failed, `first deploy ${m.version} failed its public smoke and there is no earlier release to return to (${smoke.error})`, m.version)
    }
    const notes: string[] = []
    await io.switchTraffic(live, cfg.slots[live]).catch((e: unknown) => { notes.push(`traffic back to ${live} FAILED: ${msg(e)}`) })
    atomicSymlink(oldCurrent, L.current)
    await io.stopSlot(idle).catch((e: unknown) => { notes.push(`stopping ${idle} failed: ${msg(e)}`) })
    fail(`post-swap smoke: ${smoke.error}`)
    const back = await healthGate(publicGate(cfg, ledger.current), io)
    if (!back.ok) notes.push(`the restored release fails its smoke too: ${back.error}`)
    return result('rolled-back', EXIT.failed, `${m.version} failed its public smoke (${smoke.error}); rolled back to ${ledger.current} on ${live}${notes.length > 0 ? `; ${notes.join('; ')}` : ''}`, m.version)
  }

  // success: record, keep the old release as previous, stop the drained old slot, prune
  const prev = ledger.current
  ledger = { ...ledger, current: m.version, previous: prev, liveSlot: idle, entries: [...ledger.entries.map((e) => (e.version === prev ? { ...e, status: 'retired' as const } : e)), entryOf('live', null)] }
  if (oldCurrent !== null) atomicSymlink(oldCurrent, L.previous)
  writeLedger(L.ledger, ledger)
  if (live !== null) await io.stopSlot(live).catch((e: unknown) => io.log(`pull-deploy: stopping drained ${live} failed: ${msg(e)}`))
  const pruned = prune(L, ledger, cfg.keepReleases)
  return result('deployed', EXIT.ok, `${m.version} live on ${idle} (slot healthy on check ${pre.value}, public smoke on check ${smoke.value}${pruned.length > 0 ? `, pruned ${pruned.join(', ')}` : ''})`, m.version)
}

/** Remove the oldest release dirs until `keep` remain, never current or previous, never anything the ledger does not name. */
export function prune(L: Layout, ledger: Ledger, keep: number): string[] {
  const protect = new Set(ledger.entries.filter((e) => e.version === ledger.current || e.version === ledger.previous).map((e) => e.dir))
  const byAge = ledger.entries.map((e) => e.dir).filter((d) => existsSync(join(L.releases, d)))
  const out: string[] = []
  let left = byAge.length
  for (const d of byAge) {
    if (left <= keep) break
    if (protect.has(d) || !RELEASE_DIR.test(d)) continue
    rmSync(join(L.releases, d), { recursive: true, force: true })
    out.push(d)
    left -= 1
  }
  return out
}

/** `--live back`: return to the previous release. Never reads the kill switch; still health-gates the way back. */
export async function rollback(cfg: DeployConfig, io: PollIo): Promise<PollResult> {
  return withLock(cfg, async (L, ledger) => {
    const cur = ledger.entries.find((e) => e.version === ledger.current)
    const prev = ledger.entries.find((e) => e.version === ledger.previous)
    if (cur === undefined || prev === undefined || ledger.liveSlot === null) return result('refused', EXIT.failed, 'no previous release recorded to roll back to')
    if (!existsSync(join(L.releases, prev.dir))) return result('error', EXIT.failed, `previous release dir releases/${prev.dir} is gone`)
    const live = ledger.liveSlot, idle = otherSlot(live)
    atomicSymlink(`releases/${prev.dir}`, L.slot(idle))
    let pre: Parsed<number>
    try { await io.startSlot(idle); pre = await healthGate(slotGate(cfg, idle), io) } catch (e) { pre = err(`start failed: ${msg(e)}`) }
    if (!pre.ok) {
      await io.stopSlot(idle).catch((e: unknown) => { io.log(`pull-deploy: stopping ${idle} after it failed, failed too: ${msg(e)}`) })
      return result('failed-health', EXIT.failed, `previous release ${prev.version} does not come up on ${idle}; ${cur.version} keeps serving (${pre.error})`, prev.version)
    }
    await io.switchTraffic(idle, cfg.slots[idle])
    atomicSymlink(`releases/${prev.dir}`, L.current)
    rmSync(L.previous, { force: true })
    const next: Ledger = { ...ledger, current: prev.version, previous: null, liveSlot: idle, entries: ledger.entries.map((e) => (e.version === cur.version ? { ...e, status: 'rolled-back' as const, at: io.now(), reason: 'rolled back by operator' } : e.version === prev.version ? { ...e, status: 'live' as const, at: io.now() } : e)) }
    writeLedger(L.ledger, next)
    await io.stopSlot(live).catch((e: unknown) => io.log(`pull-deploy: stopping ${live} failed: ${msg(e)}`))
    const smoke = await healthGate(publicGate(cfg, prev.version), io)
    return result('rolled-back', smoke.ok ? EXIT.ok : EXIT.failed, `back on ${prev.version} (slot ${idle})${smoke.ok ? '' : `; public smoke failing: ${smoke.error}`}`, prev.version)
  })
}

// -------------------------------------------------------------------------------------------- production IO
export type FetchLike = (url: string, init: { redirect: 'manual'; signal: AbortSignal; headers: Record<string, string> }) => Promise<Response>
export const ALLOWED_HOPS: ReadonlySet<string> = new Set<string>([GITHUB_HOST, ...GITHUB_ASSET_HOSTS])

async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (res.body === null) return new Uint8Array(0)
  const reader = res.body.getReader()
  const parts: Uint8Array[] = []
  let n = 0
  // Bounded: every read adds at least one byte until done, and the loop leaves at maxBytes.
  for (let reads = 0; reads <= maxBytes; reads++) {
    const chunk = await reader.read()
    if (chunk.done) return new Uint8Array(Buffer.concat(parts))
    n += chunk.value.byteLength
    if (n > maxBytes) { await reader.cancel(); throw new Error(`asset is over ${maxBytes} bytes`) }
    parts.push(chunk.value)
  }
  await reader.cancel()
  throw new Error(`asset is over ${maxBytes} bytes`)
}

/** Download a release asset: https only, redirects only to GitHub's asset hosts, bounded size, hops and time. */
export async function fetchReleaseAsset(url: string, opts: { maxBytes: number; timeoutMs: number; fetchImpl: FetchLike; maxHops?: number }): Promise<Uint8Array> {
  const first = parseReleaseUrl(url)
  if (!first.ok) throw new Error(first.error)
  const signal = AbortSignal.timeout(opts.timeoutMs)
  const maxHops = opts.maxHops ?? 5
  let current = url
  for (let hop = 0; hop <= maxHops; hop++) {
    const res = await opts.fetchImpl(current, { redirect: 'manual', signal, headers: { accept: 'application/octet-stream', 'user-agent': 'siso-pull-deploy' } })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (loc === null) throw new Error(`redirect without a Location from ${new URL(current).hostname}`)
      const next = new URL(loc, current)
      if (next.protocol !== 'https:' || !ALLOWED_HOPS.has(next.hostname) || next.port !== '' || next.username !== '' || next.password !== '') throw new Error(`refusing redirect to ${next.protocol}//${next.hostname}${next.port === '' ? '' : `:${next.port}`}`)
      current = next.href
      continue
    }
    if (res.status !== 200) throw new Error(`HTTP ${res.status} from ${new URL(current).hostname}`)
    const declared = Number(res.headers.get('content-length') ?? 'NaN')
    if (Number.isFinite(declared) && declared > opts.maxBytes) throw new Error(`asset declares ${declared} bytes, over ${opts.maxBytes}`)
    return readCapped(res, opts.maxBytes)
  }
  throw new Error(`more than ${maxHops} redirects`)
}

/** kamal-proxy argv (verified against github.com/basecamp/kamal-proxy internal/cmd/{run,deploy}.go flag names). */
export function kamalProxyArgv(cfg: DeployConfig): { readonly run: readonly string[]; readonly deploy: Readonly<Record<Slot, readonly string[]>>; readonly remove: readonly string[] } {
  const deploy = (slot: Slot): string[] => [
    'deploy', cfg.app, '--target', `127.0.0.1:${cfg.slots[slot]}`, '--host', cfg.domain,
    '--health-check-path', cfg.health.path, '--health-check-interval', '1s', '--health-check-timeout', `${Math.max(1, Math.ceil(cfg.health.timeoutMs / 1000))}s`,
    '--deploy-timeout', `${cfg.proxy.deploySeconds}s`, '--drain-timeout', `${cfg.proxy.drainSeconds}s`, '--target-timeout', '30s',
  ]
  return { run: ['run', '--http-port', String(cfg.proxy.httpPort), '--https-port', String(cfg.proxy.httpsPort)], deploy: { blue: deploy('blue'), green: deploy('green') }, remove: ['remove', cfg.app] }
}
export const kamalSocket = (cfg: DeployConfig): string => `/run/${cfg.app}-proxy/kamal-proxy.sock`

/** One retry budget for the whole process: a flapping GitHub never multiplies into a download storm. */
const FETCH_BUDGET = new RetryBudget()
/** A refusal (bad redirect, oversize, 4xx) is a verdict, not a blip: it is never retried. */
export const fetchFailureKind = (e: unknown): 'error' | 'fatal' => (/^(refusing|asset (declares|is over)|more than \d+ redirects|redirect without|HTTP 4\d\d)/.test(msg(e)) ? 'fatal' : 'error')

/** fetchReleaseAsset through the contract's retry(): at most 4 attempts, full jitter, the shared budget (wall 11). */
export function fetchWithRetry(url: string, maxBytes: number, fetchImpl: FetchLike, sleep: (ms: number) => Promise<void>, rng: () => number = Math.random): Promise<Uint8Array> {
  return retry(() => fetchReleaseAsset(url, { maxBytes, timeoutMs: 300_000, fetchImpl }), { budget: FETCH_BUDGET, maxAttempts: 4, baseMs: 500, capMs: 8000, rng, sleep, classify: fetchFailureKind })
}

/** One wide event per poll or rollback (outcome, exit, version, detail), written as one JSON line by `emit`. */
export function withDeployEvent(name: 'deploy.poll' | 'deploy.rollback', cfg: DeployConfig, now: () => number, emit: (e: WideEventRecord) => void, work: () => Promise<PollResult>): Promise<PollResult> {
  return withWideEvent(name, { now, emit }, async (ev) => {
    ev.set('app', cfg.app)
    const r = await work()
    ev.set('outcome', r.outcome).set('exit', r.exit).set('version', r.version).set('detail', r.detail)
    if (r.exit !== EXIT.ok) ev.fail(new Error(r.detail))
    return r
  })
}

export function createSystemIo(cfg: DeployConfig, opts: { env?: NodeJS.ProcessEnv; fetchImpl?: FetchLike; systemctl?: string } = {}): PollIo {
  const env = { ...(opts.env ?? process.env), KAMAL_PROXY_SOCKET: kamalSocket(cfg) }
  const run = (bin: string, args: readonly string[]): Promise<void> => new Promise((resolve, reject) => {
    execFile(bin, [...args], { env, timeout: (cfg.proxy.deploySeconds + cfg.proxy.drainSeconds + 30) * 1000 }, (e, _out, stderr) => {
      if (e) reject(new Error(`${bin} ${args.slice(0, 2).join(' ')}: ${(stderr || e.message).trim().slice(0, 300)}`))
      else resolve()
    })
  })
  const systemctl = opts.systemctl ?? 'systemctl'
  const argv = kamalProxyArgv(cfg)
  return {
    fetchBytes: (url, maxBytes) => fetchWithRetry(url, maxBytes, opts.fetchImpl ?? ((u, init) => fetch(u, { redirect: init.redirect, headers: init.headers, signal: init.signal })), (ms) => delay(ms)),
    startSlot: (slot) => run(systemctl, ['--no-ask-password', 'restart', `${cfg.app}@${slot}.service`]),
    stopSlot: (slot) => run(systemctl, ['--no-ask-password', 'stop', `${cfg.app}@${slot}.service`]),
    switchTraffic: (slot) => run(cfg.proxy.bin, argv.deploy[slot]),
    get: httpGet,
    sleep: (ms) => delay(ms),
    readText: (p) => { try { return readFileSync(p, 'utf8') } catch { return null } },
    now: () => new Date().toISOString(),
    log: (line) => { process.stderr.write(`${line}\n`) },
  }
}

// --------------------------------------------------------------------------------------------- validators
const forbidden = (text: string): string[] => findSecrets(text).map((h) => `contains ${h.what} (${redact(h.match)})`)

/** Caddyfile rules: explicit hostnames only (no wildcard, IP, :port or http:// sites), loopback upstream only, no env
 *  placeholders, no admin off-box, no tls internal/off or auto_https off, security headers present, no secrets. */
export function validateCaddyfile(text: string, expect: { domain?: string; upstreamPort?: number } = {}): string[] {
  const problems = [...forbidden(text)]
  const lines = text.split('\n').map((l) => l.replace(/(^|\s)#.*$/, '').trim()).filter((l) => l !== '')
  let depth = 0
  const sites: string[] = []
  const upstreams: string[] = []
  for (const l of lines) {
    if (l === '}') { depth -= 1; if (depth < 0) { problems.push('a } closes nothing'); depth = 0 } continue }
    if (depth === 0 && l.endsWith('{') && l !== '{') sites.push(...l.slice(0, -1).trim().split(/[\s,]+/).filter((x) => x !== ''))
    if (/^reverse_proxy\b/.test(l)) upstreams.push(...l.replace(/\{$/, '').trim().split(/\s+/).slice(1).filter((t) => !t.startsWith('@') && !t.startsWith('/') && t !== '*'))
    if (l.endsWith('{')) depth += 1
  }
  if (depth !== 0) problems.push(`unbalanced blocks (${depth} left open)`)
  if (sites.length === 0) problems.push('no site block')
  for (const s of sites) {
    if (s.includes('*')) problems.push(`wildcard site ${s} (needs DNS credentials on the box; name every host)`)
    else if (/^https?:\/\//.test(s) || s.startsWith(':') || /:\d+$/.test(s)) problems.push(`site ${s} must be a bare hostname so Caddy serves it over automatic HTTPS`)
    else if (/^\d+\.\d+\.\d+\.\d+$/.test(s) || s.includes('[')) problems.push(`site ${s} is an IP address`)
    else if (!HOSTNAME.test(s)) problems.push(`site ${s} is not a plain lowercase hostname`)
  }
  if (expect.domain !== undefined && !sites.includes(expect.domain)) problems.push(`no site block for ${expect.domain}`)
  if (upstreams.length === 0) problems.push('no reverse_proxy upstream')
  for (const u of upstreams) {
    const m = /^(?:127\.0\.0\.1|\[::1\]):(\d{2,5})$/.exec(u)
    if (m === null) problems.push(`upstream ${u} is not loopback (only 127.0.0.1:<port> or [::1]:<port>, the local kamal-proxy)`)
    else if (expect.upstreamPort !== undefined && Number(m[1]) !== expect.upstreamPort) problems.push(`upstream ${u} is not kamal-proxy on ${expect.upstreamPort}`)
  }
  if (upstreams.length > 1) problems.push('more than one upstream: blue/green belongs to kamal-proxy, not Caddy')
  if (/\{env\.|\{\$/.test(text)) problems.push('environment placeholders ({env.*} or {$VAR}) could put a secret into config or a response')
  for (const l of lines) {
    const admin = /^admin\s+(\S+)/.exec(l)
    if (admin !== null && admin[1] !== 'off' && !/^(?:localhost|127\.0\.0\.1|\[::1\]):\d+$|^unix\/\//.test(admin[1] ?? '')) problems.push(`admin endpoint ${admin[1]} is reachable off the box`)
    if (/^auto_https\s+off\b/.test(l) || /^tls\s+(?:internal|off)\b/.test(l)) problems.push(`"${l}" turns off public HTTPS`)
    if (/^file_server\b.*\bbrowse\b/.test(l)) problems.push('file_server browse lists directories')
    if (/^respond\b.*\{/.test(l)) problems.push('respond with a placeholder can echo request or env data')
  }
  const hsts = /Strict-Transport-Security\s+"max-age=(\d+)/.exec(text)
  if (hsts === null || Number(hsts[1]) < 31_536_000) problems.push('Strict-Transport-Security with max-age >= 31536000 missing')
  if (!/X-Content-Type-Options\s+"nosniff"/.test(text)) problems.push('X-Content-Type-Options "nosniff" missing')
  if (!/X-Frame-Options\s+"(?:DENY|SAMEORIGIN)"/.test(text) && !/frame-ancestors/.test(text)) problems.push('clickjacking protection (X-Frame-Options or CSP frame-ancestors) missing')
  if (!/Referrer-Policy\s+"/.test(text)) problems.push('Referrer-Policy missing')
  if (!/^\s*-Server\s*$/m.test(text)) problems.push('the Server header is not removed (-Server)')
  return problems
}

interface Ini { readonly sections: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>> }
function parseIni(text: string): Ini {
  const sections = new Map<string, Map<string, string[]>>()
  let cur: Map<string, string[]> | null = null
  for (const raw of text.split('\n')) {
    const l = raw.trim()
    if (l === '' || l.startsWith('#') || l.startsWith(';')) continue
    const sec = /^\[([A-Za-z]+)\]$/.exec(l)
    if (sec !== null) { cur = new Map(); sections.set(sec[1] ?? '', cur); continue }
    const eq = l.indexOf('=')
    if (cur === null || eq < 1) continue
    const k = l.slice(0, eq).trim(), v = l.slice(eq + 1).trim()
    cur.set(k, [...(cur.get(k) ?? []), v])
  }
  return { sections }
}

export const HARDENING: Readonly<Record<string, string>> = {
  NoNewPrivileges: 'yes', ProtectSystem: 'strict', ProtectHome: 'yes', PrivateTmp: 'yes', PrivateDevices: 'yes',
  ProtectKernelTunables: 'yes', ProtectKernelModules: 'yes', ProtectKernelLogs: 'yes', ProtectControlGroups: 'yes',
  ProtectClock: 'yes', ProtectHostname: 'yes', RestrictNamespaces: 'yes', RestrictRealtime: 'yes', RestrictSUIDSGID: 'yes',
  LockPersonality: 'yes', SystemCallArchitectures: 'native', UMask: '0077',
}
const SECRET_KEY = /(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIAL)/i
const REMOTE_SHELL = /(?:^|[\s/])(?:ssh|scp|sftp|rsync|sshpass|nc|ncat|socat|telnet)(?:\s|$)|\|\s*(?:ba|z|da)?sh\b|curl\b|wget\b/

/** A generated unit: services unprivileged and hardened, no remote shells or downloads in Exec lines, no inline secrets. */
export function validateUnit(name: string, text: string): string[] {
  const problems = forbidden(text).map((p) => `${name}: ${p}`)
  const ini = parseIni(text)
  const svc = ini.sections.get('Service')
  const one = (k: string): string | undefined => svc?.get(k)?.at(-1)
  if (name.endsWith('.timer')) {
    const t = ini.sections.get('Timer')
    if (t === undefined) return [...problems, `${name}: no [Timer] section`]
    if (!t.has('OnUnitActiveSec') && !t.has('OnCalendar')) problems.push(`${name}: no OnUnitActiveSec or OnCalendar`)
    if (!(t.get('Unit')?.at(-1) ?? '').endsWith('.service')) problems.push(`${name}: Unit= must name its service`)
    if (ini.sections.get('Install')?.get('WantedBy')?.at(-1) !== 'timers.target') problems.push(`${name}: WantedBy=timers.target missing`)
    return problems
  }
  if (svc === undefined) return [...problems, `${name}: no [Service] section`]
  const user = one('User')
  if (user === undefined || user === '' || user === 'root' || user === '0') problems.push(`${name}: must run as a named unprivileged User=, not ${user ?? 'the default (root)'}`)
  for (const [k, v] of Object.entries(HARDENING)) if (one(k) !== v) problems.push(`${name}: ${k}=${v} required (found ${one(k) ?? 'nothing'})`)
  const mem = one('MemoryMax')
  if (mem === undefined || !/^[1-9][0-9]*[KMG]$/.test(mem)) problems.push(`${name}: MemoryMax= with a finite size required`)
  if ((svc.get('CapabilityBoundingSet') ?? []).some((v) => v !== '') || svc.get('CapabilityBoundingSet') === undefined) problems.push(`${name}: CapabilityBoundingSet= must be present and empty`)
  if ((svc.get('AmbientCapabilities') ?? []).some((v) => v !== '')) problems.push(`${name}: AmbientCapabilities must stay empty`)
  if (!(svc.get('SystemCallFilter') ?? []).includes('@system-service')) problems.push(`${name}: SystemCallFilter=@system-service required`)
  for (const k of ['PermissionsStartOnly', 'PrivilegeEscalation']) if (svc.has(k)) problems.push(`${name}: ${k} is not allowed`)
  for (const [k, vs] of svc) {
    if (k.startsWith('Exec')) for (const v of vs) {
      const cmd = v.replace(/^[-@:+!]+/, '')
      if (!cmd.startsWith('/')) problems.push(`${name}: ${k} must start with an absolute path`)
      if (REMOTE_SHELL.test(cmd)) problems.push(`${name}: ${k} runs a remote shell, copier or downloader (the box pulls releases; nothing reaches in)`)
    }
    if (k === 'Environment') for (const v of vs) {
      const key = v.replace(/^"/, '').split('=')[0] ?? ''
      if (SECRET_KEY.test(key) && !key.endsWith('_FILE')) problems.push(`${name}: Environment=${key}=... puts a secret in the unit; use LoadCredential= or a root-only EnvironmentFile=`)
    }
  }
  return problems
}

const WORKFLOW_SHELL = /(?:^|[\s;&|(])(?:ssh|scp|sftp|rsync|sshpass)(?:\s|$)|ssh-action|ssh-agent|webfactory\/ssh|appleboy\/(?:ssh|scp)/i
/** Release workflow rules: publish-only. No SSH or deploy keys, least permissions, pinned actions, no injection. */
export function validateWorkflow(text: string): string[] {
  const problems = [...forbidden(text)]
  if (WORKFLOW_SHELL.test(text)) problems.push('workflow reaches a server over SSH; CI only publishes a release, the box pulls')
  if (/secrets\.[A-Z0-9_]*(?:SSH|DEPLOY_KEY|HOST_KEY|KNOWN_HOSTS)/i.test(text)) problems.push('workflow references an SSH or deploy-key secret')
  if (/pull_request_target/.test(text)) problems.push('pull_request_target runs untrusted code with secrets')
  if (!/^permissions:\s*$/m.test(text)) problems.push('top-level permissions: block missing (least privilege)')
  if (/permissions:\s*write-all/.test(text) || /^\s+(?!contents)[a-z-]+:\s*write\s*$/m.test(text)) problems.push('workflow asks for write permissions beyond contents: write')
  for (const m of text.matchAll(/uses:\s*([^\s@]+)@(\S+)/g)) {
    const [what, ref] = [m[1] ?? '', m[2] ?? '']
    if (what.startsWith('actions/') ? !/^v\d+$|^[0-9a-f]{40}$/.test(ref) : !/^[0-9a-f]{40}$/.test(ref)) problems.push(`${what}@${ref}: third-party actions must be pinned to a full commit SHA (actions/* to a major tag or SHA)`)
  }
  if (/actions\/checkout@/.test(text) && !/persist-credentials:\s*false/.test(text)) problems.push('actions/checkout must set persist-credentials: false')
  // GitHub keeps one pending run per concurrency group: a group every tag shares drops a queued tag, which never gets its release.
  const group = /^concurrency:[ \t]*\n[ \t]+group:[ \t]*(.+)$/m.exec(text)?.[1] ?? /^concurrency:[ \t]*(\S.*)$/m.exec(text)?.[1]
  if (group !== undefined && !/\bgithub\.(?:ref|ref_name|sha|run_id)\b/.test(group)) {
    problems.push(`concurrency group ${group.trim()} is shared by every tag: GitHub keeps one pending run per group; key it by github.ref`)
  }
  for (const line of text.split('\n')) {
    if (/^\s*(?:-\s*)?run:/.test(line) && /\$\{\{\s*(?:secrets\.|github\.event\.|github\.head_ref|inputs\.)/.test(line)) problems.push(`expression in a run: line can inject or leak (${line.trim().slice(0, 60)}); pass it through env:`)
  }
  return problems
}

/** Drill rules: strict bash, password file only, cleanup trap, repository check, restore and row-count comparison. */
export function validateDrill(text: string): string[] {
  const problems = [...forbidden(text)]
  if (!text.startsWith('#!/usr/bin/env bash\n')) problems.push('not a bash script')
  for (const [re, why] of [
    [/^set -euo pipefail$/m, 'set -euo pipefail missing'], [/^umask 077$/m, 'umask 077 missing'], [/RESTIC_PASSWORD_FILE=/, 'RESTIC_PASSWORD_FILE missing'],
    [/^trap 'rm -rf -- "\$WORK"' EXIT$/m, 'cleanup trap missing'], [/restic --no-cache check --read-data/, 'repository data check missing'],
    [/restic --no-cache restore/, 'restore step missing'], [/restored \$got rows, dumped/, 'row-count comparison missing'],
  ] as const) if (!re.test(text)) problems.push(why)
  if (/^\s*(?:export\s+)?RESTIC_PASSWORD=/m.test(text)) problems.push('RESTIC_PASSWORD assigned inline')
  if (/^\s*(?:export\s+)?AWS_(?:SECRET_ACCESS_KEY|ACCESS_KEY_ID)=/m.test(text)) problems.push('R2/S3 keys assigned inline; they belong in the unit EnvironmentFile')
  return problems
}

// ---------------------------------------------------------------------------------------------- renderers
const GEN = 'Generated by pull-deploy.ts render'

export function renderCaddyfile(cfg: DeployConfig): string {
  return `# ${GEN} for ${cfg.app}. Caddy terminates TLS (automatic HTTPS) and forwards to kamal-proxy on loopback;
# kamal-proxy owns blue/green. No wildcard hosts, no environment placeholders, no secrets in this file.
{
\tadmin off
}

${cfg.domain} {
\tencode zstd gzip
\theader {
\t\tStrict-Transport-Security "max-age=63072000; includeSubDomains"
\t\tX-Content-Type-Options "nosniff"
\t\tX-Frame-Options "DENY"
\t\tReferrer-Policy "strict-origin-when-cross-origin"
\t\tPermissions-Policy "camera=(), microphone=(), geolocation=(), payment=()"
\t\tCross-Origin-Opener-Policy "same-origin"
\t\tContent-Security-Policy "${cfg.caddy.csp}"
\t\t-Server
\t\t-X-Powered-By
\t}
\trequest_body {
\t\tmax_size ${cfg.caddy.maxBody}
\t}
\treverse_proxy 127.0.0.1:${cfg.proxy.httpPort} {
\t\theader_up -Proxy
\t\ttransport http {
\t\t\tdial_timeout 5s
\t\t\tresponse_header_timeout 60s
\t\t}
\t}
}
`
}

const hardening = (memoryMax: string, extra: readonly string[]): string => [
  ...Object.entries(HARDENING).map(([k, v]) => `${k}=${v}`),
  'ProtectProc=invisible', 'ProcSubset=pid', 'RemoveIPC=yes', 'CapabilityBoundingSet=', 'AmbientCapabilities=',
  'SystemCallFilter=@system-service', 'SystemCallFilter=~@privileged @resources', 'SystemCallErrorNumber=EPERM',
  ...extra, `MemoryMax=${memoryMax}`, 'TasksMax=128',
].join('\n')

export function renderUnits(cfg: DeployConfig): Record<string, string> {
  const u = cfg.units, a = cfg.app
  const argv = kamalProxyArgv(cfg)
  const loopbackOnly = ['IPAddressAllow=localhost', 'IPAddressDeny=any']
  const files: Record<string, string> = {
    [`${a}-pull-deploy.service`]: `# ${GEN}. The pull model: this box reaches out to GitHub Releases; nothing reaches in (no SSH, no inbound port).
[Unit]
Description=${a} pull-deploy (signed GitHub Release, verified, health-gated, auto-rollback)
Wants=network-online.target
After=network-online.target ${a}-proxy.service

[Service]
Type=oneshot
User=${u.deployUser}
Group=${u.deployUser}
ExecStart=${u.nodeBin} ${u.kitPath} poll --config ${u.configPath}
Environment=KAMAL_PROXY_SOCKET=${kamalSocket(cfg)}
WorkingDirectory=${cfg.root}
ReadWritePaths=${cfg.root}
ReadWritePaths=-/run/${a}-proxy
TimeoutStartSec=15min
${hardening(u.memoryMax, ['RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6'])}
`,
    [`${a}-pull-deploy.timer`]: `# ${GEN}.
[Unit]
Description=${a} pull-deploy poll

[Timer]
OnBootSec=1min
OnUnitActiveSec=${u.pollEvery}
RandomizedDelaySec=10s
AccuracySec=1s
Unit=${a}-pull-deploy.service

[Install]
WantedBy=timers.target
`,
    [`${a}@.service`]: `# ${GEN}. One template, two slots: ${a}@blue (port ${cfg.slots.blue}) and ${a}@green (port ${cfg.slots.green}).
[Unit]
Description=${a} slot %i
After=network.target

[Service]
Type=simple
User=${u.appUser}
Group=${u.appUser}
EnvironmentFile=/etc/${a}/slot-%i.env
WorkingDirectory=${cfg.root}/slot-%i
ExecStart=${u.nodeBin} ${cfg.root}/slot-%i/${cfg.entry}
Restart=on-failure
RestartSec=2s
StateDirectory=${a}
KillSignal=SIGTERM
TimeoutStopSec=${cfg.proxy.drainSeconds + 10}s
${hardening(u.appMemoryMax, ['RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6', ...(u.appOutbound ? [] : loopbackOnly)])}
`,
    [`${a}-proxy.service`]: `# ${GEN}. kamal-proxy on loopback ports behind Caddy; it holds blue/green and drains the old slot.
[Unit]
Description=${a} kamal-proxy
After=network.target

[Service]
Type=simple
User=${u.deployUser}
Group=${u.deployUser}
ExecStart=${cfg.proxy.bin} ${argv.run.join(' ')}
Environment=KAMAL_PROXY_SOCKET=${kamalSocket(cfg)}
Environment=HOME=/var/lib/${a}-proxy
StateDirectory=${a}-proxy
RuntimeDirectory=${a}-proxy
RuntimeDirectoryMode=0700
Restart=always
RestartSec=2s
${hardening(u.memoryMax, ['RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6', 'MemoryDenyWriteExecute=yes', ...loopbackOnly])}
`,
  }
  if (cfg.backup !== null) {
    const b = cfg.backup
    files[`${a}-backup-drill.service`] = `# ${GEN}. Weekly restore drill: back up, check, restore into a temp dir, prove the row counts.
[Unit]
Description=${a} backup and restore drill
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
User=${u.appUser}
Group=${u.appUser}
ExecStart=/usr/bin/bash ${b.scriptPath}
${b.r2 === null ? `ReadWritePaths=${b.repository}` : `EnvironmentFile=${b.r2.envFile}`}
TimeoutStartSec=2h
${hardening(u.memoryMax, ['RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6'])}
`
    files[`${a}-backup-drill.timer`] = `# ${GEN}.
[Unit]
Description=${a} weekly restore drill

[Timer]
OnCalendar=weekly
Persistent=true
RandomizedDelaySec=1h
Unit=${a}-backup-drill.service

[Install]
WantedBy=timers.target
`
  }
  return files
}

/** polkit: the deploy user may start/stop/restart the two slot units and nothing else (ES5: polkit runs duktape). */
export function renderPolkit(cfg: DeployConfig): string {
  return `// ${GEN} for ${cfg.app}: ${cfg.units.deployUser} may start, stop and restart ${cfg.app}@blue and ${cfg.app}@green, nothing else.
polkit.addRule(function (action, subject) {
  if (action.id !== "org.freedesktop.systemd1.manage-units") return polkit.Result.NOT_HANDLED;
  if (subject.user !== "${cfg.units.deployUser}") return polkit.Result.NOT_HANDLED;
  var unit = action.lookup("unit");
  var verb = action.lookup("verb");
  if ((unit === "${cfg.app}@blue.service" || unit === "${cfg.app}@green.service") && (verb === "start" || verb === "stop" || verb === "restart")) return polkit.Result.YES;
  return polkit.Result.NOT_HANDLED;
});
`
}

/** The sqlite drill's shell functions: row count by table name ($2 comes from the validated table list) and integrity. */
const SQLITE_DRILL_FNS = 'count() { sqlite3 -readonly "$1" "SELECT count(*) FROM \\"$2\\";"; }\nverify_restored() { [ "$(sqlite3 -readonly "$1" \'PRAGMA integrity_check;\')" = ok ] || { echo \'drill: restored database fails integrity_check\' >&2; exit 1; }; }\n'

export function renderDrill(cfg: DeployConfig): string | null {
  const b = cfg.backup
  if (b === null) return null
  const tables = Object.keys(b.minRows)
  const repo = b.r2 === null ? b.repository : `s3:https://${b.r2.accountId}.r2.cloudflarestorage.com/${b.r2.bucket}`
  const head = `#!/usr/bin/env bash
# ${GEN} for ${cfg.app}: a restore drill, not just a backup. It dumps the database, backs the dump up with restic,
# reads back every pack (restic check --read-data), restores the snapshot into a fresh temp dir and proves the restore
# by row counts. Exit 0 only when every table restored exactly the rows it was dumped with, and at least its minimum.
# Secrets: RESTIC_PASSWORD_FILE only, never RESTIC_PASSWORD${b.r2 === null ? '' : '; the optional R2 plug-in takes its keys from the unit EnvironmentFile'}.
set -euo pipefail
umask 077
export RESTIC_REPOSITORY='${repo}'
export RESTIC_PASSWORD_FILE='${b.passwordFile}'
TABLES=(${tables.join(' ')})
MIN_ROWS=(${tables.map((t) => String(b.minRows[t] ?? 0)).join(' ')})
if [ -n "\${RESTIC_PASSWORD:-}" ]; then echo 'drill: refusing RESTIC_PASSWORD from the environment; use RESTIC_PASSWORD_FILE' >&2; exit 1; fi
[ -r "$RESTIC_PASSWORD_FILE" ] || { echo "drill: $RESTIC_PASSWORD_FILE is not readable" >&2; exit 1; }
${b.r2 === null ? '' : `: "\${AWS_ACCESS_KEY_ID:?drill: the R2 plug-in needs AWS_ACCESS_KEY_ID from the unit EnvironmentFile}"
: "\${AWS_SECRET_ACCESS_KEY:?drill: the R2 plug-in needs AWS_SECRET_ACCESS_KEY from the unit EnvironmentFile}"
`}WORK="$(mktemp -d "\${TMPDIR:-/tmp}/restic-drill.XXXXXX")"
trap 'rm -rf -- "$WORK"' EXIT
mkdir "$WORK/dump" "$WORK/restore"
`
  const dump = b.kind === 'sqlite'
    ? `DB='${b.database}'
[ -s "$DB" ] || { echo "drill: $DB is missing or empty (a mistyped path would back up an empty database)" >&2; exit 1; }
DUMP=db.sqlite
sqlite3 -readonly "$DB" ".backup '$WORK/dump/db.sqlite'"
${SQLITE_DRILL_FNS}`
    : `DUMP=db.pgdump
pg_dump --format=custom --no-owner --no-privileges --file "$WORK/dump/db.pgdump" 'service=${b.database}'
count() { pg_restore --data-only --table="$2" --file=- "$1" | awk 'BEGIN{n=0;c=0} /^COPY /{c=1;next} /^\\\\\\.$/{c=0;next} c{n++} END{print n}'; }
verify_restored() { pg_restore --list "$1" >/dev/null || { echo 'drill: restored dump does not list' >&2; exit 1; }; }
`
  const rest = `declare -a WANT
for i in "\${!TABLES[@]}"; do
  n="$(count "$WORK/dump/$DUMP" "\${TABLES[$i]}")"
  if [ "$n" -lt "\${MIN_ROWS[$i]}" ]; then echo "drill: \${TABLES[$i]} has $n rows, below its minimum \${MIN_ROWS[$i]}" >&2; exit 1; fi
  WANT[$i]="$n"
done
restic --no-cache cat config >/dev/null 2>&1 || restic --no-cache init --quiet
SNAP="$(cd "$WORK/dump" && restic --no-cache backup --json --tag drill --host '${cfg.app}' "$DUMP" | grep -o '"snapshot_id":"[0-9a-f]*"' | tail -n 1 | cut -d'"' -f4)"
[ -n "$SNAP" ] || { echo 'drill: restic backup reported no snapshot id' >&2; exit 1; }
restic --no-cache check --read-data --quiet || { echo 'drill: restic check --read-data found damaged repository data' >&2; exit 1; }
restic --no-cache restore "$SNAP" --target "$WORK/restore" --quiet || { echo "drill: restoring snapshot \${SNAP:0:8} failed" >&2; exit 1; }
R="$(find "$WORK/restore" -type f -name "$DUMP" | head -n 1)"
[ -n "$R" ] || { echo "drill: snapshot \${SNAP:0:8} restored no $DUMP" >&2; exit 1; }
verify_restored "$R"
for i in "\${!TABLES[@]}"; do
  got="$(count "$R" "\${TABLES[$i]}")"
  if [ "$got" != "\${WANT[$i]}" ]; then echo "drill: \${TABLES[$i]} restored $got rows, dumped \${WANT[$i]}" >&2; exit 1; fi
  echo "drill: \${TABLES[$i]} $got rows restored"
done
echo "drill: OK snapshot \${SNAP:0:8}"
`
  return `${head}${dump}${rest}`
}

export function renderWorkflow(cfg: DeployConfig): string {
  const r = cfg.release
  return `# ${GEN} for ${cfg.app}. CI only publishes a signed GitHub Release; the box pulls it on its own timer.
# No SSH, no deploy keys, no inbound port, no cloud credentials: the one secret is the Ed25519 signing key.
name: release
on:
  push:
    tags: ['v[0-9]+.[0-9]+.[0-9]+']
permissions:
  contents: write
concurrency:
  group: release-\${{ github.ref }}
  cancel-in-progress: false
jobs:
  release:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
      - name: build
        run: ${r.buildCommand}
      - name: pack, hash and sign
        env:
          RELEASE_SIGNING_KEY: \${{ secrets.RELEASE_SIGNING_KEY }}
        run: node ${r.kitPathInRepo} pack --dir ${r.distDir} --out release-out --app ${cfg.app} --version "\${GITHUB_REF_NAME#v}" --commit "$GITHUB_SHA" --repo ${cfg.source.owner}/${cfg.source.repo} --tag "$GITHUB_REF_NAME" --sign-key-env RELEASE_SIGNING_KEY
      - name: publish
        env:
          GH_TOKEN: \${{ github.token }}
        run: gh release create "$GITHUB_REF_NAME" release-out/* --repo "$GITHUB_REPOSITORY" --verify-tag --title "$GITHUB_REF_NAME" --notes "Signed release; the box verifies manifest.json.sig and the artifact SHA-256 before it unpacks."
`
}

/** Every generated file by relative path (validated by validateRendered before anything is written). */
export function renderAll(cfg: DeployConfig): Record<string, string> {
  const files: Record<string, string> = { Caddyfile: renderCaddyfile(cfg) }
  for (const [n, t] of Object.entries(renderUnits(cfg))) files[`systemd/${n}`] = t
  files[`polkit/50-${cfg.app}-pull-deploy.rules`] = renderPolkit(cfg)
  for (const s of SLOTS) files[`env/slot-${s}.env`] = `# ${GEN}: install as /etc/${cfg.app}/slot-${s}.env\nPORT=${cfg.slots[s]}\nHOST=127.0.0.1\n`
  const argv = kamalProxyArgv(cfg)
  files['kamal-proxy.json'] = `${JSON.stringify({ socket: kamalSocket(cfg), run: [cfg.proxy.bin, ...argv.run], deploy: { blue: [cfg.proxy.bin, ...argv.deploy.blue], green: [cfg.proxy.bin, ...argv.deploy.green] }, remove: [cfg.proxy.bin, ...argv.remove] }, null, 2)}\n`
  const drill = renderDrill(cfg)
  if (drill !== null) files['restic-drill.sh'] = drill
  files['github/release.yml'] = renderWorkflow(cfg)
  return files
}

export function validateRendered(cfg: DeployConfig, files: Readonly<Record<string, string>>): string[] {
  const problems: string[] = []
  for (const [n, t] of Object.entries(files)) {
    if (n === 'Caddyfile') problems.push(...validateCaddyfile(t, { domain: cfg.domain, upstreamPort: cfg.proxy.httpPort }).map((p) => `Caddyfile: ${p}`))
    else if (n.startsWith('systemd/')) problems.push(...validateUnit(n.slice(8), t))
    else if (n === 'restic-drill.sh') problems.push(...validateDrill(t).map((p) => `restic-drill.sh: ${p}`))
    else if (n === 'github/release.yml') problems.push(...validateWorkflow(t).map((p) => `release.yml: ${p}`))
    else problems.push(...forbidden(t).map((p) => `${n}: ${p}`))
  }
  return problems
}

// ------------------------------------------------------------------------------------------------------ pack
export interface Packed { readonly artifact: Uint8Array; readonly assetName: string; readonly manifest: ReleaseManifest; readonly manifestText: string; readonly signature: string }

/** Build a release: deterministic tar.gz of `dir`, its manifest (tag-pinned GitHub URL), the manifest signature. */
export function packRelease(dir: string, o: { app: string; version: string; commit: string; repo: string; tag: string; privateKeyPem: string }): Parsed<Packed> {
  if (!SLUG.test(o.app)) return err('--app must be a slug')
  if (!isVersion(o.version)) return err('--version must be MAJOR.MINOR.PATCH[-PRERELEASE]')
  if (!COMMIT.test(o.commit)) return err('--commit must be a 40-char lowercase hex SHA')
  if (!SOURCE_ID.test(o.repo.toLowerCase())) return err('--repo must be owner/repo')
  if (!TAG.test(o.tag)) return err('--tag is malformed')
  const files = collectDir(dir)
  if (!files.ok) return files
  if (files.value.length === 0) return err(`${dir} has no files`)
  const artifact = packTarGz(files.value)
  const assetName = `${o.app}-${o.version}.tar.gz`
  const manifest: ReleaseManifest = { schema: MANIFEST_SCHEMA, app: o.app, version: o.version, commit: o.commit, artifact: { url: `https://${GITHUB_HOST}/${o.repo}/releases/download/${o.tag}/${assetName}`, sha256: createHash('sha256').update(artifact).digest('hex'), bytes: artifact.byteLength } }
  const check = parseManifest(renderManifest(manifest))
  if (!check.ok) return check
  const manifestText = renderManifest(manifest)
  return ok({ artifact, assetName, manifest, manifestText, signature: signManifest(manifestText, o.privateKeyPem) })
}

// ------------------------------------------------------------------------------------------------------- CLI
export interface CliIo { out(s: string): void; err(s: string): void }
const realIo: CliIo = { out: (s) => { process.stdout.write(`${s}\n`) }, err: (s) => { process.stderr.write(`${s}\n`) } }

const USAGE = `usage: pull-deploy.ts <command>
  render   --config FILE --out DIR        write Caddyfile, systemd units, polkit rule, env files, kamal-proxy argv,
                                          restore drill and release workflow (all validated first; DIR must be new)
  validate --caddyfile|--unit|--workflow|--drill FILE
  pack     --dir DIR --out DIR --app SLUG --version X.Y.Z --commit SHA40 --repo OWNER/REPO --tag TAG --sign-key-env NAME
  verify   --manifest FILE --sig FILE --pubkey FILE --artifact FILE --allow OWNER/REPO [--expect-sha256 HEX]
  keygen   --out DIR                      write release.key (0600, goes to the CI secret store) and release.pub
  poll     --config FILE                  one pull-deploy (exit 0 deployed/up-to-date, 1 refused/failed/rolled back,
                                          3 kill switch on, 75 another deploy running)
  rollback --config FILE                  back to the previous release (never blocked by the kill switch)
  doctor   [--require tool,tool]          INSTALLED / MISSING / BROKEN for every host tool the kit drives`

function flags(argv: readonly string[], allowed: readonly string[]): Parsed<Record<string, string>> {
  const out: Record<string, string> = {}
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i] ?? '', v = argv[i + 1]
    if (!k.startsWith('--') || !allowed.includes(k.slice(2))) return err(`unknown flag ${k}`)
    if (v === undefined || v.startsWith('--')) return err(`${k} needs a value`)
    if (out[k.slice(2)] !== undefined) return err(`${k} given twice`)
    out[k.slice(2)] = v
  }
  return ok(out)
}
const readOrNull = (p: string): string | null => { try { return readFileSync(p, 'utf8') } catch { return null } }

export async function main(argv: readonly string[], io: CliIo = realIo, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const [cmd, ...rest] = argv
  const need = (f: Record<string, string>, keys: readonly string[]): string | null => keys.find((k) => f[k] === undefined) ?? null
  const loadCfg = (f: Record<string, string>): Parsed<DeployConfig> => {
    const text = readOrNull(f['config'] ?? '')
    return text === null ? err(`cannot read --config ${f['config'] ?? ''}`) : parseDeployConfig(text)
  }
  switch (cmd) {
    case 'render': {
      const f = flags(rest, ['config', 'out'])
      if (!f.ok || need(f.value, ['config', 'out']) !== null) { io.err(f.ok ? 'render needs --config and --out' : f.error); return EXIT.usage }
      const cfg = loadCfg(f.value)
      if (!cfg.ok) { io.err(`config refused: ${cfg.error}`); return EXIT.usage }
      const files = renderAll(cfg.value)
      const problems = validateRendered(cfg.value, files)
      if (problems.length > 0) { for (const p of problems) io.err(`REFUSED ${p}`); return EXIT.failed }
      const out = f.value['out'] ?? ''
      if (existsSync(out) && readdirSync(out).length > 0) { io.err(`${out} is not empty; render never overwrites`); return EXIT.failed }
      for (const [rel, text] of Object.entries(files)) {
        const abs = join(out, rel)
        mkdirSync(join(abs, '..'), { recursive: true })
        writeFileSync(abs, text, { flag: 'wx', mode: rel.endsWith('.sh') ? 0o755 : 0o644 })
      }
      io.out(`rendered ${Object.keys(files).length} files into ${out}, every validator clean`)
      return EXIT.ok
    }
    case 'validate': {
      const f = flags(rest, ['caddyfile', 'unit', 'workflow', 'drill'])
      if (!f.ok || Object.keys(f.value).length !== 1) { io.err(f.ok ? 'validate takes exactly one of --caddyfile --unit --workflow --drill' : f.error); return EXIT.usage }
      const [kind, path] = Object.entries(f.value)[0] ?? ['', '']
      const text = readOrNull(path)
      if (text === null) { io.err(`cannot read ${path}`); return EXIT.usage }
      const problems = kind === 'caddyfile' ? validateCaddyfile(text) : kind === 'unit' ? validateUnit(path.split('/').at(-1) ?? path, text) : kind === 'workflow' ? validateWorkflow(text) : validateDrill(text)
      for (const p of problems) io.err(`REFUSED ${p}`)
      if (problems.length === 0) io.out(`${path}: clean`)
      return problems.length === 0 ? EXIT.ok : EXIT.failed
    }
    case 'pack': {
      const f = flags(rest, ['dir', 'out', 'app', 'version', 'commit', 'repo', 'tag', 'sign-key-env'])
      const missing = f.ok ? need(f.value, ['dir', 'out', 'app', 'version', 'commit', 'repo', 'tag', 'sign-key-env']) : null
      if (!f.ok || missing !== null) { io.err(f.ok ? `pack needs --${missing ?? ''}` : f.error); return EXIT.usage }
      const v = f.value
      const keyPem = env[v['sign-key-env'] ?? '']
      if (keyPem === undefined || keyPem === '') { io.err(`the signing key env var ${v['sign-key-env'] ?? ''} is empty`); return EXIT.usage }
      let packed: Parsed<Packed>
      try { packed = packRelease(v['dir'] ?? '', { app: v['app'] ?? '', version: v['version'] ?? '', commit: v['commit'] ?? '', repo: v['repo'] ?? '', tag: v['tag'] ?? '', privateKeyPem: keyPem }) } catch (e) { io.err(`pack failed: ${msg(e)}`); return EXIT.failed }
      if (!packed.ok) { io.err(`pack refused: ${packed.error}`); return EXIT.failed }
      const out = v['out'] ?? ''
      mkdirSync(out, { recursive: true })
      writeFileSync(join(out, packed.value.assetName), packed.value.artifact, { flag: 'wx' })
      writeFileSync(join(out, MANIFEST_ASSET), packed.value.manifestText, { flag: 'wx' })
      writeFileSync(join(out, SIGNATURE_ASSET), `${packed.value.signature}\n`, { flag: 'wx' })
      io.out(`packed ${packed.value.assetName}: ${packed.value.manifest.artifact.bytes} bytes, sha256 ${packed.value.manifest.artifact.sha256}`)
      return EXIT.ok
    }
    case 'verify': {
      const f = flags(rest, ['manifest', 'sig', 'pubkey', 'artifact', 'allow', 'expect-sha256'])
      const missing = f.ok ? need(f.value, ['manifest', 'sig', 'pubkey', 'artifact', 'allow']) : null
      if (!f.ok || missing !== null) { io.err(f.ok ? `verify needs --${missing ?? ''}` : f.error); return EXIT.usage }
      const v = f.value
      const [mt, st, kt] = [readOrNull(v['manifest'] ?? ''), readOrNull(v['sig'] ?? ''), readOrNull(v['pubkey'] ?? '')]
      let bytes: Uint8Array | null = null
      try { bytes = readFileSync(v['artifact'] ?? '') } catch { bytes = null }
      if (mt === null || st === null || kt === null || bytes === null) { io.err('cannot read one of --manifest --sig --pubkey --artifact'); return EXIT.usage }
      const s = verifyManifestSignature(mt, st, kt)
      if (!s.ok) { io.err(`REJECTED ${s.error}`); return EXIT.failed }
      const m = parseManifest(mt)
      if (!m.ok) { io.err(`REJECTED ${m.error}`); return EXIT.failed }
      const pin = v['expect-sha256'] ?? m.value.artifact.sha256
      const r = verifyReleaseArtifact(m.value, bytes, pin, [(v['allow'] ?? '').toLowerCase()])
      if (!r.ok) { io.err(`REJECTED ${r.error}`); return EXIT.failed }
      io.out(`verified ${m.value.app} ${m.value.version}: signature ok (key ${keyFingerprint(kt)}), sha256 ${r.value.sha256}, ${r.value.bytes} bytes, ${r.value.source.owner}/${r.value.source.repo}@${r.value.source.tag ?? ''}`)
      return EXIT.ok
    }
    case 'keygen': {
      const f = flags(rest, ['out'])
      if (!f.ok || f.value['out'] === undefined) { io.err(f.ok ? 'keygen needs --out' : f.error); return EXIT.usage }
      const out = f.value['out']
      mkdirSync(out, { recursive: true, mode: 0o700 })
      const { publicKey, privateKey } = generateKeyPairSync('ed25519')
      const pub = publicKey.export({ type: 'spki', format: 'pem' }).toString()
      writeFileSync(join(out, 'release.key'), privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), { flag: 'wx', mode: 0o600 })
      writeFileSync(join(out, 'release.pub'), pub, { flag: 'wx', mode: 0o644 })
      io.out(`wrote ${join(out, 'release.pub')} (fingerprint ${keyFingerprint(pub)}) and ${join(out, 'release.key')} (mode 0600: put it in the CI secret store, then delete it here; never print it)`)
      return EXIT.ok
    }
    case 'poll':
    case 'rollback': {
      const f = flags(rest, ['config'])
      if (!f.ok || f.value['config'] === undefined) { io.err(f.ok ? `${cmd} needs --config` : f.error); return EXIT.usage }
      const cfg = loadCfg(f.value)
      if (!cfg.ok) { io.err(`config refused: ${cfg.error}`); return EXIT.usage }
      const r = await withDeployEvent(cmd === 'poll' ? 'deploy.poll' : 'deploy.rollback', cfg.value, () => performance.now(), (e) => { process.stderr.write(`${JSON.stringify(e)}\n`) }, () => (cmd === 'poll' ? pollOnce : rollback)(cfg.value, createSystemIo(cfg.value, { env })))
      if (r.exit === EXIT.ok) io.out(`${r.outcome}: ${r.detail}`)
      else io.err(`${r.outcome}: ${r.detail}`)
      return r.exit
    }
    case 'doctor': {
      const f = flags(rest, ['require'])
      if (!f.ok) { io.err(f.error); return EXIT.usage }
      const tools: readonly [string, readonly string[]][] = [['node', ['--version']], ['caddy', ['version']], ['kamal-proxy', ['version']], ['restic', ['version']], ['sqlite3', ['--version']], ['pg_dump', ['--version']], ['systemd-analyze', ['--version']], ['systemctl', ['--version']]]
      const probes = tools.map(([t, a]) => probeTool(t, { versionArgs: a, env }))
      for (const p of probes) io.out(formatProbe(p))
      const required = (f.value['require'] ?? '').split(',').filter((s) => s !== '')
      const short = required.filter((t) => probes.find((p) => p.tool === t)?.status !== 'INSTALLED')
      if (short.length > 0) { io.err(`required but not INSTALLED: ${short.join(', ')}`); return EXIT.failed }
      return EXIT.ok
    }
    default:
      io.err(USAGE)
      return EXIT.usage
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2))
}
