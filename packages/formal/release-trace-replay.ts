#!/usr/bin/env node
// release-trace-replay: binds live-promotion.qnt to packages/deploy/release-gate.ts ("true to the code": no spec without a replay).
//   node formal/release-trace-replay.ts <trace.itf.json>...      exit 0 conforms, 1 diverges, 2 usage
// For every state of a Quint ITF trace it checks, against the real gate: (1) the action the spec took is accepted by the
// code, (2) the code's next state equals the spec's field for field (kill switch included), (3) the set of events the
// code enables equals the spec's `en` (what catches a too-permissive OR a too-strict gate), and (4) no invariant broke.
// regen() drives Quint itself: witness traces (one per milestone) and random traces along which `inv` must hold.
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { availableParallelism } from 'node:os'
import { isRecord, mapBounded, readJsonFile } from '../contract/contract.api.ts'
import { broken, createGate, DRIFT_CAP, enabled, FORWARD, HB_LIMIT, initial, INVARIANTS, KINDS, SPEC_TARGET, WAYS_BACK, type Event, type Fault, type Gate, type KillSwitch, type Kind, type State, type Target } from '../deploy/index.ts'

/** The environment's preflight events (PREFLIGHT in the spec). */
export const PREFLIGHT: readonly string[] = ['plan', 'replayPlan', 'commit', 'flagDiverge', 'flagAlign']
export const SPEC = fileURLToPath(new URL('./live-promotion.qnt', import.meta.url))
export const MAIN = 'live_promotion'
export const WITNESSES = ['wPromoted', 'wConfirmed', 'wRolledBack', 'wHeartbeatSilence', 'wRollbackUnderGlobal', 'wRollbackUnderBackend', 'wRollbackUnderBrand', 'wAbortUnderKill', 'wOtherBackendDoesNotBite', 'wOtherBrandDoesNotBite', 'wStalePlanBlocks', 'wDriftBlocks', 'wFlagBlocks'] as const
/** The step action each witness is searched with: the three rollback-under-one-level witnesses use the spec's directed
 *  steps (same transitions as `step`, the environment's config choice narrowed), so they are reached in seconds. */
export const WITNESS_STEP: Readonly<Record<(typeof WITNESSES)[number], string>> = {
  wPromoted: 'stepCore', wConfirmed: 'stepCore', wRolledBack: 'stepCore', wHeartbeatSilence: 'stepCore', wAbortUnderKill: 'stepCore', wOtherBackendDoesNotBite: 'stepCore', wOtherBrandDoesNotBite: 'stepCore',
  wStalePlanBlocks: 'stepReplay', wDriftBlocks: 'stepCommit', wFlagBlocks: 'stepFlag', wRollbackUnderGlobal: 'stepGlobalOnly', wRollbackUnderBackend: 'stepBackendOnly', wRollbackUnderBrand: 'stepBrandOnly',
}
/** The seed each witness is searched with. Every seed reaches every witness within the sample cap (a 32-seed sweep:
 *  640 of 640 runs); these are the seeds that reach it early, so a search costs its startup, not its luck. */
export const WITNESS_SEED: Readonly<Record<(typeof WITNESSES)[number], number>> = {
  wPromoted: 24, wConfirmed: 20, wRolledBack: 20, wHeartbeatSilence: 24, wRollbackUnderGlobal: 12, wRollbackUnderBackend: 22, wRollbackUnderBrand: 17,
  wAbortUnderKill: 15, wOtherBackendDoesNotBite: 11, wOtherBrandDoesNotBite: 4, wStalePlanBlocks: 11, wDriftBlocks: 11, wFlagBlocks: 11,
}
export type Json = null | boolean | number | string | Json[] | { [k: string]: Json }

/** Numbers numerically, everything else by UTF-16 code units: the order the code's toSorted() leaves its arrays in. */
const order = (a: Json | undefined, b: Json | undefined): number => {
  if (typeof a === 'number' && typeof b === 'number') return a - b
  const x = typeof a === 'string' ? a : JSON.stringify(a ?? null), y = typeof b === 'string' ? b : JSON.stringify(b ?? null)
  return x < y ? -1 : x > y ? 1 : 0
}

/** ITF value to plain JS: bigints to numbers, sets to sorted arrays, records to objects (the #meta key dropped). */
export function decode(v: Json): Json {
  if (Array.isArray(v)) return v.map(decode)
  if (v === null || typeof v !== 'object') return v
  if ('#bigint' in v) { const n = Number(v['#bigint']); if (!Number.isSafeInteger(n)) throw new RangeError(`itf: ${JSON.stringify(v['#bigint'])} is not a safe integer`); return n }
  if ('#set' in v) return (v['#set'] as Json[]).map(decode).toSorted(order)
  if ('#tup' in v) return (v['#tup'] as Json[]).map(decode)
  if ('#map' in v) return (v['#map'] as Json[][]).map(([k, x]) => [decode(k ?? null), decode(x ?? null)]) // pairs: keys may be records
  return Object.fromEntries(Object.entries(v).filter(([k]) => k !== '#meta').map(([k, x]) => [k, decode(x)]))
}

interface SpecStep { st: State; lastAction: { kind: Kind | 'init'; sha: number; ks?: KillSwitch }; en: Kind[]; enKilled?: Kind[]; enClear?: Kind[] }
const isKinds = (v: unknown): boolean => Array.isArray(v) && v.every((x: unknown) => KINDS.some((kind) => kind === x))
/** en is required; enKilled/enClear and lastAction.ks are checked when present (older traces carry neither). The spec's
 *  init step names its action `init`; replay accepts that only at state 0. */
const isSpecStep = (v: unknown): v is SpecStep => {
  if (!isRecord(v) || !isRecord(v['st']) || !isRecord(v['lastAction']) || !isKinds(v['en'])) return false
  const a = v['lastAction']
  return typeof a['sha'] === 'number' && (a['kind'] === 'init' || KINDS.some((k) => k === a['kind'])) && (a['ks'] === undefined || isRecord(a['ks'])) &&
    (v['enKilled'] === undefined || isKinds(v['enKilled'])) && (v['enClear'] === undefined || isKinds(v['enClear']))
}
/** One decoded ITF state as the spec's step record, or a TypeError naming the state (no cast: the shape is checked). */
const specStep = (v: unknown, i: number): SpecStep => {
  if (!isSpecStep(v)) throw new TypeError(`itf state ${i}: not a spec step (st, lastAction {kind, sha, ks}, en, enKilled, enClear)`)
  return v
}
/** The spec's `killed`, restated (checkBinding holds the .qnt's definition to exactly this text). */
export const SPEC_KILLED_DEF = 'pure def killed(s: State): bool =\n    s.killSwitch.global or s.killSwitch.backends.contains(s.target.backend) or s.killSwitch.brands.contains(s.target.brand)'
const specKilled = (k: KillSwitch, t: Target): boolean => k.global || k.backends.includes(t.backend) || k.brands.includes(t.brand)
/** Every config shape a level can take for a target: each level alone, each naming another target, mixes, all, none. */
export const probeConfigs = (t: Target): KillSwitch[] => {
  const ob = `other-${t.backend}`, or = `other-${t.brand}`
  return [
    { global: false, backends: [], brands: [] }, { global: true, backends: [], brands: [] },
    { global: false, backends: [t.backend], brands: [] }, { global: false, backends: [ob], brands: [] },
    { global: false, backends: [], brands: [t.brand] }, { global: false, backends: [], brands: [or] },
    { global: false, backends: [ob], brands: [or] }, { global: false, backends: [t.backend, ob], brands: [or] },
    { global: false, backends: [ob], brands: [or, t.brand] }, { global: true, backends: [t.backend, ob], brands: [t.brand, or] },
    { global: true, backends: [ob], brands: [or] }, { global: false, backends: [t.backend], brands: [t.brand] },
  ].map((k) => ({ global: k.global, backends: k.backends.toSorted(), brands: k.brands.toSorted() }))
}
/** The kill-sensitive events (FORWARD and WAYS_BACK) the code enables in `s` under kill switch `ks`. */
export const enabledUnder = (s: State, ks: KillSwitch, gate: Gate): Kind[] => [...FORWARD, ...WAYS_BACK].filter((k) => gate({ ...s, killSwitch: ks }, { kind: k, sha: 1 }).ok).toSorted()
const checkCounterfactual = (code: State, spec: SpecStep, gate: Gate): string | null => {
  if (!Array.isArray(spec.enKilled) || !Array.isArray(spec.enClear)) return 'the trace carries no enKilled / enClear (regenerate it from live-promotion.qnt)'
  for (const ks of probeConfigs(code.target)) {
    const want = [...(specKilled(ks, code.target) ? spec.enKilled : spec.enClear)].toSorted()
    const got = enabledUnder(code, ks, gate)
    if (!isDeepStrictEqual(got, want)) return `under kill switch ${JSON.stringify(ks)}: code enables [${got.join(',')}], spec [${want.join(',')}]`
  }
  return null
}
export interface Mismatch { index: number; action: string; reason: string; fields?: string[] }
export interface Replay { ok: boolean; steps: number; kinds: Kind[]; mismatch: Mismatch | null }

const diff = (code: State, spec: State): string[] => (Object.keys(code) as (keyof State)[]).filter((k) => !isDeepStrictEqual(code[k], spec[k])).map((k) => `${k}: spec ${JSON.stringify(spec[k])}, code ${JSON.stringify(code[k])}`)

export function replay(trace: { states: Json[] }, gate: Gate = createGate()): Replay {
  const states = trace.states.map((s, i) => specStep(decode(s), i))
  const kinds: Kind[] = []
  const first = states[0]
  if (!first) return { ok: false, steps: 0, kinds, mismatch: { index: 0, action: 'init', reason: 'trace has no states' } }
  let code = initial(first.st.target)
  const bad0 = diff(code, first.st)
  if (bad0.length) return { ok: false, steps: 0, kinds, mismatch: { index: 0, action: 'init', reason: 'initial state differs', fields: bad0 } }
  const en0 = enabled(code, gate).toSorted()
  if (!isDeepStrictEqual(en0, [...first.en].toSorted())) return { ok: false, steps: 0, kinds, mismatch: { index: 0, action: 'init', reason: `enabled events differ: spec [${first.en.join(',')}], code [${en0.join(',')}]` } }
  const by0 = checkCounterfactual(code, first, gate)
  if (by0) return { ok: false, steps: 0, kinds, mismatch: { index: 0, action: 'init', reason: by0 } }
  for (let i = 1; i < states.length; i++) {
    const s = states[i]
    if (!s) continue
    const a = s.lastAction
    if (a.kind === 'init') throw new TypeError(`itf state ${i}: init after state 0`)
    kinds.push(a.kind)
    if (a.kind === 'setKillSwitch' && a.ks === undefined) throw new TypeError(`itf state ${i}: setKillSwitch carries no ks`)
    const event: Event = a.kind === 'setKillSwitch' && a.ks !== undefined ? { kind: a.kind, killSwitch: a.ks } : { kind: a.kind, sha: a.sha }
    const r = gate(code, event)
    if (!r.ok) return { ok: false, steps: i - 1, kinds, mismatch: { index: i, action: a.kind, reason: `spec took ${a.kind}; code refused it: ${JSON.stringify(r.effects[0])}` } }
    code = r.state
    const d = diff(code, s.st)
    if (d.length) return { ok: false, steps: i - 1, kinds, mismatch: { index: i, action: a.kind, reason: `state differs after ${a.kind}`, fields: d } }
    const en = enabled(code, gate).toSorted()
    if (!isDeepStrictEqual(en, [...s.en].toSorted())) {
      const extra = en.filter((k) => !s.en.includes(k)), missing = s.en.filter((k) => !en.includes(k))
      return { ok: false, steps: i - 1, kinds, mismatch: { index: i, action: a.kind, reason: `enabled events differ after ${a.kind}: code allows [${extra.join(',')}] the spec forbids; code refuses [${missing.join(',')}] the spec allows` } }
    }
    const by = checkCounterfactual(code, s, gate)
    if (by) return { ok: false, steps: i - 1, kinds, mismatch: { index: i, action: a.kind, reason: `after ${a.kind}, ${by}` } }
    const b = broken(code, gate)
    if (b.length) return { ok: false, steps: i - 1, kinds, mismatch: { index: i, action: a.kind, reason: `invariant broken: ${b.join(', ')}` } }
  }
  return { ok: true, steps: states.length - 1, kinds, mismatch: null }
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean => isDeepStrictEqual([...a].toSorted(), [...b].toSorted())
const setOfSrc = (qnt: string, name: string): string[] => {
  const m = new RegExp(`pure val ${name}[^=]*=\\s*Set\\(([^)]*)\\)`).exec(qnt)
  return m?.[1]?.split(',').map((k) => k.trim().replace(/"/g, '')).filter((k) => k !== '') ?? []
}

/** Spec and code agree on constants, event kinds, the forward and way-back sets, the target and all nine invariants. */
export function checkBinding(qnt: string): string[] {
  const out: string[] = []
  const hb = /pure val HB_LIMIT\s*=\s*(\d+)/.exec(qnt)?.[1]
  if (Number(hb) !== HB_LIMIT) out.push(`HB_LIMIT: spec ${hb ?? 'missing'}, code ${HB_LIMIT}`)
  const dc = /pure val DRIFT_CAP\s*=\s*(\d+)/.exec(qnt)?.[1]
  if (Number(dc) !== DRIFT_CAP) out.push(`DRIFT_CAP: spec ${dc ?? 'missing'}, code ${DRIFT_CAP}`)
  const kinds = setOfSrc(qnt, 'KINDS')
  if (!sameSet(kinds, KINDS)) out.push(`event kinds differ: spec [${kinds.join(',')}], code [${KINDS.join(',')}]`)
  if (!sameSet(setOfSrc(qnt, 'FORWARD'), FORWARD)) out.push(`FORWARD differs: spec [${setOfSrc(qnt, 'FORWARD').join(',')}], code [${FORWARD.join(',')}]`)
  if (!sameSet(setOfSrc(qnt, 'WAYS_BACK'), WAYS_BACK)) out.push(`WAYS_BACK differs: spec [${setOfSrc(qnt, 'WAYS_BACK').join(',')}], code [${WAYS_BACK.join(',')}]`)
  const t = /pure val TARGET[^=]*=\s*\{\s*backend:\s*"([^"]*)",\s*brand:\s*"([^"]*)"\s*\}/.exec(qnt)
  if (t?.[1] !== SPEC_TARGET.backend || t[2] !== SPEC_TARGET.brand) out.push(`TARGET differs: spec ${t ? `${t[1]}/${t[2]}` : 'missing'}, code ${SPEC_TARGET.backend}/${SPEC_TARGET.brand}`)
  if (!qnt.includes(SPEC_KILLED_DEF)) out.push('killed: the spec\'s definition is not the one the replay restates (SPEC_KILLED_DEF)')
  const guardBody = qnt.slice(qnt.indexOf('pure def guard('), qnt.indexOf('pure def fwd('))
  if (guardBody === '' || /killSwitch/.test(guardBody)) out.push('guard: must read the kill switch only through killed(s), or enKilled/enClear no longer cover every config')
  const invLine = qnt.slice(qnt.indexOf('val inv ='))
  for (const inv of INVARIANTS) {
    if (!new RegExp(`val ${inv} =`).test(qnt)) out.push(`invariant ${inv} is not defined in the spec`)
    if (!new RegExp(`(?:=|\\band) ${inv}(?: and\\b|\\s*$)`, 'm').test(invLine.split('\n')[0] ?? '')) out.push(`invariant ${inv} is not part of \`inv\``)
  }
  return out
}

export interface QuintRun { status: number | null; out: string }
export function quint(bin: string, args: readonly string[], timeoutMs = 300_000): QuintRun {
  const r = spawnSync(bin, [...args], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 << 20 })
  return { status: r.status, out: `${r.stdout}${r.stderr}${r.error ? `\n${r.error.message}` : ''}` }
}

/** The same as quint(), without blocking: witness searches run side by side. */
export function quintAsync(bin: string, args: readonly string[], timeoutMs = 300_000): Promise<QuintRun> {
  return new Promise((done) => {
    const p = spawn(bin, [...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    p.stdout.on('data', (d: Buffer) => { out += d.toString() })
    p.stderr.on('data', (d: Buffer) => { out += d.toString() })
    const timer = setTimeout(() => { p.kill('SIGKILL'); out += `\nquint: killed after ${timeoutMs} ms` }, timeoutMs)
    p.on('error', (e) => { clearTimeout(timer); done({ status: null, out: `${out}\n${e.message}` }) })
    p.on('close', (code) => { clearTimeout(timer); done({ status: code, out }) })
  })
}

/** Witness traces (each must be reached) and `nRandom` random traces along which `inv` must hold, written to outDir. */
export async function regen(bin: string, outDir: string, opts: { seed?: number; spec?: string; witnessSamples?: number; randomSamples?: number; nRandom?: number } = {}): Promise<{ witnesses: string[]; unreached: string[]; random: QuintRun }> {
  mkdirSync(outDir, { recursive: true })
  const common = ['run', opts.spec ?? SPEC, `--main=${MAIN}`, '--n-threads=1']
  await quintAsync(bin, [...common, '--max-samples=1', '--max-steps=1'])
  const witnessRuns = mapBounded(WITNESSES, availableParallelism(), async (w) => ({ w, r: await quintAsync(bin, [...common, `--seed=${opts.seed ?? WITNESS_SEED[w]}`, `--step=${WITNESS_STEP[w]}`, `--invariant=${w}`, `--max-samples=${opts.witnessSamples ?? 50_000}`, '--max-steps=60', `--out-itf=${join(outDir, `${w}.itf.json`)}`]) }))
  const random = quintAsync(bin, [...common, `--seed=${opts.seed ?? 11}`, '--invariant=inv', `--max-samples=${opts.randomSamples ?? 300}`, '--max-steps=40', `--n-traces=${opts.nRandom ?? 3}`, `--out-itf=${join(outDir, 'random.{seq}.itf.json')}`])
  const done = await witnessRuns
  const reached = (r: QuintRun): boolean => r.status === 1 && /Invariant violated/.test(r.out)
  return { witnesses: done.filter((x) => reached(x.r)).map((x) => x.w), unreached: done.filter((x) => !reached(x.r)).map((x) => x.w), random: await random }
}

/** Independent oracle with no Quint: a seeded random walk of the gate over every kind and every kill-switch shape. */
export function walk(gate: Gate, seed: number, steps: number, target: Target = SPEC_TARGET): { broken: Set<string>; reached: Set<string> } {
  // mulberry32: a bare LCG's consecutive draws are correlated enough that some event never follows another
  let x = seed >>> 0 || 1
  const rnd = (n: number): number => {
    x = (x + 0x6d2b79f5) >>> 0
    let t = Math.imul(x ^ (x >>> 15), x | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) % n
  }
  // Half the switch changes clear it; the rest are one level alone, a level naming another target, or all at once.
  const shapes: KillSwitch[] = [
    { global: false, backends: [], brands: [] }, { global: false, backends: [], brands: [] }, { global: false, backends: [], brands: [] }, { global: false, backends: [], brands: [] },
    { global: true, backends: [], brands: [] }, { global: false, backends: [target.backend], brands: [] }, { global: false, backends: [], brands: [target.brand] },
    { global: false, backends: [`not-${target.backend}`], brands: [`not-${target.brand}`] },
  ]
  let s = initial(target)
  const brokenSet = new Set<string>(), reached = new Set<string>()
  for (let i = 0; i < steps; i++) {
    // Many short walks, not one long one: SHAs only ever become proven, so a long walk runs out of unproven ones.
    if (i % 500 === 0) s = initial(target)
    // While a release is watched, time passes often (a third of the draws), so the heartbeat deadline is really tested.
    const kind = s.watching && rnd(3) === 0 ? 'tick' : KINDS[rnd(KINDS.length)]
    if (!kind) continue
    // Kill-switch changes and the preflight events are rarer than the rest, so promotions still happen between them.
    if (kind === 'setKillSwitch' && rnd(2) === 0) continue
    // A stale plan and a diverging flag block every swap until cleared, so they are rarer still (drift clears on shipDev).
    if ((kind === 'replayPlan' || kind === 'flagDiverge') && rnd(8) !== 0) continue
    const ev: Event = kind === 'setKillSwitch' ? { kind, killSwitch: shapes[rnd(shapes.length)] ?? { global: true, backends: [], brands: [] } } : { kind, sha: 1 + rnd(8) }
    const r = gate(s, ev)
    if (!r.ok) continue
    s = r.state
    reached.add(kind)
    for (const b of broken(s, gate)) brokenSet.add(b)
  }
  return { broken: brokenSet, reached }
}

export const faultyGate = (f: Fault): Gate => createGate({ faults: [f] })

function main(paths: string[]): number {
  if (!paths.length) { process.stderr.write('usage: release-trace-replay.ts <trace.itf.json>...\n'); return 2 }
  let failed = 0
  for (const p of paths) {
    const r = replay(readJsonFile(p) as { states: Json[] })
    if (r.ok) process.stdout.write(`release-trace-replay: ${p} conforms (${r.steps} steps)\n`)
    else { failed++; const mm = r.mismatch; process.stdout.write(`release-trace-replay: ${p} DIVERGES at state ${mm?.index}: ${mm?.reason}${mm?.fields ? `\n  ${mm.fields.join('\n  ')}` : ''}\n`) }
  }
  return failed ? 1 : 0
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exit(main(process.argv.slice(2)))
