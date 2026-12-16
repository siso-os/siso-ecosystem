#!/usr/bin/env node
// release-gate: the release state machine with a THREE-LEVEL kill switch, as one pure function
//   step(state, event, ctx) -> { ok, state, effects }          effects are data, never I/O
// v1 (fixtures/release-gate-v1.ts) had one boolean that refused migrate and beginSwap. v2's kill switch is
// { global, backends[], brands[] }. A level is ACTIVE for a release when global is on, when the release's target
// backend is listed, or when its target brand is listed (a level naming ANOTHER backend or brand does not bite). Any
// active level refuses every forward move (FORWARD):
//   migrate                 no schema change under a kill switch
//   beginSwap, completeSwap the swap: LIVE never moves under a kill switch, not even a swap already holding calls
//   confirm                 the promotion: marking the watched SHA last-good would erase the way back
// and never refuses a way back (WAYS_BACK):
//   rollback                `--live back`: LIVE returns to last-good with the same guard whatever the switch says
//   abortSwap               new in v2: a swap caught mid-flight releases its held calls and leaves LIVE where it was
//                           (without it, a switch thrown mid-swap would hold calls forever)
// The three preflight guards are state too, so the spec models them: the generation fence (completeSwap applies the
// plan and the next plan is one ahead; replayPlan brings back a stale one, plan recomputes; beginSwap needs plan >
// applied), the drift cap (commit counts unshipped commits; beginSwap needs drift <= the cap; shipping a nearer DEV SHA
// or a completed swap resets it) and flag parity (flagDiverge / flagAlign; beginSwap
// needs DEV's flags to match LIVE's). A ctx fence, drift or flag registry is checked on top, as before.
// The seven v1 invariants hold unchanged, plus two kill-switch invariants, the three guard invariants and releaseCanEnd:
//   inv_killswitch_3level_never_blocks_rollback  every way back is enabled exactly as it would be with every level off
//   inv_killswitch_3level_blocks_forward         no forward move was ever taken while a level was active, and while
//                                                one is active no forward move is enabled
// The kill switch lives in the state (event setKillSwitch; syncKillSwitch turns a loaded config into that event), so the
// Quint spec models it. A config passed in ctx is OR-ed in on top, so a switch thrown in the config bites on the very next
// step even before the state has synced; it can only refuse more forward moves and never touches a way back.
// Spec: formal/live-promotion.qnt. formal/release-trace-replay.ts replays its traces here state for state, `en` for `en`.
//   node deploy/release-gate.ts check --config FILE --backend B --brand R [--json]   exit 0 clear, 3 kill switch active
//   node deploy/release-gate.ts can <event> --config FILE --backend B --brand R      exit 0 allowed, 3 refused by it
import { readFileSync, realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { err, ok, type Parsed } from '../contract/index.ts'
import { isRecord, parseStrictJson, unknownKeys, unreachable } from '../contract/contract.api.ts'
import { checkFence } from '../contract/reliability.api.ts'

export const HEARTBEAT_WINDOW_SEC = 60
export const TICK_SEC = 20
export const HB_LIMIT = HEARTBEAT_WINDOW_SEC / TICK_SEC // 3 ticks; must equal HB_LIMIT in live-promotion.qnt

export const KINDS = ['shipDev', 'checksPass', 'staffWalk', 'startShow', 'endShow', 'lift', 'freeze', 'backup', 'migrate', 'beginSwap', 'callArrives', 'completeSwap', 'abortSwap', 'heartbeat', 'tick', 'confirm', 'rollback', 'setKillSwitch', 'plan', 'replayPlan', 'commit', 'flagDiverge', 'flagAlign'] as const
export type Kind = (typeof KINDS)[number]
export const FORWARD: readonly Kind[] = ['migrate', 'beginSwap', 'completeSwap', 'confirm']
export const WAYS_BACK: readonly Kind[] = ['rollback', 'abortSwap']

export interface KillSwitch { readonly global: boolean; readonly backends: readonly string[]; readonly brands: readonly string[] }
export interface Target { readonly backend: string; readonly brand: string }
export const KILL_OFF: KillSwitch = { global: false, backends: [], brands: [] }
/** The target the spec's traces use (TARGET in live-promotion.qnt). */
export const SPEC_TARGET: Target = { backend: 'api', brand: 'acme' }

export interface Event { readonly kind: Kind; readonly sha?: number; readonly killSwitch?: KillSwitch }

export interface State {
  dev: number; live: number; lastGood: number
  passed: number[]; walked: number[]; backups: number[]; migrated: number[]; bad: number[]
  showOn: boolean; frozen: boolean; swapping: boolean; held: boolean; watching: boolean; hbSeen: boolean; hbAge: number
  movedDuringShow: boolean; movedWhileFrozen: boolean; migratedWithoutBackup: boolean; refusedDuringSwap: boolean
  target: Target; killSwitch: KillSwitch; forwardWhileKilled: boolean
  planGen: number; appliedGen: number; drift: number; flagDrift: boolean; staleSwap: boolean; driftSwap: boolean; paritySwap: boolean
}
/** Unshipped commits the state machine allows before beginSwap is refused (DRIFT_CAP in live-promotion.qnt). */
export const DRIFT_CAP = 2
export const initial = (target: Target = SPEC_TARGET): State => ({
  dev: 0, live: 0, lastGood: 0, passed: [0], walked: [0], backups: [0], migrated: [0], bad: [],
  showOn: false, frozen: true, swapping: false, held: false, watching: false, hbSeen: false, hbAge: 0,
  movedDuringShow: false, movedWhileFrozen: false, migratedWithoutBackup: false, refusedDuringSwap: false,
  target: { backend: target.backend, brand: target.brand }, killSwitch: KILL_OFF, forwardWhileKilled: false,
  planGen: 1, appliedGen: 0, drift: 0, flagDrift: false, staleSwap: false, driftSwap: false, paritySwap: false,
})

export type Effect =
  | { kind: 'take-backup'; sha: number }
  | { kind: 'run-migrations'; sha: number }
  | { kind: 'hold-calls' }
  | { kind: 'queue-call' }
  | { kind: 'refuse-call' }
  | { kind: 'swap'; from: number; to: number }
  | { kind: 'release-calls' }
  | { kind: 'abort-swap'; sha: number }
  | { kind: 'watch-heartbeat'; deadlineSec: number }
  | { kind: 'mark-last-good'; sha: number }
  | { kind: 'rollback'; from: number; to: number; reason: string }
  | { kind: 'kill-switch'; active: boolean; levels: string[] }
  | { kind: 'refused'; invariant: string; reason: string }
export interface Step { ok: boolean; state: State; effects: Effect[] }

// ---- the kill switch ---------------------------------------------------------------------------------------------
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
/** Sorted, de-duplicated copy: the one shape the state holds (the spec's sets decode to sorted arrays). */
export const normalizeKill = (k: KillSwitch): KillSwitch => ({ global: k.global, backends: [...new Set(k.backends)].toSorted(), brands: [...new Set(k.brands)].toSorted() })
/** The levels of `k` that are active for `t`: 'global', 'backend:<b>', 'brand:<r>'. Empty = the release may move. */
export function activeLevels(k: KillSwitch, t: Target): string[] {
  const out: string[] = []
  if (k.global) out.push('global')
  if (k.backends.includes(t.backend)) out.push(`backend:${t.backend}`)
  if (k.brands.includes(t.brand)) out.push(`brand:${t.brand}`)
  return out
}
export const killedFor = (k: KillSwitch, t: Target): boolean => activeLevels(k, t).length > 0

// ---- caps outside the model (identical to v1; on integration import them from ./release-gate.ts) ----------------
export interface DriftInput { unshippedCommits: number; unshippedMigrations: number }
export interface DriftCaps { maxCommits: number; maxMigrations: number }
export const DEFAULT_CAPS: DriftCaps = { maxCommits: 60, maxMigrations: 8 }
export function checkDrift(d: DriftInput, caps: DriftCaps = DEFAULT_CAPS): string[] {
  const out: string[] = []
  if (d.unshippedCommits > caps.maxCommits) out.push(`${d.unshippedCommits} unshipped commits exceed the cap of ${caps.maxCommits}: ship in smaller steps`)
  if (d.unshippedMigrations > caps.maxMigrations) out.push(`${d.unshippedMigrations} unshipped migrations exceed the cap of ${caps.maxMigrations}: ship in smaller steps`)
  return out
}
export interface FlagEntry { liveValue: string | null; waiver?: string }
export type FlagRegistry = Record<string, FlagEntry>
export interface FlagFinding { flag: string; severity: 'block' | 'warn'; message: string }
export function checkFlagParity(devEnv: Record<string, string | undefined>, registry: FlagRegistry): FlagFinding[] {
  const out: FlagFinding[] = []
  for (const [flag, v] of Object.entries(devEnv)) {
    if (v === undefined) continue
    const e = registry[flag]
    if (!e) { out.push({ flag, severity: 'block', message: `DEV sets ${flag}=${v} and the registry has never heard of it: add it with LIVE's value` }); continue }
    if (e.liveValue === v) continue
    const live = e.liveValue === null ? 'never sets it' : `runs ${flag}=${e.liveValue}`
    if (e.waiver && e.waiver.trim().length >= 12) out.push({ flag, severity: 'warn', message: `DEV runs ${flag}=${v} but LIVE ${live} (waived: ${e.waiver})` })
    else out.push({ flag, severity: 'block', message: `DEV runs ${flag}=${v} but LIVE ${live}: DEV's green does not test the path LIVE takes` })
  }
  return out
}
/** The generation fence is the contract's one rule (refuse plan <= applied); re-exported so the gate is one door. */
export { checkFence }

// ---- the release config v2: untrusted input, bounded, never throws ----------------------------------------------
export interface ReleaseConfig { killSwitch: KillSwitch; caps: DriftCaps; flags: FlagRegistry }
export const CONFIG_SCHEMA_V1 = 'siso.release-config/1'
export const CONFIG_SCHEMA_V2 = 'siso.release-config/2'
export const CONFIG_LIMITS = { maxBytes: 65_536, maxFlags: 200, maxKillEntries: 64 } as const
/** No config and no last-known-good: fail closed, every release is killed. */
export const SAFE_CONFIG: ReleaseConfig = { killSwitch: { global: true, backends: [], brands: [] }, caps: DEFAULT_CAPS, flags: {} }
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

function parseKillSwitch(raw: unknown, schema: string): Parsed<KillSwitch> {
  if (schema === CONFIG_SCHEMA_V1) return typeof raw === 'boolean' ? ok({ global: raw, backends: [], brands: [] }) : err('killSwitch must be true or false (schema /1)')
  if (!isRecord(raw)) return err('killSwitch must be { global, backends, brands } (schema /2)')
  const extra = unknownKeys(raw, ['global', 'backends', 'brands'])
  if (extra.length) return err(`killSwitch has unknown keys: ${extra.join(', ')}`)
  if (typeof raw['global'] !== 'boolean') return err('killSwitch.global must be true or false')
  const list = (name: 'backends' | 'brands'): Parsed<string[]> => {
    const v = raw[name]
    if (!Array.isArray(v)) return err(`killSwitch.${name} must be an array of slugs`)
    if (v.length > CONFIG_LIMITS.maxKillEntries) return err(`killSwitch.${name} has ${v.length} entries, over the cap of ${CONFIG_LIMITS.maxKillEntries}`)
    const seen = new Set<string>()
    for (const x of v) {
      if (typeof x !== 'string' || !SLUG.test(x)) return err(`killSwitch.${name}: ${JSON.stringify(x)} is not a lower-case slug`)
      if (seen.has(x)) return err(`killSwitch.${name}: ${x} is listed twice`)
      seen.add(x)
    }
    return ok([...seen])
  }
  const b = list('backends')
  if (!b.ok) return b
  const r = list('brands')
  if (!r.ok) return r
  return ok(normalizeKill({ global: raw['global'], backends: b.value, brands: r.value }))
}

/** Parses one release-config artifact (schema /1 boolean or /2 three-level); every problem is returned, nothing throws. */
export function parseReleaseConfig(text: string): Parsed<ReleaseConfig> {
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes === 0 || text.trim() === '') return err('release config is empty')
  if (bytes > CONFIG_LIMITS.maxBytes) return err(`release config is ${bytes} bytes, over the cap of ${CONFIG_LIMITS.maxBytes}`)
  const parsed = parseStrictJson(text)
  if (!parsed.ok) return err(`release config is not strict JSON: ${parsed.error}`)
  const raw = parsed.value
  if (!isRecord(raw)) return err('release config must be a JSON object')
  const extra = unknownKeys(raw, ['schema', 'killSwitch', 'caps', 'flags'])
  if (extra.length) return err(`release config has unknown keys: ${extra.join(', ')}`)
  const schema = raw['schema']
  if (schema !== CONFIG_SCHEMA_V1 && schema !== CONFIG_SCHEMA_V2) return err(`release config schema must be ${CONFIG_SCHEMA_V2} (or ${CONFIG_SCHEMA_V1})`)
  const ks = parseKillSwitch(raw['killSwitch'], schema)
  if (!ks.ok) return ks
  const caps = raw['caps']
  if (!isRecord(caps) || !isCount(caps['maxCommits']) || !isCount(caps['maxMigrations'])) return err('caps needs non-negative integer maxCommits and maxMigrations')
  const rows = raw['flags']
  if (!Array.isArray(rows)) return err('flags must be an array of { name, liveValue, waiver? }')
  if (rows.length > CONFIG_LIMITS.maxFlags) return err(`${rows.length} flags exceed the cap of ${CONFIG_LIMITS.maxFlags}`)
  const flags: FlagRegistry = {}
  for (const row of rows) {
    if (!isRecord(row) || typeof row['name'] !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(row['name'])) return err('each flag needs an UPPER_SNAKE name')
    const name = row['name']
    if (Object.hasOwn(flags, name)) return err(`flag ${name} is listed twice`)
    const live = row['liveValue']
    if (live !== null && typeof live !== 'string') return err(`flag ${name}: liveValue must be a string or null`)
    const waiver = row['waiver']
    if (waiver !== undefined && typeof waiver !== 'string') return err(`flag ${name}: waiver must be a string`)
    flags[name] = waiver === undefined ? { liveValue: live } : { liveValue: live, waiver }
  }
  return ok({ killSwitch: ks.value, caps: { maxCommits: caps['maxCommits'], maxMigrations: caps['maxMigrations'] }, flags })
}

export interface ConfigLoad { config: ReleaseConfig; source: 'fresh' | 'last-known-good'; problem: string | null }
/** A bad artifact (missing, empty, oversized, duplicate, malformed) keeps the last-known-good config serving. */
export function loadReleaseConfig(text: string | null, lastKnownGood: ReleaseConfig = SAFE_CONFIG): ConfigLoad {
  const parsed = text === null ? err('release config is missing') : parseReleaseConfig(text)
  return parsed.ok ? { config: parsed.value, source: 'fresh', problem: null } : { config: lastKnownGood, source: 'last-known-good', problem: parsed.error }
}

const sameKill = (a: KillSwitch, b: KillSwitch): boolean => {
  const x = normalizeKill(a), y = normalizeKill(b)
  return x.global === y.global && x.backends.join('\0') === y.backends.join('\0') && x.brands.join('\0') === y.brands.join('\0')
}
/** The setKillSwitch event that brings the state in line with a loaded config, or null when they already agree. */
export const syncKillSwitch = (s: State, config: ReleaseConfig): Event | null => (sameKill(s.killSwitch, config.killSwitch) ? null : { kind: 'setKillSwitch', killSwitch: normalizeKill(config.killSwitch) })

// ---- the machine -------------------------------------------------------------------------------------------------
export interface Fence { planGeneration: number; appliedGeneration: number }
export interface Context { drift?: DriftInput; caps?: DriftCaps; devFlags?: Record<string, string | undefined>; flags?: FlagRegistry; fence?: Fence; config?: ReleaseConfig }

/** Planted bugs (mutation tests): v1's eight plus the ways a three-level switch can be wired wrong. */
export type Fault =
  | 'allowDuringShow' | 'allowWhileFrozen' | 'promoteUnproven' | 'migrateWithoutBackup' | 'swapWithoutHold' | 'ignoreHeartbeatDeadline' | 'repromoteBad' | 'rollbackKeepsWatching'
  | 'killBlocksRollback' | 'killBlocksAbort' | 'ignoreGlobalLevel' | 'ignoreBackendLevel' | 'ignoreBrandLevel' | 'killAnyBackend'
  | 'killAllowsMigrate' | 'killAllowsCompleteSwap' | 'killAllowsConfirm' | 'ignoreFence' | 'ignoreDrift' | 'ignoreFlagParity'
export const FAULTS: readonly Fault[] = ['allowDuringShow', 'allowWhileFrozen', 'promoteUnproven', 'migrateWithoutBackup', 'swapWithoutHold', 'ignoreHeartbeatDeadline', 'repromoteBad', 'rollbackKeepsWatching', 'killBlocksRollback', 'killBlocksAbort', 'ignoreGlobalLevel', 'ignoreBackendLevel', 'ignoreBrandLevel', 'killAnyBackend', 'killAllowsMigrate', 'killAllowsCompleteSwap', 'killAllowsConfirm', 'ignoreFence', 'ignoreDrift', 'ignoreFlagParity']
export interface GateOptions { faults?: readonly Fault[] }
export type Gate = (s: State, e: Event, ctx?: Context) => Step

const has = (a: readonly number[], x: number): boolean => a.includes(x)
const add = (a: readonly number[], x: number): number[] => (has(a, x) ? [...a] : [...a, x].toSorted((p, q) => p - q))
interface Refusal { invariant: string; reason: string }
const refuse = (invariant: string, reason: string): Refusal => ({ invariant, reason })

export function createGate(opts: GateOptions = {}): Gate {
  const f = new Set(opts.faults ?? [])
  /** The active levels the gate SEES (a planted fault may blind it to one); the state's switch OR the ctx config's. */
  const seen = (s: State, ctx: Context): string[] => {
    const out = new Set<string>()
    for (const k of [s.killSwitch, ctx.config?.killSwitch]) {
      if (!k) continue
      if (k.global && !f.has('ignoreGlobalLevel')) out.add('global')
      const backendHit = f.has('killAnyBackend') ? k.backends.length > 0 : k.backends.includes(s.target.backend)
      if (backendHit && !f.has('ignoreBackendLevel')) out.add(`backend:${s.target.backend}`)
      if (k.brands.includes(s.target.brand) && !f.has('ignoreBrandLevel')) out.add(`brand:${s.target.brand}`)
    }
    return [...out]
  }
  const kill = (s: State, ctx: Context, exempt: Fault | null): Refusal | null => {
    if (exempt !== null && f.has(exempt)) return null
    const lv = seen(s, ctx)
    return lv.length ? refuse('killSwitch', `the kill switch is active for this release (${lv.join(', ')}): forward moves are refused, rollback stays open`) : null
  }
  /** First failing guard, or null when the event is enabled. Mirrors `guard` in live-promotion.qnt. */
  const guard = (s: State, e: Event, ctx: Context): Refusal | null => {
    const quiet = (): Refusal | null =>
      (!f.has('allowWhileFrozen') && s.frozen ? refuse('neverWhileFrozen', 'LIVE is frozen') : null) ?? (!f.has('allowDuringShow') && s.showOn ? refuse('neverDuringShow', 'a show is on') : null) ?? (s.swapping ? refuse('swapInProgress', 'a swap is in progress') : null)
    switch (e.kind) {
      case 'shipDev': return s.swapping ? refuse('swapInProgress', 'DEV cannot move mid-swap') : null
      case 'checksPass': case 'callArrives': case 'setKillSwitch': case 'replayPlan': return null
      case 'plan': return s.swapping ? refuse('swapInProgress', 'no new plan mid-swap') : null
      case 'commit': return s.drift <= DRIFT_CAP ? null : refuse('driftCap', 'drift is already over the cap')
      case 'flagDiverge': return s.flagDrift ? refuse('flagParity', 'a flag already diverges') : null
      case 'flagAlign': return s.flagDrift ? null : refuse('flagParity', 'no flag diverges')
      case 'staffWalk': return has(s.passed, s.dev) ? null : refuse('liveIsProven', 'the staff creator walks only a SHA whose checks passed')
      case 'startShow': return s.showOn ? refuse('showAlreadyOn', 'a show is already on') : s.swapping ? refuse('swapInProgress', 'no show starts mid-swap') : null
      case 'endShow': return s.showOn ? null : refuse('noShow', 'no show is on')
      case 'lift': return s.frozen ? null : refuse('notFrozen', 'LIVE is not frozen')
      case 'freeze': return s.frozen ? refuse('alreadyFrozen', 'LIVE is already frozen') : s.swapping ? refuse('swapInProgress', 'no freeze mid-swap') : null
      case 'backup':
        return quiet() ?? (s.dev === s.live ? refuse('nothingToShip', 'DEV is LIVE') : null) ?? (!f.has('promoteUnproven') && !(has(s.passed, s.dev) && has(s.walked, s.dev)) ? refuse('liveIsProven', `SHA ${s.dev} is not proven`) : null) ?? (has(s.backups, s.dev) ? refuse('backedUp', 'backup already taken') : null)
      case 'migrate':
        return kill(s, ctx, 'killAllowsMigrate') ?? quiet() ?? (s.dev === s.live ? refuse('nothingToShip', 'DEV is LIVE') : null) ?? (has(s.migrated, s.dev) ? refuse('migrated', 'already migrated') : null) ?? (!f.has('migrateWithoutBackup') && !has(s.backups, s.dev) ? refuse('backupBeforeMigrate', `no backup for SHA ${s.dev} yet`) : null)
      case 'beginSwap': {
        const k = kill(s, ctx, null); if (k) return k
        const q = quiet(); if (q) return q
        if (!f.has('ignoreFence') && s.planGen <= s.appliedGen) return refuse('generationFence', `the plan's generation ${s.planGen} is not ahead of the applied generation ${s.appliedGen} (stale, replayed or reordered plan)`)
        if (ctx.fence) { const g = checkFence(ctx.fence.planGeneration, ctx.fence.appliedGeneration); if (!g.ok) return refuse('generationFence', g.error) }
        if (s.watching) return refuse('watchInProgress', 'the previous swap is still being watched')
        if (s.dev === s.live) return refuse('nothingToShip', 'DEV is LIVE')
        if (!f.has('promoteUnproven') && !(has(s.passed, s.dev) && has(s.walked, s.dev))) return refuse('liveIsProven', `SHA ${s.dev} is not proven`)
        if (!f.has('repromoteBad') && has(s.bad, s.dev)) return refuse('rolledBack', `SHA ${s.dev} already rolled back`)
        if (!has(s.migrated, s.dev)) return refuse('backupBeforeMigrate', `SHA ${s.dev} is not migrated (backup, then migrate, then swap)`)
        if (!f.has('ignoreDrift') && s.drift > DRIFT_CAP) return refuse('driftCap', `${s.drift} unshipped commits exceed the cap of ${DRIFT_CAP}: ship in smaller steps`)
        if (!f.has('ignoreFlagParity') && s.flagDrift) return refuse('flagParity', 'DEV runs a flag LIVE never sets: DEV\'s green does not test the path LIVE takes')
        const drift = ctx.drift ? checkDrift(ctx.drift, ctx.caps ?? ctx.config?.caps) : []
        if (drift.length) return refuse('driftCap', drift.join('; '))
        const registry = ctx.flags ?? ctx.config?.flags
        const flags = ctx.devFlags && registry ? checkFlagParity(ctx.devFlags, registry).filter((x) => x.severity === 'block') : []
        if (flags.length) return refuse('flagParity', flags.map((x) => x.message).join('; '))
        return null
      }
      case 'completeSwap': return kill(s, ctx, 'killAllowsCompleteSwap') ?? (s.swapping ? null : refuse('noSwap', 'no swap in progress'))
      case 'abortSwap':
        if (f.has('killBlocksAbort')) { const k = kill(s, ctx, null); if (k) return k }
        return s.swapping ? null : refuse('noSwap', 'no swap in progress')
      case 'heartbeat': return s.watching ? null : refuse('notWatching', 'no swap is being watched')
      case 'tick': return s.watching && (f.has('ignoreHeartbeatDeadline') || s.hbAge < HB_LIMIT) ? null : refuse('creatorHeartbeat60sOrRollback', 'time cannot pass: roll back or hear the creator')
      case 'confirm': return kill(s, ctx, 'killAllowsConfirm') ?? (s.watching && s.hbSeen && !s.swapping ? null : refuse('creatorHeartbeat60sOrRollback', 'LIVE is confirmed only after a creator heartbeat'))
      case 'rollback':
        if (f.has('killBlocksRollback')) { const k = kill(s, ctx, null); if (k) return k }
        if (s.swapping) return refuse('swapInProgress', 'a swap in progress completes or aborts first')
        if (s.live === s.lastGood) return refuse('nothingToRollBack', 'LIVE is already last good')
        return !s.showOn || (s.watching && s.hbAge >= HB_LIMIT) ? null : refuse('neverDuringShow', 'no rollback mid-show unless the creator went silent')
      default: return unreachable(e.kind, 'release-gate guard: an event kind with no guard')
    }
  }
  return (s, e, ctx = {}) => {
    const why = guard(s, e, ctx)
    if (why) return { ok: false, state: s, effects: [{ kind: 'refused', ...why }] }
    const n: State = { ...s, passed: [...s.passed], walked: [...s.walked], backups: [...s.backups], migrated: [...s.migrated], bad: [...s.bad] }
    const fx: Effect[] = []
    // The history flag is ground truth (the state's own switch, true matching), whatever the guard was blinded to.
    const forward = (): boolean => s.forwardWhileKilled || killedFor(s.killSwitch, s.target)
    switch (e.kind) {
      case 'shipDev': n.dev = e.sha ?? s.dev; n.drift = 0; break
      case 'checksPass': n.passed = add(s.passed, s.dev); break
      case 'staffWalk': n.walked = add(s.walked, s.dev); break
      case 'startShow': n.showOn = true; break
      case 'endShow': n.showOn = false; break
      case 'lift': n.frozen = false; break
      case 'freeze': n.frozen = true; break
      case 'backup': n.backups = add(s.backups, s.dev); fx.push({ kind: 'take-backup', sha: s.dev }); break
      case 'migrate':
        n.migrated = add(s.migrated, s.dev); n.migratedWithoutBackup = s.migratedWithoutBackup || !has(s.backups, s.dev); n.forwardWhileKilled = forward()
        fx.push({ kind: 'run-migrations', sha: s.dev }); break
      case 'beginSwap':
        n.swapping = true; n.held = !f.has('swapWithoutHold'); n.forwardWhileKilled = forward()
        n.staleSwap = s.staleSwap || s.planGen <= s.appliedGen; n.driftSwap = s.driftSwap || s.drift > DRIFT_CAP; n.paritySwap = s.paritySwap || s.flagDrift
        if (n.held) fx.push({ kind: 'hold-calls' })
        break
      case 'callArrives':
        n.refusedDuringSwap = s.refusedDuringSwap || (s.swapping && !s.held)
        if (s.swapping) fx.push({ kind: s.held ? 'queue-call' : 'refuse-call' })
        break
      case 'completeSwap':
        n.live = s.dev; n.lastGood = s.live; n.swapping = false; n.held = false; n.watching = true; n.hbSeen = false; n.hbAge = 0
        n.movedDuringShow = s.movedDuringShow || s.showOn; n.movedWhileFrozen = s.movedWhileFrozen || s.frozen; n.forwardWhileKilled = forward()
        n.appliedGen = s.planGen; n.planGen = s.planGen + 1; n.drift = 0
        fx.push({ kind: 'swap', from: s.live, to: s.dev }, { kind: 'release-calls' }, { kind: 'watch-heartbeat', deadlineSec: HEARTBEAT_WINDOW_SEC }); break
      case 'abortSwap': n.swapping = false; n.held = false; fx.push({ kind: 'release-calls' }, { kind: 'abort-swap', sha: s.dev }); break
      case 'heartbeat': n.hbSeen = true; n.hbAge = 0; break
      case 'tick': n.hbAge = s.hbAge + 1; break
      case 'confirm': n.lastGood = s.live; n.watching = false; n.hbSeen = false; n.hbAge = 0; n.forwardWhileKilled = forward(); fx.push({ kind: 'mark-last-good', sha: s.live }); break
      case 'rollback':
        n.live = s.lastGood; n.bad = add(s.bad, s.live)
        if (!f.has('rollbackKeepsWatching')) { n.watching = false; n.hbSeen = false; n.hbAge = 0 }
        fx.push({ kind: 'rollback', from: s.live, to: s.lastGood, reason: s.watching && s.hbAge >= HB_LIMIT ? 'creator heartbeat silent for 60 s' : 'rolled back' }); break
      case 'setKillSwitch': {
        n.killSwitch = normalizeKill(e.killSwitch ?? KILL_OFF)
        const levels = activeLevels(n.killSwitch, s.target)
        fx.push({ kind: 'kill-switch', active: levels.length > 0, levels }); break
      }
      case 'plan': n.planGen = s.appliedGen + 1; break
      case 'replayPlan': n.planGen = s.appliedGen; break
      case 'commit': n.drift = s.drift + 1; break
      case 'flagDiverge': n.flagDrift = true; break
      case 'flagAlign': n.flagDrift = false; break
      default: return unreachable(e.kind, 'release-gate step: an event kind with no effect')
    }
    return { ok: true, state: n, effects: fx }
  }
}
export const step: Gate = createGate()

export const INVARIANTS = ['liveIsProven', 'lastGoodIsProven', 'neverDuringShow', 'neverWhileFrozen', 'backupBeforeMigrate', 'noRefusedCallDuringSwap', 'creatorHeartbeat60sOrRollback', 'inv_killswitch_3level_never_blocks_rollback', 'inv_killswitch_3level_blocks_forward', 'generationFence', 'driftCap', 'flagParity', 'releaseCanEnd'] as const
export type InvariantName = (typeof INVARIANTS)[number]

/** The thirteen invariants on a state (same definitions as the vals in the .qnt); the kill-switch two and releaseCanEnd ask `gate` itself. */
export function invariants(s: State, gate: Gate = step): Record<InvariantName, boolean> {
  const clear: State = { ...s, killSwitch: KILL_OFF }
  const killed = killedFor(s.killSwitch, s.target)
  return {
    liveIsProven: has(s.passed, s.live) && has(s.walked, s.live),
    lastGoodIsProven: has(s.passed, s.lastGood) && has(s.walked, s.lastGood),
    neverDuringShow: !s.movedDuringShow,
    neverWhileFrozen: !s.movedWhileFrozen,
    backupBeforeMigrate: !s.migratedWithoutBackup,
    noRefusedCallDuringSwap: !s.refusedDuringSwap,
    creatorHeartbeat60sOrRollback: !s.watching || s.hbAge <= HB_LIMIT,
    inv_killswitch_3level_never_blocks_rollback: WAYS_BACK.every((k) => gate(s, { kind: k }).ok === gate(clear, { kind: k }).ok),
    inv_killswitch_3level_blocks_forward: !s.forwardWhileKilled && (!killed || FORWARD.every((k) => !gate(s, { kind: k }).ok)),
    generationFence: !s.staleSwap,
    driftCap: !s.driftSwap,
    flagParity: !s.paritySwap,
    releaseCanEnd: (!s.swapping || gate(s, { kind: 'abortSwap' }).ok) && (!s.watching || (s.showOn && s.hbAge < HB_LIMIT) || gate(s, { kind: 'rollback' }).ok),
  }
}
export const broken = (s: State, gate: Gate = step): InvariantName[] => (Object.entries(invariants(s, gate)) as [InvariantName, boolean][]).filter(([, holds]) => !holds).map(([k]) => k)

/** The events the gate enables in a state: what the replay compares with the spec's `en`. */
export const enabled = (s: State, gate: Gate = step): Kind[] => KINDS.filter((k) => gate(s, k === 'setKillSwitch' ? { kind: k, killSwitch: KILL_OFF } : { kind: k, sha: 1 }).ok)

// ---- CLI ---------------------------------------------------------------------------------------------------------
export interface Io { out: (s: string) => void; err: (s: string) => void; read: (p: string) => string | null }
const realIo: Io = {
  out: (s) => void process.stdout.write(s), err: (s) => void process.stderr.write(s),
  read: (p) => { try { return readFileSync(p, 'utf8') } catch { return null } },
}
export const EXIT = { clear: 0, problem: 1, usage: 2, killed: 3 } as const

export function main(argv: readonly string[], io: Io = realIo): number {
  let a: { values: Record<string, string | boolean | undefined>; positionals: string[] }
  try {
    a = parseArgs({ args: [...argv], allowPositionals: true, options: { config: { type: 'string' }, backend: { type: 'string' }, brand: { type: 'string' }, json: { type: 'boolean' } } })
  } catch (e) { io.err(`release-gate: ${(e as Error).message}\n`); return EXIT.usage }
  const [cmd, ev] = a.positionals
  const backend = a.values['backend'], brand = a.values['brand'], file = a.values['config']
  if ((cmd !== 'check' && cmd !== 'can') || typeof backend !== 'string' || typeof brand !== 'string' || typeof file !== 'string' || !SLUG.test(backend) || !SLUG.test(brand)) {
    io.err('usage: release-gate.ts check|can <event> --config FILE --backend SLUG --brand SLUG [--json]\n'); return EXIT.usage
  }
  if (cmd === 'can' && !(KINDS as readonly string[]).includes(ev ?? '')) { io.err(`release-gate: unknown event ${ev ?? '(none)'}; one of ${KINDS.join(', ')}\n`); return EXIT.usage }
  const load = loadReleaseConfig(io.read(file))
  const target: Target = { backend, brand }
  const levels = activeLevels(load.config.killSwitch, target)
  if (load.problem) io.err(`release-gate: ${load.problem}; serving ${load.source} (fail closed: no last-known-good means global kill)\n`)
  if (cmd === 'can') {
    const kind = ev as Kind
    const allowed = WAYS_BACK.includes(kind) || !FORWARD.includes(kind) || levels.length === 0
    io.out(`${kind}: ${allowed ? 'ALLOWED by the kill switch' : `REFUSED by the kill switch (${levels.join(', ')})`}${WAYS_BACK.includes(kind) ? ' (a way back is never blocked)' : ''}\n`)
    return allowed ? EXIT.clear : EXIT.killed
  }
  const rows = KINDS.filter((k) => FORWARD.includes(k) || WAYS_BACK.includes(k)).map((k) => ({ event: k, verdict: WAYS_BACK.includes(k) ? 'OPEN' : levels.length ? 'REFUSED' : 'ALLOWED' }))
  if (a.values['json'] === true) io.out(`${JSON.stringify({ target, source: load.source, problem: load.problem, active: levels.length > 0, levels, events: rows })}\n`)
  else {
    io.out(`kill switch for backend=${backend} brand=${brand}: ${levels.length ? `ACTIVE (${levels.join(', ')})` : 'clear'} [config ${load.source}]\n`)
    for (const r of rows) io.out(`  ${r.event.padEnd(13)} ${r.verdict}\n`)
  }
  return levels.length ? EXIT.killed : EXIT.clear
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exit(main(process.argv.slice(2)))
