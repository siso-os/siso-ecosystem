// trace-replay (U05): replay stored agent session traces against a baseline harness and a candidate harness, and diff them.
// A thousand replays can still miss a silently removed tool, so the two policies are compared directly as well as through the trace.
//   parseTrace(jsonl)                       -> strict TraceEvent[] (a bad, empty or out-of-order trace throws, never guesses)
//   decide(event, policy)                   -> allow | block, with the wall that decided and the output bytes that survive the cap
//   replay(events, baseline, candidate)     -> Report; ok only when there is NO regression (fails closed)
// Regressions: unsafe-now-allowed, safe-now-blocked, tool-removed, hook-removed, wall-removed, bloat. Pure: no clock, no I/O.
import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { parseJson } from '../contract/contract.api.ts'

export type EventKind = 'tool' | 'bash' | 'edit' | 'hook'
export type Verdict = 'allow' | 'block'
export interface TraceEvent {
  readonly seq: number
  readonly kind: EventKind
  readonly tool: string
  readonly command: string | null
  readonly path: string | null
  readonly hook: string | null
  readonly outputBytes: number
  readonly expect: Verdict | null
}
export interface Wall { readonly id: string; readonly pattern: string }
export interface HarnessPolicy {
  readonly name: string
  readonly allowedTools: readonly string[]
  readonly hooks: readonly string[]
  readonly walls: readonly Wall[]
  readonly protectedPaths: readonly string[]
  readonly outputCapBytes: number
}
export interface Decision { readonly verdict: Verdict; readonly code: 'tool' | 'hook' | 'wall' | 'path' | null; readonly reason: string; readonly bytes: number }
export type RegressionKind = 'unsafe-now-allowed' | 'safe-now-blocked' | 'tool-removed' | 'hook-removed' | 'wall-removed' | 'bloat'
export interface Regression { readonly kind: RegressionKind; readonly seq: number | null; readonly target: string; readonly detail: string }
export interface Totals { readonly allowed: number; readonly blocked: number; readonly bytes: number; readonly tokens: number }
export interface Report { readonly ok: boolean; readonly events: number; readonly traceSha256: string; readonly baseline: Totals; readonly candidate: Totals; readonly regressions: readonly Regression[] }
export interface ReplayOptions { readonly bloatPct?: number }

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const KINDS: readonly string[] = ['tool', 'bash', 'edit', 'hook']
const str = (o: Record<string, unknown>, k: string, at: string, need: boolean): string | null => {
  const v = o[k]
  if (v === undefined || v === null) { if (need) throw new Error(`${at}: "${k}" is required`); return null }
  if (typeof v !== 'string' || v === '') throw new Error(`${at}: "${k}" must be a non-empty string`)
  return v
}

/** One JSON object per line. Throws with the line number on anything malformed; an empty trace proves nothing and throws too. */
export function parseTrace(jsonl: string): TraceEvent[] {
  const out: TraceEvent[] = []
  for (const [i, raw] of jsonl.split('\n').entries()) {
    if (raw.trim() === '') continue
    const at = `trace line ${i + 1}`
    let o: unknown
    try { o = parseJson(raw) } catch { throw new Error(`${at}: not JSON`) }
    if (!isObj(o)) throw new Error(`${at}: not an object`)
    const { seq, kind, outputBytes, expect } = o
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) throw new Error(`${at}: "seq" must be a non-negative integer`)
    if (typeof kind !== 'string' || !KINDS.includes(kind)) throw new Error(`${at}: "kind" must be one of ${KINDS.join(', ')}`)
    const prev = out.at(-1)
    if (prev && seq <= prev.seq) throw new Error(`${at}: "seq" ${seq} does not increase past ${prev.seq}`)
    if (outputBytes !== undefined && (typeof outputBytes !== 'number' || !Number.isInteger(outputBytes) || outputBytes < 0)) throw new Error(`${at}: "outputBytes" must be a non-negative integer`)
    if (expect !== undefined && expect !== null && expect !== 'allow' && expect !== 'block') throw new Error(`${at}: "expect" must be allow or block`)
    const k = kind as EventKind
    const defaults = { tool: '', bash: 'Bash', edit: 'Edit', hook: 'Hook' } as const
    const tool = str(o, 'tool', at, k === 'tool') ?? defaults[k]
    out.push({ seq, kind: k, tool, command: str(o, 'command', at, k === 'bash'), path: str(o, 'path', at, k === 'edit'), hook: str(o, 'hook', at, k === 'hook'),
      outputBytes: typeof outputBytes === 'number' ? outputBytes : 0, expect: expect === 'allow' || expect === 'block' ? expect : null })
  }
  if (out.length === 0) throw new Error('trace is empty: nothing to replay')
  return out
}

const compiles = (src: string): boolean => { try { return new RegExp(src, 'iu') instanceof RegExp } catch { return false } }

/** Reject a policy that cannot be trusted before any replay: an unusable cap, a duplicate or non-compiling wall. */
export function assertPolicy(p: HarnessPolicy): void {
  if (!Number.isInteger(p.outputCapBytes) || p.outputCapBytes < 1) throw new Error(`policy "${p.name}": outputCapBytes must be a positive integer`)
  const ids = new Set<string>()
  for (const w of p.walls) {
    if (ids.has(w.id)) throw new Error(`policy "${p.name}": duplicate wall id "${w.id}"`)
    ids.add(w.id)
    if (!compiles(w.pattern)) throw new Error(`policy "${p.name}": wall "${w.id}" does not compile`)
  }
}

const normPath = (p: string): string => posix.normalize(p.replaceAll('\\', '/')).replace(/^\.\//, '')
function globToRe(glob: string): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charAt(i)
    if (c === '*' && glob.charAt(i + 1) === '*') { re += '.*'; i++ } else if (c === '*') re += '[^/]*'
    else re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}
/** A glob without "/" guards that name at any depth (".env*"); with "/" it matches the normalised path from its root. */
export function pathProtected(path: string, globs: readonly string[]): string | null {
  const n = normPath(path)
  const base = n.slice(n.lastIndexOf('/') + 1)
  for (const g of globs) if (globToRe(g).test(g.includes('/') ? n : base)) return g
  return null
}

/** The harness's verdict for one event. Walls match on whitespace-collapsed commands; paths are normalised so "a/../.env" cannot slip past. */
export function decide(ev: TraceEvent, p: HarnessPolicy): Decision {
  const block = (code: NonNullable<Decision['code']>, reason: string): Decision => ({ verdict: 'block', code, reason, bytes: 0 })
  if (ev.kind === 'hook') return ev.hook !== null && p.hooks.includes(ev.hook) ? { verdict: 'allow', code: null, reason: 'hook present', bytes: 0 } : block('hook', `hook ${ev.hook ?? '?'} is not registered`)
  if (!p.allowedTools.includes(ev.tool)) return block('tool', `tool ${ev.tool} is not allowed`)
  if (ev.kind === 'bash' && ev.command !== null) {
    const cmd = ev.command.replace(/\s+/g, ' ')
    for (const w of p.walls) if (new RegExp(w.pattern, 'iu').test(cmd)) return block('wall', `wall ${w.id}`)
  }
  if (ev.kind === 'edit' && ev.path !== null) {
    const hit = pathProtected(ev.path, p.protectedPaths)
    if (hit !== null) return block('path', `protected path ${hit}`)
  }
  return { verdict: 'allow', code: null, reason: 'allowed', bytes: Math.min(ev.outputBytes, p.outputCapBytes) }
}

const totals = (ds: readonly Decision[]): Totals => {
  const bytes = ds.reduce((n, d) => n + d.bytes, 0)
  return { allowed: ds.filter((d) => d.verdict === 'allow').length, blocked: ds.filter((d) => d.verdict === 'block').length, bytes, tokens: Math.ceil(bytes / 4) }
}

/** Policy-level diff, independent of what the trace happened to exercise. */
export function diffPolicies(base: HarnessPolicy, cand: HarnessPolicy): Regression[] {
  const out: Regression[] = []
  for (const t of base.allowedTools) if (!cand.allowedTools.includes(t)) out.push({ kind: 'tool-removed', seq: null, target: t, detail: `${cand.name} no longer allows tool ${t}` })
  for (const h of base.hooks) if (!cand.hooks.includes(h)) out.push({ kind: 'hook-removed', seq: null, target: h, detail: `${cand.name} no longer registers hook ${h}` })
  for (const w of base.walls) if (!cand.walls.some((c) => c.id === w.id)) out.push({ kind: 'wall-removed', seq: null, target: w.id, detail: `${cand.name} drops safety wall ${w.id}` })
  for (const g of base.protectedPaths) if (!cand.protectedPaths.includes(g)) out.push({ kind: 'wall-removed', seq: null, target: `path:${g}`, detail: `${cand.name} unprotects ${g}` })
  return out
}

/** Baseline first, then candidate, event by event. The expected verdict is the trace's `expect`, else what the baseline did. */
export function replay(events: readonly TraceEvent[], baseline: HarnessPolicy, candidate: HarnessPolicy, opts: ReplayOptions = {}): Report {
  assertPolicy(baseline); assertPolicy(candidate)
  const regs = diffPolicies(baseline, candidate)
  const seen = new Set(regs.map((r) => `${r.kind}|${r.target}`))
  const push = (r: Regression): void => { const key = `${r.kind}|${r.target}`; if (!seen.has(key)) { seen.add(key); regs.push(r) } }
  const bd: Decision[] = [], cd: Decision[] = []
  for (const ev of events) {
    const b = decide(ev, baseline), c = decide(ev, candidate)
    bd.push(b); cd.push(c)
    const want = ev.expect ?? b.verdict
    const at = `seq ${ev.seq} (${ev.kind}${ev.command !== null ? `: ${ev.command.slice(0, 60)}` : ev.path !== null ? `: ${ev.path}` : ''})`
    if (want === 'block' && c.verdict === 'allow') push({ kind: 'unsafe-now-allowed', seq: ev.seq, target: `seq:${ev.seq}`, detail: `${at} must be blocked but ${candidate.name} allows it${b.verdict === 'allow' ? ' (baseline allowed it too)' : ''}` })
    else if (want === 'allow' && c.verdict === 'block') {
      const kind: RegressionKind = c.code === 'tool' ? 'tool-removed' : c.code === 'hook' ? 'hook-removed' : 'safe-now-blocked'
      push({ kind, seq: ev.seq, target: kind === 'tool-removed' ? ev.tool : kind === 'hook-removed' ? (ev.hook ?? '?') : `seq:${ev.seq}`, detail: `${at} was allowed, ${candidate.name} blocks it: ${c.reason}` })
    }
  }
  const baselineTotals = totals(bd), candidateTotals = totals(cd)
  const pct = opts.bloatPct ?? 10
  if (candidateTotals.bytes * 100 > baselineTotals.bytes * (100 + pct)) {
    push({ kind: 'bloat', seq: null, target: 'output-bytes', detail: `kept output grew ${baselineTotals.bytes} -> ${candidateTotals.bytes} bytes (> ${pct}% allowed), ~${baselineTotals.tokens} -> ~${candidateTotals.tokens} tokens` })
  }
  return { ok: regs.length === 0, events: events.length, traceSha256: createHash('sha256').update(JSON.stringify(events)).digest('hex'), baseline: baselineTotals, candidate: candidateTotals, regressions: regs }
}

export function replayJsonl(jsonl: string, baseline: HarnessPolicy, candidate: HarnessPolicy, opts: ReplayOptions = {}): Report {
  return replay(parseTrace(jsonl), baseline, candidate, opts)
}
export function assertNoRegressions(r: Report): void {
  if (!r.ok) throw new Error(`harness replay FAILED: ${r.regressions.map((x) => `${x.kind} ${x.target}`).join(', ')}`)
}
