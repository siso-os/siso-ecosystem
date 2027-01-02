// parity-ratchet: monotonic parity ratchet ledger (`siso.parity-ratchet/1`) for dual-boot / rewrite scorecards.
// Tracks per-endpoint / per-method parity status (`green | red | unprobed`) plus explicit retirements, direct-route
// failures, and schema/Zod crashes. Fails closed if any previously `green` method turns `red` or `unprobed`, if any
// method disappears without explicit retirement, if aggregate counts regress, or if any schema/Zod crash appears.
import { readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isRecord, parseJson } from '../../contract/contract.api.ts'

export const PARITY_RATCHET_SCHEMA = 'siso.parity-ratchet/1'

export type ParityStatus = 'green' | 'red' | 'unprobed'
const VALID_STATUSES: ReadonlySet<string> = new Set(['green', 'red', 'unprobed'])

export interface ParityCounts {
  readonly total: number
  readonly green: number
  readonly red: number
  readonly unprobed: number
  readonly directRed: number
  readonly schemaCrashes: number
}

export interface ParityLedger {
  readonly schema: typeof PARITY_RATCHET_SCHEMA
  readonly commit?: string
  readonly verifiedAt?: string
  readonly surface?: string
  readonly methods: Readonly<Record<string, ParityStatus>>
  readonly retired?: Readonly<Record<string, string>>
  readonly directRed?: number
  readonly schemaCrashes?: number
  readonly notes?: Readonly<Record<string, string>>
}

export type ParityViolationCode =
  | 'GREEN_TO_RED'
  | 'GREEN_TO_UNPROBED'
  | 'MISSING_METHOD'
  | 'INVALID_RETIREMENT'
  | 'RED_REGRESSION'
  | 'GREEN_DROP'
  | 'UNPROBED_GROWTH'
  | 'DIRECT_RED_REGRESSION'
  | 'SCHEMA_CRASH'
  | 'COUNT_MISMATCH'

export interface ParityViolation {
  readonly code: ParityViolationCode
  readonly message: string
  readonly methodId?: string
  readonly baseline?: number
  readonly current?: number
}

export interface ParityDeltas {
  readonly total: number
  readonly green: number
  readonly red: number
  readonly unprobed: number
  readonly directRed: number
  readonly schemaCrashes: number
}

export interface ParityComparison {
  readonly ok: boolean
  readonly improved: boolean
  readonly baselineCounts: ParityCounts
  readonly currentCounts: ParityCounts
  readonly deltas: ParityDeltas
  readonly violations: readonly ParityViolation[]
  readonly regressedToRed: readonly string[]
  readonly regressedToUnprobed: readonly string[]
  readonly missingMethods: readonly string[]
  readonly retiredMethods: readonly string[]
  readonly newRedMethods: readonly string[]
  readonly healedRedMethods: readonly string[]
  readonly newlyProbedMethods: readonly string[]
  readonly newlyUnprobedMethods: readonly string[]
  readonly addedMethods: readonly string[]
  readonly summary: string
}

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0
const optNonEmptyStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined)

function isParityStatus(v: unknown): v is ParityStatus {
  return typeof v === 'string' && VALID_STATUSES.has(v)
}

/** Tally a ParityLedger into aggregate counts. */
export function countParities(ledger: ParityLedger): ParityCounts {
  let green = 0
  let red = 0
  let unprobed = 0
  for (const status of Object.values(ledger.methods)) {
    if (status === 'green') green += 1
    else if (status === 'red') red += 1
    else if (status === 'unprobed') unprobed += 1
  }
  return {
    total: green + red + unprobed,
    green,
    red,
    unprobed,
    directRed: ledger.directRed ?? 0,
    schemaCrashes: ledger.schemaCrashes ?? 0,
  }
}

/** Validate and normalize a parsed JSON value into a typed `ParityLedger`. */
export function parseParityLedger(raw: unknown, label = 'parity-ledger'): ParityLedger {
  if (!isRecord(raw)) throw new Error(`${label}: expected a JSON object`)
  if (raw['schema'] !== PARITY_RATCHET_SCHEMA) {
    throw new Error(`${label}: schema must be "${PARITY_RATCHET_SCHEMA}"`)
  }
  const rawMethods = raw['methods']
  if (!isRecord(rawMethods)) throw new Error(`${label}: "methods" must be an object mapping methodId -> status`)
  const methods: Record<string, ParityStatus> = {}
  for (const id of Object.keys(rawMethods).toSorted(cmpStr)) {
    if (id.trim() === '') throw new Error(`${label}: method id must be a non-empty string`)
    const val = rawMethods[id]
    if (!isParityStatus(val)) {
      throw new Error(`${label}: method "${id}" has invalid status "${String(val)}" (expected green | red | unprobed)`)
    }
    methods[id] = val
  }
  if (Object.keys(methods).length === 0) {
    throw new Error(`${label}: "methods" must contain at least one method (refusing vacuous empty ledger)`)
  }
  let retired: Record<string, string> | undefined
  if (raw['retired'] !== undefined) {
    if (!isRecord(raw['retired'])) throw new Error(`${label}: "retired" must be an object mapping methodId -> reason`)
    retired = {}
    for (const id of Object.keys(raw['retired']).toSorted(cmpStr)) {
      const reason = raw['retired'][id]
      if (typeof reason !== 'string' || reason.trim() === '') {
        throw new Error(`${label}: retired method "${id}" must have a non-empty reason`)
      }
      if (Object.hasOwn(methods, id)) {
        throw new Error(`${label}: method "${id}" cannot be both active in "methods" and listed in "retired"`)
      }
      retired[id] = reason.trim()
    }
  }
  let notes: Record<string, string> | undefined
  if (raw['notes'] !== undefined) {
    if (!isRecord(raw['notes'])) throw new Error(`${label}: "notes" must be an object`)
    notes = {}
    for (const id of Object.keys(raw['notes']).toSorted(cmpStr)) {
      const note = raw['notes'][id]
      if (typeof note !== 'string') throw new Error(`${label}: note for "${id}" must be a string`)
      notes[id] = note
    }
  }
  const directRedRaw = raw['directRed']
  if (directRedRaw !== undefined && !isNonNegInt(directRedRaw)) {
    throw new Error(`${label}: "directRed" must be a non-negative integer`)
  }
  const schemaCrashesRaw = raw['schemaCrashes']
  if (schemaCrashesRaw !== undefined && !isNonNegInt(schemaCrashesRaw)) {
    throw new Error(`${label}: "schemaCrashes" must be a non-negative integer`)
  }
  const commit = optNonEmptyStr(raw['commit'])
  const verifiedAt = optNonEmptyStr(raw['verifiedAt'])
  const surface = optNonEmptyStr(raw['surface'])
  const ledger: ParityLedger = {
    schema: PARITY_RATCHET_SCHEMA,
    methods,
    ...(commit !== undefined ? { commit } : {}),
    ...(verifiedAt !== undefined ? { verifiedAt } : {}),
    ...(surface !== undefined ? { surface } : {}),
    ...(retired !== undefined ? { retired } : {}),
    ...(directRedRaw !== undefined ? { directRed: directRedRaw } : {}),
    ...(schemaCrashesRaw !== undefined ? { schemaCrashes: schemaCrashesRaw } : {}),
    ...(notes !== undefined ? { notes } : {}),
  }
  if (raw['counts'] !== undefined) {
    if (!isRecord(raw['counts'])) throw new Error(`${label}: "counts" must be an object`)
    const computed = countParities(ledger)
    for (const key of ['total', 'green', 'red', 'unprobed'] as const) {
      const declared = raw['counts'][key]
      if (declared !== undefined && declared !== computed[key]) {
        throw new Error(
          `${label}: declared counts.${key} (${JSON.stringify(declared)}) disagrees with methods tally (${String(computed[key])})`,
        )
      }
    }
  }
  return ledger
}

/** Read and validate a `siso.parity-ratchet/1` JSON ledger from disk. */
export function loadParityLedger(filePath: string): ParityLedger {
  const abs = resolve(filePath)
  const raw = parseJson(readFileSync(abs, 'utf8'))
  return parseParityLedger(raw, filePath)
}

function validateLedgerInternals(ledger: ParityLedger, label: string, violations: ParityViolation[]): boolean {
  let valid = true
  const keys = Object.keys(ledger.methods)
  if (keys.length === 0) {
    valid = false
    violations.push({
      code: 'COUNT_MISMATCH',
      message: `${label}: methods map is empty (refusing vacuous ledger)`,
      baseline: 1,
      current: 0,
    })
  }
  for (const id of keys.toSorted(cmpStr)) {
    const status = ledger.methods[id]
    if (!isParityStatus(status)) {
      valid = false
      violations.push({
        code: 'COUNT_MISMATCH',
        message: `${label}: method "${id}" has invalid status "${String(status)}"`,
        methodId: id,
      })
    }
  }
  if (ledger.directRed !== undefined && !isNonNegInt(ledger.directRed)) {
    valid = false
    violations.push({
      code: 'COUNT_MISMATCH',
      message: `${label}: directRed must be a non-negative integer`,
    })
  }
  if (ledger.schemaCrashes !== undefined && !isNonNegInt(ledger.schemaCrashes)) {
    valid = false
    violations.push({
      code: 'COUNT_MISMATCH',
      message: `${label}: schemaCrashes must be a non-negative integer`,
    })
  }
  return valid
}

/**
 * Compare two parity ledgers (`prev` -> `next`) under monotonic ratchet laws:
 * - Any `green -> red` or `green -> unprobed` transition fails closed.
 * - Any method disappearing without a non-empty `next.retired[id]` entry fails closed.
 * - Any schema / Zod crash (`next.schemaCrashes > 0`) fails closed.
 * - Any aggregate `red`, `unprobed`, or `directRed` increase, or non-retired `green` drop, fails closed.
 * - `red -> green` and `unprobed -> green` progressions pass cleanly (`improved: true`).
 */
export function compareParities(prev: ParityLedger, next: ParityLedger): ParityComparison {
  const violations: ParityViolation[] = []
  validateLedgerInternals(prev, 'baseline', violations)
  validateLedgerInternals(next, 'current', violations)

  const baselineCounts = countParities(prev)
  const currentCounts = countParities(next)

  const regressedToRed: string[] = []
  const regressedToUnprobed: string[] = []
  const missingMethods: string[] = []
  const retiredMethods: string[] = []
  const newRedMethods: string[] = []
  const healedRedMethods: string[] = []
  const newlyProbedMethods: string[] = []
  const newlyUnprobedMethods: string[] = []
  const addedMethods: string[] = []

  let retiredGreen = 0
  const allPrevIds = Object.keys(prev.methods).toSorted(cmpStr)
  const allNextIds = Object.keys(next.methods).toSorted(cmpStr)

  for (const id of allPrevIds) {
    const before = prev.methods[id]
    const after = next.methods[id]
    if (after === undefined) {
      const retireReason = next.retired?.[id]
      if (typeof retireReason === 'string' && retireReason.trim() !== '') {
        retiredMethods.push(id)
        if (before === 'green') retiredGreen += 1
      } else {
        missingMethods.push(id)
        if (retireReason !== undefined) {
          violations.push({
            code: 'INVALID_RETIREMENT',
            methodId: id,
            message: `method "${id}" has an empty retirement reason`,
          })
        } else {
          violations.push({
            code: 'MISSING_METHOD',
            methodId: id,
            message: `method "${id}" (was ${String(before)}) disappeared without explicit retirement`,
          })
        }
      }
      continue
    }
    if (before === 'green' && after === 'red') {
      regressedToRed.push(id)
      newRedMethods.push(id)
      violations.push({
        code: 'GREEN_TO_RED',
        methodId: id,
        message: `method "${id}" regressed from green to red`,
      })
    } else if (before === 'green' && after === 'unprobed') {
      regressedToUnprobed.push(id)
      newlyUnprobedMethods.push(id)
      violations.push({
        code: 'GREEN_TO_UNPROBED',
        methodId: id,
        message: `method "${id}" regressed from green to unprobed`,
      })
    } else if (before === 'red' && after === 'green') {
      healedRedMethods.push(id)
    } else if (before === 'red' && after === 'unprobed') {
      newlyUnprobedMethods.push(id)
    } else if (before === 'unprobed' && after === 'green') {
      newlyProbedMethods.push(id)
    } else if (before === 'unprobed' && after === 'red') {
      newRedMethods.push(id)
      newlyProbedMethods.push(id)
    }
  }

  for (const id of allNextIds) {
    if (Object.hasOwn(prev.methods, id)) continue
    addedMethods.push(id)
    const status = next.methods[id]
    if (status === 'red') newRedMethods.push(id)
    else if (status === 'unprobed') newlyUnprobedMethods.push(id)
  }

  if (currentCounts.red > baselineCounts.red) {
    violations.push({
      code: 'RED_REGRESSION',
      message: `red methods regressed: ${String(baselineCounts.red)} -> ${String(currentCounts.red)}`,
      baseline: baselineCounts.red,
      current: currentCounts.red,
    })
  }
  const effectiveBaselineGreen = baselineCounts.green - retiredGreen
  if (currentCounts.green < effectiveBaselineGreen) {
    violations.push({
      code: 'GREEN_DROP',
      message: `green methods dropped: ${String(effectiveBaselineGreen)} -> ${String(currentCounts.green)}`,
      baseline: effectiveBaselineGreen,
      current: currentCounts.green,
    })
  }
  if (currentCounts.unprobed > baselineCounts.unprobed) {
    violations.push({
      code: 'UNPROBED_GROWTH',
      message: `unprobed methods grew: ${String(baselineCounts.unprobed)} -> ${String(currentCounts.unprobed)}`,
      baseline: baselineCounts.unprobed,
      current: currentCounts.unprobed,
    })
  }
  if (currentCounts.directRed > baselineCounts.directRed) {
    violations.push({
      code: 'DIRECT_RED_REGRESSION',
      message: `direct red routes regressed: ${String(baselineCounts.directRed)} -> ${String(currentCounts.directRed)}`,
      baseline: baselineCounts.directRed,
      current: currentCounts.directRed,
    })
  }
  if (currentCounts.schemaCrashes > 0 || currentCounts.schemaCrashes > baselineCounts.schemaCrashes) {
    violations.push({
      code: 'SCHEMA_CRASH',
      message: `schema/Zod crashes detected: ${String(currentCounts.schemaCrashes)} (baseline ${String(baselineCounts.schemaCrashes)})`,
      baseline: baselineCounts.schemaCrashes,
      current: currentCounts.schemaCrashes,
    })
  }

  const deltas: ParityDeltas = {
    total: currentCounts.total - baselineCounts.total,
    green: currentCounts.green - baselineCounts.green,
    red: currentCounts.red - baselineCounts.red,
    unprobed: currentCounts.unprobed - baselineCounts.unprobed,
    directRed: currentCounts.directRed - baselineCounts.directRed,
    schemaCrashes: currentCounts.schemaCrashes - baselineCounts.schemaCrashes,
  }
  const ok = violations.length === 0
  const improved = ok && (
    healedRedMethods.length > 0
    || newlyProbedMethods.length > 0
    || deltas.green > 0
    || deltas.red < 0
    || deltas.unprobed < 0
    || deltas.directRed < 0
  )
  const countsText = `green=${String(currentCounts.green)}/${String(currentCounts.total)} `
    + `red=${String(currentCounts.red)} unprobed=${String(currentCounts.unprobed)} `
    + `directRed=${String(currentCounts.directRed)} schemaCrashes=${String(currentCounts.schemaCrashes)}`
  const summary = ok
    ? `GREEN${improved ? ' (improved)' : ''}: ${countsText}`
    : `RED (${String(violations.length)} violation(s): ${[...new Set(violations.map((v) => v.code))].join(', ')}): ${countsText}`

  return {
    ok,
    improved,
    baselineCounts,
    currentCounts,
    deltas,
    violations,
    regressedToRed: regressedToRed.toSorted(cmpStr),
    regressedToUnprobed: regressedToUnprobed.toSorted(cmpStr),
    missingMethods: missingMethods.toSorted(cmpStr),
    retiredMethods: retiredMethods.toSorted(cmpStr),
    newRedMethods: newRedMethods.toSorted(cmpStr),
    healedRedMethods: healedRedMethods.toSorted(cmpStr),
    newlyProbedMethods: newlyProbedMethods.toSorted(cmpStr),
    newlyUnprobedMethods: newlyUnprobedMethods.toSorted(cmpStr),
    addedMethods: addedMethods.toSorted(cmpStr),
    summary,
  }
}

/** Check a current parity run against a committed baseline ledger (monotonic ratchet). */
export function checkBaseline(baseline: ParityLedger, current: ParityLedger): ParityComparison {
  return compareParities(baseline, current)
}

/** Render a deterministic human-readable report from a `ParityComparison`. */
export function formatParityReport(report: ParityComparison, opts: { readonly label?: string } = {}): string {
  const prefix = opts.label !== undefined && opts.label !== '' ? `parity-ratchet (${opts.label})` : 'parity-ratchet'
  const lines: string[] = [`${prefix}: ${report.summary}`]
  for (const v of report.violations) {
    lines.push(`  FAIL [${v.code}] ${v.message}`)
  }
  if (report.healedRedMethods.length > 0) {
    lines.push(`  healed (red -> green): ${report.healedRedMethods.join(', ')}`)
  }
  if (report.newlyProbedMethods.length > 0) {
    lines.push(`  newly probed: ${report.newlyProbedMethods.join(', ')}`)
  }
  if (report.addedMethods.length > 0) {
    lines.push(`  added: ${report.addedMethods.join(', ')}`)
  }
  if (report.retiredMethods.length > 0) {
    lines.push(`  retired: ${report.retiredMethods.join(', ')}`)
  }
  return `${lines.join('\n')}\n`
}

const USAGE = 'usage: parity-ratchet [--check-baseline <baseline.json> | --report <current.json> --baseline <baseline.json>'
  + ' | --compare <prev.json> <next.json>] [--json]\n'

/** CLI entry point for monotonic parity ratchet verification. Exit 0 pass, 1 violation, 2 usage/read error. */
export function parityRatchetMain(
  argv: readonly string[],
  out: (s: string) => void = (s) => { process.stdout.write(s) },
): number {
  let mode: 'check-baseline' | 'report' | 'compare' | 'help' | undefined
  let baselinePath: string | undefined
  let reportPath: string | undefined
  let prevPath: string | undefined
  let nextPath: string | undefined
  let json = false

  const take = (idx: number, flag: string): string => {
    const v = argv[idx]
    if (v === undefined || v.startsWith('--')) throw new Error(`missing value for ${flag}`)
    return v
  }
  const setMode = (next: NonNullable<typeof mode>): void => {
    if (mode !== undefined) throw new Error(`conflicting mode flags: "${mode}" and "${next}"`)
    mode = next
  }

  try {
    for (let i = 0; i < argv.length; i += 1) {
      const arg = argv[i] ?? ''
      if (arg === '--help' || arg === '-h') setMode('help')
      else if (arg === '--check-baseline') {
        setMode('check-baseline')
        const maybe = argv[i + 1]
        if (maybe !== undefined && !maybe.startsWith('--')) { baselinePath = maybe; i += 1 }
      } else if (arg === '--report') {
        setMode('report')
        reportPath = take(i + 1, '--report')
        i += 1
      } else if (arg === '--compare') {
        setMode('compare')
        prevPath = take(i + 1, '--compare <prev>')
        nextPath = take(i + 2, '--compare <next>')
        i += 2
      } else if (arg === '--baseline') {
        baselinePath = take(i + 1, '--baseline')
        i += 1
      } else if (arg === '--json') {
        json = true
      } else {
        throw new Error(`unknown argument "${arg}"`)
      }
    }
    if (mode === undefined || mode === 'help') {
      out(USAGE)
      return mode === 'help' ? 0 : 2
    }
    if (mode === 'check-baseline') {
      if (baselinePath === undefined) throw new Error('--check-baseline requires a baseline file path')
      const base = loadParityLedger(baselinePath)
      const selfCheck = checkBaseline(base, base)
      if (json) out(`${JSON.stringify({ schema: PARITY_RATCHET_SCHEMA, mode, ...selfCheck }, null, 2)}\n`)
      else out(formatParityReport(selfCheck, { label: base.commit ?? baselinePath }))
      return selfCheck.ok ? 0 : 1
    }
    if (mode === 'report') {
      if (baselinePath === undefined) throw new Error('--report requires --baseline <baseline.json>')
      const base = loadParityLedger(baselinePath)
      const curr = loadParityLedger(reportPath ?? '')
      const comparison = checkBaseline(base, curr)
      if (json) out(`${JSON.stringify({ schema: PARITY_RATCHET_SCHEMA, mode, ...comparison }, null, 2)}\n`)
      else out(formatParityReport(comparison, { label: base.commit !== undefined ? `vs ${base.commit}` : 'vs baseline' }))
      return comparison.ok ? 0 : 1
    }
    const prev = loadParityLedger(prevPath ?? '')
    const next = loadParityLedger(nextPath ?? '')
    const comparison = compareParities(prev, next)
    if (json) out(`${JSON.stringify({ schema: PARITY_RATCHET_SCHEMA, mode, ...comparison }, null, 2)}\n`)
    else out(formatParityReport(comparison, { label: 'compare' }))
    return comparison.ok ? 0 : 1
  } catch (err) {
    out(`parity-ratchet error: ${err instanceof Error ? err.message : String(err)}\n`)
    return 2
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = parityRatchetMain(process.argv.slice(2))
}
