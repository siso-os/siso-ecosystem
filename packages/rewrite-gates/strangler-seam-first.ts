#!/usr/bin/env node
// strangler-seam-first (P0 rewrite.strangler-seam-first): a rewrite replaces the incumbent one seam at a time, with a
// differential parity check that some runner actually runs. A big-bang rewrite (no seam, no parity harness, or a parity
// check nothing runs) is a hard failure unless an active override owns the risk.
//   rewrite.json           { schema: "siso.rewrite/1", rewrites: [{ id, legacy, replacement, strategy: "strangler",
//                            seam: { kind: router|proxy|flag|adapter, path }, parity: { kind: shadow|differential|golden, check } }] }
//   rewrite-override.json  { schema: "siso.rewrite-override/1", overrides: [{ rewrite, reason (>= 20 chars), owner,
//                            expiresAt (YYYY-MM-DD, today..today+14), exitGate }] }
// An override is refused, hard, when its reason is blank or short, its owner or exitGate is missing, its date is bad,
// expired or more than 14 days out, or it names no declared rewrite. A valid one turns that rewrite's findings soft.
// "Runs" means a runner names the check file: a package.json script, a .github/workflows/*.yml line or siso-tests.json.
//   strangler-seam-first.ts --repo DIR [--today YYYY-MM-DD] [--json]     exit 0 ok, 1 hard findings, 2 usage or bad JSON
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseJson } from '../contract/contract.api.ts'
import { finding, formatReport, isRecord, report, stringField } from './types.ts'
import type { Finding, GateReport } from './types.ts'

const GATE = 'rewrite.strangler-seam-first'
export const REWRITE_MANIFEST = 'rewrite.json'
export const REWRITE_OVERRIDE = 'rewrite-override.json'
export const MAX_OVERRIDE_DAYS = 14
export const MIN_REASON = 20
export const SEAM_KINDS: readonly string[] = ['router', 'proxy', 'flag', 'adapter']
export const PARITY_KINDS: readonly string[] = ['shadow', 'differential', 'golden']
const DATE = /^\d{4}-\d{2}-\d{2}$/
const DAY = 86_400_000

export interface StranglerInput {
  /** Parsed rewrite.json, or null when the repo declares no rewrite. */
  readonly manifest: unknown
  /** Parsed rewrite-override.json, or null. */
  readonly override: unknown
  /** Whether a repo-relative file exists. */
  readonly exists: (rel: string) => boolean
  /** Every runner's text (scripts, workflow lines, siso-tests.json): a parity check is live only when named here. */
  readonly runners: string
  readonly today: string
}

const day = (s: string): number | null => {
  if (!DATE.test(s)) return null
  const ms = Date.parse(`${s}T00:00:00Z`)
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== s ? null : ms
}
const list = (v: unknown, key: string): unknown[] => (isRecord(v) && Array.isArray(v[key]) ? (v[key] as unknown[]) : [])

/** The overrides that are valid today, by rewrite id; every refused one is a hard finding. */
function overridesValid(input: StranglerInput, ids: ReadonlySet<string>, out: Finding[]): Set<string> {
  const ok = new Set<string>()
  if (input.override === null) return ok
  const hard = (subject: string, code: string, msg: string): void => { out.push(finding(GATE, code, 'hard', subject, msg)) }
  if (!isRecord(input.override) || input.override['schema'] !== 'siso.rewrite-override/1') {
    hard(REWRITE_OVERRIDE, 'override/bad-schema', 'schema must be "siso.rewrite-override/1" with an overrides array')
    return ok
  }
  const rows = list(input.override, 'overrides')
  if (rows.length === 0) hard(REWRITE_OVERRIDE, 'override/empty', 'an override file with no override: delete it')
  const today = day(input.today)
  if (today === null) throw new Error(`bad today ${input.today}`)
  for (const [i, row] of rows.entries()) {
    const r = isRecord(row) ? row : {}
    const id = stringField(r, 'rewrite') ?? ''
    const subject = `${REWRITE_OVERRIDE}#${i} (${id || '?'})`
    const before = out.length
    if (!ids.has(id)) hard(subject, 'override/unknown-rewrite', `names rewrite "${id}", which ${REWRITE_MANIFEST} does not declare`)
    const reason = (stringField(r, 'reason') ?? '').trim()
    if (reason.length < MIN_REASON) hard(subject, 'override/short-reason', `reason is blank or under ${MIN_REASON} chars`)
    if ((stringField(r, 'owner') ?? '').trim() === '') hard(subject, 'override/no-owner', 'an override needs a named owner')
    if ((stringField(r, 'exitGate') ?? '').trim() === '') hard(subject, 'override/no-exit-gate', 'an override needs the exitGate that ends it')
    const exp = day(stringField(r, 'expiresAt') ?? '')
    if (exp === null) hard(subject, 'override/bad-date', 'expiresAt must be a real YYYY-MM-DD date')
    else if (exp < today) hard(subject, 'override/expired', `expired ${stringField(r, 'expiresAt') ?? ''}: ship the seam or renew it with evidence`)
    else if (exp - today > MAX_OVERRIDE_DAYS * DAY) hard(subject, 'override/too-long', `expiresAt is more than ${MAX_OVERRIDE_DAYS} days out`)
    if (out.length === before) ok.add(id)
  }
  return ok
}

export function evaluateStranglerSeam(input: StranglerInput): GateReport {
  const out: Finding[] = []
  if (input.manifest === null && input.override === null) return report(GATE, out, { rewrites: 0, overrides: 0, seamed: 0 })
  const m = input.manifest
  const rewrites = list(m, 'rewrites')
  if (m !== null && (!isRecord(m) || m['schema'] !== 'siso.rewrite/1')) {
    out.push(finding(GATE, 'rewrite/bad-schema', 'hard', REWRITE_MANIFEST, 'schema must be "siso.rewrite/1"'))
  } else if (m !== null && rewrites.length === 0) {
    out.push(finding(GATE, 'rewrite/empty-manifest', 'hard', REWRITE_MANIFEST, 'declares no rewrite: nothing was checked'))
  }
  const ids = new Set(rewrites.map((r) => (isRecord(r) ? stringField(r, 'id') ?? '' : '')).filter((id) => id !== ''))
  const overridden = overridesValid(input, ids, out)
  let seamed = 0
  for (const [i, row] of rewrites.entries()) {
    const r = isRecord(row) ? row : {}
    const id = stringField(r, 'id') ?? ''
    const subject = id === '' ? `${REWRITE_MANIFEST}#${i}` : id
    const sev = overridden.has(id) ? 'soft' : 'hard'
    const before = out.length
    const add = (code: string, msg: string): void => { out.push(finding(GATE, code, sev, subject, msg)) }
    if (id === '' || !stringField(r, 'legacy') || !stringField(r, 'replacement')) {
      out.push(finding(GATE, 'rewrite/bad-entry', 'hard', subject, 'needs id, legacy and replacement'))
    }
    const strategy = stringField(r, 'strategy') ?? ''
    if (strategy !== 'strangler') add('rewrite/big-bang', `strategy "${strategy}": cut over seam by seam, never all at once`)
    const seam = isRecord(r['seam']) ? r['seam'] : {}
    const seamPath = stringField(seam, 'path') ?? ''
    if (!SEAM_KINDS.includes(stringField(seam, 'kind') ?? '') || seamPath === '' || !input.exists(seamPath)) {
      add('rewrite/no-seam', `no live seam (${SEAM_KINDS.join('|')}) at an existing path routes traffic between legacy and replacement`)
    }
    const parity = isRecord(r['parity']) ? r['parity'] : {}
    const check = stringField(parity, 'check') ?? ''
    if (!PARITY_KINDS.includes(stringField(parity, 'kind') ?? '') || check === '' || !input.exists(check)) {
      add('rewrite/no-parity', `no parity harness (${PARITY_KINDS.join('|')}) at an existing path compares legacy and replacement`)
    } else if (!input.runners.includes(check)) {
      add('rewrite/parity-not-wired', `parity check ${check} exists but no runner (script, workflow, siso-tests.json) runs it`)
    }
    if (out.length === before) seamed++
  }
  return report(GATE, out, { rewrites: rewrites.length, overrides: overridden.size, seamed })
}

const readJson = (file: string): unknown => (existsSync(file) ? parseJson(readFileSync(file, 'utf8')) : null)

/** The text of every runner in the repo: package.json scripts, workflow files, siso-tests.json. */
export function runnerText(repo: string): string {
  const parts: string[] = []
  const pkg = readJson(join(repo, 'package.json'))
  const scripts = isRecord(pkg) && isRecord(pkg['scripts']) ? Object.values(pkg['scripts']) : []
  parts.push(...scripts.filter((v): v is string => typeof v === 'string'))
  const wf = join(repo, '.github', 'workflows')
  if (existsSync(wf)) for (const f of readdirSync(wf).filter((n) => /\.ya?ml$/.test(n)).toSorted()) parts.push(readFileSync(join(wf, f), 'utf8'))
  if (existsSync(join(repo, 'siso-tests.json'))) parts.push(readFileSync(join(repo, 'siso-tests.json'), 'utf8'))
  return parts.join('\n')
}

export function checkStranglerSeamAt(repo: string, today: string): GateReport {
  const root = resolve(repo)
  const exists = (rel: string): boolean =>
    !rel.startsWith('/') && !rel.split('/').includes('..') && existsSync(join(root, rel)) && statSync(join(root, rel)).isFile()
  const manifest = readJson(join(root, REWRITE_MANIFEST)), override = readJson(join(root, REWRITE_OVERRIDE))
  return evaluateStranglerSeam({ manifest, override, exists, runners: runnerText(root), today })
}

export function main(argv: readonly string[], io: { out(s: string): void; err(s: string): void }, now: () => Date = () => new Date()): number {
  let repo = '.', json = false, today = now().toISOString().slice(0, 10)
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '', v = argv[i + 1]
    if (a === '--json') json = true
    else if ((a === '--repo' || a === '--today') && v !== undefined && !v.startsWith('--')) {
      i++
      if (a === '--repo') repo = v
      else today = v
    }
    else { io.err('usage: strangler-seam-first.ts --repo DIR [--today YYYY-MM-DD] [--json]'); return 2 }
  }
  if (day(today) === null) { io.err(`strangler-seam-first: bad --today ${today}`); return 2 }
  let r: GateReport
  try { r = checkStranglerSeamAt(repo, today) } catch (e) { // unreadable or bad JSON: did not run
    io.err(`strangler-seam-first: ${e instanceof Error ? e.message : String(e)}`)
    return 2
  }
  const tail = `${r.stats['rewrites'] ?? 0} rewrite(s) declared, ${r.stats['seamed'] ?? 0} seam-first`
  io.out(json ? JSON.stringify(r, null, 2) : `${formatReport(r)}\n  ${tail}`)
  return r.ok ? 0 : 1
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2), { out: (s) => { process.stdout.write(`${s}\n`) }, err: (s) => { process.stderr.write(`${s}\n`) } })
}
