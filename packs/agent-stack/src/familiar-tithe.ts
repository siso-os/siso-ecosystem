// Familiar v0 tithe engine: TraceStep JSONL recorder (feeds trace-compile) and fail-closed <=10% tithe spend ledger.
import { createHash } from 'node:crypto'
import { appendFileSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { FamiliarPolicy } from './familiar-policy.ts'
import { scanForLeaks } from './leak.ts'
import { asRecord, isRecord, parseJson, tryParseJson } from './parse-json.ts'
import { must } from './must.ts'

const TRACES_REL = '.familiar/traces.jsonl'
const TITHE_LEDGER_REL = '.familiar/tithe-ledger.jsonl'
const WEEK_MS = 7 * 86_400_000

export type TraceStep = {
  runId: string
  ts: string
  step: string
  tool: string
  argsDigest: string
  outputDigest: string
  sideEffect: 'none' | 'reversible' | 'irreversible'
  exitCode: number
  durationMs: number
}

export type SpendEntry = { ts: string; cycleId: string; kind: 'work' | 'tithe'; tokens: number; selfPrOpened: boolean }

export type TitheBudgetVerdict = {
  ok: boolean
  reason: string | null
  trailingWorkTokens: number
  trailingTitheTokens: number
  allowedTitheTokens: number
  remainingTitheTokens: number
  selfPrsThisWeek: number
  maxSelfPrsPerWeek: number
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

function appendJsonl(file: string, row: Record<string, unknown>): void {
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true })
  if (!lstatSync(dir).isDirectory()) throw new Error(`refused: ledger directory ${dir} is not a real directory`)
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (info && !info.isFile()) throw new Error(`refused: ${file} is not a regular file`)
  const line = JSON.stringify(row)
  if (scanForLeaks(line).length > 0) throw new Error(`refused: ledger row for ${file} tripped leak scan`)
  const fd = openSync(file, constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW, 0o600)
  try { appendFileSync(fd, `${line}\n`) } finally { closeSync(fd) }
}

/** Record one typed TraceStep to .familiar/traces.jsonl for downward trace-compile mining. */
export function recordTraceStep(
  repoDir: string,
  input: {
    runId: string; step: string; tool: string; args?: string; output?: string
    sideEffect: 'none' | 'reversible' | 'irreversible'; exitCode: number; durationMs?: number; now?: Date
  },
): TraceStep {
  if (!input.runId.trim() || !input.step.trim() || !input.tool.trim()) throw new Error('runId, step, and tool are required')
  if (!['none', 'reversible', 'irreversible'].includes(input.sideEffect)) throw new Error('sideEffect must be none | reversible | irreversible')
  if (!Number.isInteger(input.exitCode)) throw new Error('exitCode must be an integer')
  const row: TraceStep = {
    runId: input.runId.trim(),
    ts: (input.now ?? new Date()).toISOString().replace(/\.\d+Z$/, 'Z'),
    step: input.step.trim(),
    tool: input.tool.trim(),
    argsDigest: sha256(input.args ?? ''),
    outputDigest: sha256(input.output ?? ''),
    sideEffect: input.sideEffect,
    exitCode: input.exitCode,
    durationMs: Math.max(0, Math.round(Number.isFinite(input.durationMs ?? 0) ? (input.durationMs ?? 0) : 0)),
  }
  appendJsonl(join(resolve(repoDir), TRACES_REL), { ...row })
  return row
}

const isTraceStep = (v: unknown): v is TraceStep => isRecord(v) && typeof v['runId'] === 'string' && typeof v['ts'] === 'string'
  && typeof v['step'] === 'string' && typeof v['tool'] === 'string' && typeof v['exitCode'] === 'number'

/** Detect recurring successful tool topologies (>= minRuns) ready for downward compilation via trace-compile. */
export function findCantripCandidates(repoDir: string, minRuns = 3): { signature: string; runs: number; steps: string[] }[] {
  const file = join(resolve(repoDir), TRACES_REL)
  if (!existsSync(file)) return []
  const byRun = new Map<string, TraceStep[]>()
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    // A corrupt row parses to undefined and stays out of the trace view.
    const r = tryParseJson(line)
    if (!isTraceStep(r)) continue
    const list = byRun.get(r.runId) ?? []
    list.push(r)
    byRun.set(r.runId, list)
  }
  const sigCount = new Map<string, { runs: number; steps: string[] }>()
  for (const steps of byRun.values()) {
    if (steps.some((s) => s.exitCode !== 0)) continue
    const sigSteps = steps.map((s) => `${s.step}:${s.tool}:${s.sideEffect}`)
    const sig = sigSteps.join(' -> ')
    const cur = sigCount.get(sig) ?? { runs: 0, steps: sigSteps }
    cur.runs += 1
    sigCount.set(sig, cur)
  }
  return [...sigCount.entries()]
    .filter(([, v]) => v.runs >= minRuns)
    .map(([signature, v]) => ({ signature, runs: v.runs, steps: v.steps }))
    .toSorted((a, b) => b.runs - a.runs || a.signature.localeCompare(b.signature))
}

export function recordCycleSpend(
  repoDir: string,
  input: { cycleId: string; kind: 'work' | 'tithe'; tokens: number; selfPrOpened?: boolean; now?: Date },
): SpendEntry {
  if (!input.cycleId.trim()) throw new Error('cycleId is required')
  if (input.kind !== 'work' && input.kind !== 'tithe') throw new Error('kind must be work | tithe')
  if (!Number.isSafeInteger(input.tokens) || input.tokens < 0) throw new Error('tokens must be a non-negative safe integer')
  const entry: SpendEntry = {
    ts: (input.now ?? new Date()).toISOString().replace(/\.\d+Z$/, 'Z'),
    cycleId: input.cycleId.trim(),
    kind: input.kind,
    tokens: input.tokens,
    selfPrOpened: Boolean(input.selfPrOpened),
  }
  appendJsonl(join(resolve(repoDir), TITHE_LEDGER_REL), { ...entry })
  return entry
}

/** Fail-closed check: enforces <= maxSharePct (and <= 10% hard ceiling) of trailing 7-day work tokens + self-PR cap. */
export function checkTitheBudget(
  repoDir: string,
  policy: FamiliarPolicy,
  requestTokens: number,
  opts: { nowMs?: number; willOpenSelfPr?: boolean } = {},
): TitheBudgetVerdict {
  const nowMs = opts.nowMs ?? Date.now()
  const cutoff = nowMs - WEEK_MS
  const fail = (reason: string, stats?: Partial<TitheBudgetVerdict>): TitheBudgetVerdict => ({
    ok: false, reason,
    trailingWorkTokens: stats?.trailingWorkTokens ?? 0,
    trailingTitheTokens: stats?.trailingTitheTokens ?? 0,
    allowedTitheTokens: stats?.allowedTitheTokens ?? 0,
    remainingTitheTokens: stats?.remainingTitheTokens ?? 0,
    selfPrsThisWeek: stats?.selfPrsThisWeek ?? 0,
    maxSelfPrsPerWeek: policy.tithe.maxSelfPrsPerWeek,
  })
  if (!policy.tithe.enabled) return fail('TITHE_DISABLED')
  if (!Number.isSafeInteger(requestTokens) || requestTokens < 0) return fail('INVALID_REQUEST_TOKENS')

  const ledgerFile = join(resolve(repoDir), TITHE_LEDGER_REL)
  const validEntries: SpendEntry[] = []
  const seenCycles = new Set<string>()
  if (existsSync(ledgerFile)) {
    if (lstatSync(ledgerFile).isSymbolicLink() || !lstatSync(ledgerFile).isFile()) return fail('CORRUPT_TITHE_LEDGER: ledger path is not a regular file')
    const lines = readFileSync(ledgerFile, 'utf8').split('\n')
    for (let i = 0; i < lines.length; i++) {
      const rawLine = must(lines[i]).trim()
      if (!rawLine) continue
      let parsed: unknown
      try { parsed = parseJson(rawLine) } catch { return fail(`CORRUPT_TITHE_LEDGER: invalid JSON at line ${i + 1}`) }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return fail(`CORRUPT_TITHE_LEDGER: non-object row at line ${i + 1}`)
      const r = asRecord(parsed)
      const tsMs = typeof r['ts'] === 'string' ? Date.parse(r['ts']) : Number.NaN
      if (typeof r['cycleId'] !== 'string' || !r['cycleId'].trim() || (r['kind'] !== 'work' && r['kind'] !== 'tithe') ||
          typeof r['tokens'] !== 'number' || !Number.isSafeInteger(r['tokens']) || r['tokens'] < 0 ||
          typeof r['selfPrOpened'] !== 'boolean' || !Number.isFinite(tsMs)) {
        return fail(`CORRUPT_TITHE_LEDGER: invalid field at line ${i + 1}`)
      }
      if (tsMs > nowMs + 300_000) return fail(`CORRUPT_TITHE_LEDGER: future timestamp at line ${i + 1}`)
      const dedupeKey = `${r['kind']}:${r['cycleId']}`
      if (seenCycles.has(dedupeKey)) continue
      seenCycles.add(dedupeKey)
      if (tsMs >= cutoff) validEntries.push({ ts: r['ts'] as string, cycleId: r['cycleId'], kind: r['kind'], tokens: r['tokens'],
        selfPrOpened: r['selfPrOpened'] })
    }
  }

  const trailingWorkTokens = validEntries.filter((e) => e.kind === 'work').reduce((s, e) => s + e.tokens, 0)
  const trailingTitheTokens = validEntries.filter((e) => e.kind === 'tithe').reduce((s, e) => s + e.tokens, 0)
  const selfPrsThisWeek = validEntries.filter((e) => e.kind === 'tithe' && e.selfPrOpened).length
  const effectivePct = Math.min(policy.tithe.maxSharePct, policy.tithe.hardCeilingPct, 10)
  const allowedTitheTokens = Math.floor((trailingWorkTokens * effectivePct) / 100)
  const remainingTitheTokens = Math.max(0, allowedTitheTokens - trailingTitheTokens)
  const stats = { trailingWorkTokens, trailingTitheTokens, allowedTitheTokens, remainingTitheTokens, selfPrsThisWeek }

  if (trailingWorkTokens <= 0) return fail('NO_WORK_BASELINE: zero trailing 7-day work tokens; tithe cannot run before real work lands', stats)
  if (opts.willOpenSelfPr !== false && selfPrsThisWeek >= policy.tithe.maxSelfPrsPerWeek) {
    return fail(`SELF_PR_CAP: ${selfPrsThisWeek} self-PR(s) opened in last 7d >= cap ${policy.tithe.maxSelfPrsPerWeek}`, stats)
  }
  if (trailingTitheTokens + requestTokens > allowedTitheTokens) {
    return fail(`TITHE_EXHAUSTED: requested ${requestTokens} exceeds remaining ${remainingTitheTokens} (${effectivePct}% of ${trailingWorkTokens} ` +
      `trailing work tokens)`, stats)
  }
  return { ok: true, reason: null, ...stats, maxSelfPrsPerWeek: policy.tithe.maxSelfPrsPerWeek }
}

export * from './familiar-vaccine.ts'
