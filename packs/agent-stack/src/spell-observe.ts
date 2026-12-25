// SISO Spells 2.0 aftercast: unified append-only observation log (wire-compatible with Bedrock packages/spells/steward.ts),
// evidence-only stigmergic echo emitter, per-spell coalescing, and deterministic steward wake evaluator.
import { appendFileSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { KEBAB_RE, OBSERVATION_KINDS, isObj } from './spell-verify.ts'
import { scanForLeaks } from './leak.ts'
import { parseJson, tryParseJson } from './parse-json.ts'

const HEX64 = /^[a-f0-9]{64}$/
const DAY_MS = 86_400_000
export const WAKES_LOG_REL = '.siso/steward-wakes.jsonl' // same file siso-familiar tithe-check writes

// ---------------------------------------------------------------- aftercast observations & steward echoes
export type EvidencePointer =
  | { trace_sha: string }
  | { exitCode: number }
  | { correctionSha256: string }
  | { metricDelta: number }

export type Observation = {
  /** Unified Bedrock steward.ts id field (equals spellId). */
  id: string
  /** Unified Bedrock steward.ts severity ('scar' wakes immediately; 'normal' batches). */
  severity: 'scar' | 'normal'
  /** Structured scalar evidence pointer required by Bedrock steward.ts (only present when verified scalar evidence is supplied). */
  trace_sha?: string
  exitCode?: number
  correctionSha256?: string
  metricDelta?: number
  ts: string
  spellId: string
  kind: (typeof OBSERVATION_KINDS)[number]
  evidence: string
  proposedDelta: string
  consumed?: boolean
}

export class ObservationError extends Error {}

function appendSafeJsonl(logPath: string, row: Record<string, unknown>): void {
  const file = resolve(logPath)
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true })
  if (!lstatSync(dir).isDirectory()) throw new ObservationError(`invalid observation ledger directory: ${dir}`)
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (info && !info.isFile()) throw new ObservationError(`invalid observation ledger path: ${file}`)
  const fd = openSync(file, constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW, 0o600)
  try { appendFileSync(fd, `${JSON.stringify(row)}\n`) } finally { closeSync(fd) }
}

/** Extract a strict scalar evidence pointer (matching Bedrock packages/spells/steward.ts). Prose is never trusted. */
export function extractEvidencePointer(raw: unknown): EvidencePointer | null {
  if (!isObj(raw)) return null
  const trace = raw['trace_sha']
  const exit = raw['exitCode']
  const corr = raw['correctionSha256']
  const delta = raw['metricDelta']
  if (typeof trace === 'string' && HEX64.test(trace)) return { trace_sha: trace }
  if (typeof exit === 'number' && Number.isInteger(exit) && exit > 0 && exit <= 255) return { exitCode: exit }
  if (typeof corr === 'string' && HEX64.test(corr)) return { correctionSha256: corr }
  if (typeof delta === 'number' && Number.isFinite(delta) && delta !== 0) return { metricDelta: delta }
  return null
}

/** Strict evidence-only stigmergic echo writer (drops all prose; identical wire contract to Bedrock steward.ts). */
export function emitEvidenceEcho(
  logPath: string,
  input: { id: string; severity?: 'scar' | 'normal'; now?: Date | undefined } & Partial<Record<'trace_sha' | 'exitCode' | 'correctionSha256' | 'metricDelta',
    unknown>>,
): { id: string; severity: 'scar' | 'normal'; ts: string } & EvidencePointer {
  if (!KEBAB_RE.test(input.id)) throw new ObservationError(`spell id "${input.id}" must be kebab-case`)
  const proof = extractEvidencePointer(input)
  if (!proof) throw new ObservationError('evidence-only echo requires valid trace_sha, exitCode (1..255), correctionSha256, or non-zero metricDelta')
  const severity: 'scar' | 'normal' = input.severity === 'scar' ? 'scar' : 'normal'
  const row = {
    id: input.id,
    severity,
    ...proof,
    ts: (input.now ?? new Date()).toISOString().replace(/\.\d+Z$/, 'Z'),
  }
  appendSafeJsonl(logPath, row)
  return row
}

export function recordObservation(
  logPath: string,
  o: {
    spellId: string
    kind: string
    evidence: string
    proposedDelta: string
    trace_sha?: string | undefined
    exitCode?: number | undefined
    correctionSha256?: string | undefined
    metricDelta?: number | undefined
    now?: Date
  },
): Observation {
  if (!KEBAB_RE.test(o.spellId)) throw new ObservationError(`spell id "${o.spellId}" must be kebab-case`)
  if (!OBSERVATION_KINDS.includes(o.kind as never)) throw new ObservationError(`kind must be one of ${OBSERVATION_KINDS.join(' | ')}`)
  for (const [k, v, max] of [['evidence', o.evidence, 500], ['delta', o.proposedDelta, 300]] as const) {
    if (typeof v !== 'string' || v.trim() === '') throw new ObservationError(`${k} is required`)
    if (v.length > max) throw new ObservationError(`${k} is ${v.length} chars; keep it to ${max}`)
    if (scanForLeaks(v).length) throw new ObservationError(`${k} trips the leak scan; log a path or command, not the secret`)
  }
  const cleanEvidence = o.evidence.replace(/\s+/g, ' ').trim()
  const cleanDelta = o.proposedDelta.replace(/\s+/g, ' ').trim()
  // Preserve Bedrock's evidence-only firewall: only emit a scalar proof pointer when genuine scalar proof is provided.
  const proof = extractEvidencePointer(o)
  const obs: Observation = {
    id: o.spellId,
    severity: o.kind === 'scar' ? 'scar' : 'normal',
    ...proof,
    ts: (o.now ?? new Date()).toISOString().replace(/\.\d+Z$/, 'Z'),
    spellId: o.spellId,
    kind: o.kind as Observation['kind'],
    evidence: cleanEvidence,
    proposedDelta: cleanDelta,
  }
  appendSafeJsonl(logPath, { ...obs })
  return obs
}

export type Batch = { spellId: string; count: number; kinds: Record<string, number>; observations: Observation[] }
/** Group pending observations and evidence-only Bedrock echoes per spell. Bad lines are skipped, never fatal. */
export function coalesceObservations(logPath: string): { batches: Batch[]; skipped: number } {
  if (!existsSync(logPath)) return { batches: [], skipped: 0 }
  const by = new Map<string, Batch>()
  let skipped = 0
  for (const line of readFileSync(logPath, 'utf8').split('\n')) {
    if (line.trim() === '') continue
    let parsed: unknown
    try { parsed = parseJson(line) } catch { skipped++; continue }
    if (!isObj(parsed)) { skipped++; continue }
    const o = parsed as Partial<Observation>
    const spellId = typeof o.spellId === 'string' ? o.spellId : typeof o.id === 'string' ? o.id : ''
    let kind: Observation['kind'] | undefined
    if (typeof o.kind === 'string' && OBSERVATION_KINDS.includes(o.kind)) {
      kind = o.kind
    } else if (extractEvidencePointer(o) !== null) {
      kind = o.severity === 'scar' ? 'scar' : 'shortcut'
    }
    if (!KEBAB_RE.test(spellId) || !kind) { skipped++; continue }
    if (o.consumed) continue
    const normalized: Observation = {
      ...(o as Observation),
      id: spellId,
      spellId,
      severity: o.severity === 'scar' || kind === 'scar' ? 'scar' : 'normal',
      kind,
    }
    const b = by.get(spellId) ?? { spellId, count: 0, kinds: {}, observations: [] }
    b.count++; b.kinds[kind] = (b.kinds[kind] ?? 0) + 1; b.observations.push(normalized)
    by.set(spellId, b)
  }
  return { batches: [...by.values()].toSorted((a, b) => a.spellId.localeCompare(b.spellId)), skipped }
}

export type StewardWakeReport = {
  id: string
  echoes: number
  hasScar: boolean
  wake: boolean
  conserved: boolean
  /** Why the gate decided as it did: scar | min-echoes | cooldown | too-few | depth. */
  reason: 'scar' | 'min-echoes' | 'cooldown' | 'too-few' | 'depth'
  /** Evidence-bearing rows for this id in the log (the wake cursor a recorded wake stores). */
  count: number
}

/** Deterministic steward wake gate matching Bedrock packages/spells/steward.ts (strict row.id parity, evidence-only filter, depth===0). */
export function evaluateStewardWake(
  obsLogPath: string,
  wakesLogPath: string,
  id: string,
  opts: {
    nowMs?: number | undefined
    depth?: number
    minEchoes?: number | undefined
    cooldownMs?: number
    beforeTokens?: number
    afterTokens?: number
    capTokens?: number
    record?: boolean
  } = {},
): StewardWakeReport {
  const now = opts.nowMs ?? Date.now()
  const depth = opts.depth ?? 0
  const minEchoes = opts.minEchoes ?? 3
  const cooldownMs = opts.cooldownMs ?? DAY_MS

  const readRows = (p: string): Record<string, unknown>[] => {
    if (!existsSync(p)) return []
    const out: Record<string, unknown>[] = []
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      if (!line.trim()) continue
      // A torn line parses to undefined and is skipped.
      const row = tryParseJson(line)
      // Strict row.id === id parity with Bedrock packages/spells/steward.ts so wake cursor counts never skew.
      if (isObj(row) && row['id'] === id && row['consumed'] !== true) out.push(row)
    }
    return out
  }

  const inbox = readRows(obsLogPath).filter((r) => extractEvidencePointer(r) !== null)
  const wakes = readRows(wakesLogPath)
  const last = wakes.at(-1)
  const rawLastCount = typeof last?.['count'] === 'number' && Number.isFinite(last['count']) ? Math.trunc(last['count']) : 0
  const lastCount = Math.max(0, rawLastCount)
  const lastAt = typeof last?.['at'] === 'number' && Number.isFinite(last['at']) ? last['at'] : 0
  const fresh = inbox.slice(lastCount)
  const hasScar = fresh.some((r) => r['severity'] === 'scar')
  const ready = !last || now - lastAt >= cooldownMs
  const wake = depth === 0 && (hasScar || (ready && fresh.length >= minEchoes))

  let conserved = true
  if (opts.beforeTokens !== undefined && opts.afterTokens !== undefined) {
    const cap = opts.capTokens ?? opts.beforeTokens
    conserved = Number.isSafeInteger(opts.afterTokens) && opts.afterTokens >= 0 && opts.afterTokens <= Math.min(opts.beforeTokens, cap)
  }
  if (wake && opts.record) {
    appendSafeJsonl(wakesLogPath, { id, at: now, count: inbox.length })
  }
  const reason = depth !== 0 ? 'depth' : hasScar ? 'scar' : fresh.length < minEchoes ? 'too-few' : !ready ? 'cooldown' : 'min-echoes'
  return { id, echoes: fresh.length, hasScar, wake, conserved, reason, count: inbox.length }
}
