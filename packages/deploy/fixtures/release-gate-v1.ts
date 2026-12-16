// release-gate: Acme's release state machine as one pure function, step(state, event) -> { ok, state, effects }.
// It enforces the seven LIVE-safety invariants, plus two preflight caps that live outside the Quint model:
//   liveIsProven, lastGoodIsProven        LIVE and last-good are SHAs whose checks passed and whose staff creator walked them
//   neverDuringShow, neverWhileFrozen     LIVE moves only between shows and never while the freeze is on
//   backupBeforeMigrate                   no migration runs on a SHA until its pre-migrate backup exists
//   noRefusedCallDuringSwap               the swap holds incoming calls (queues them); none is ever refused
//   creatorHeartbeat60sOrRollback         after a swap the creator's heartbeat is watched; 60 s of silence forces rollback
//   driftCap                              trunk-ahead-of-LIVE: too many unshipped commits or migrations hard-fails the swap
//   flagParity                            DEV must not run a flag LIVE never sets (the thaw-day avalanche, Blind Spot #7)
//   generationFence                       a swap plan computed for generation g is refused once g <= the applied generation
//   killSwitch                            the release config's kill switch refuses migrate and beginSwap; rollback stays open
// The release config is untrusted input (Cloudflare, 18 Nov and 5 Dec 2025): loadReleaseConfig caps its size and flag
// count, checks its schema, refuses duplicates and empties, and keeps the last-known-good config instead of throwing.
// The spec is packages/formal-upgrade/live-promotion.qnt; release-trace-replay.ts replays its traces against THIS file.
// Effects are data, never I/O: the shell that runs them (box/release.sh) stays dumb.
import { err, ok, type Parsed } from '../../contract/index.ts'
import { parseJson } from '../../contract/contract.api.ts'
import { checkFence } from '../../contract/reliability.api.ts'

export const HEARTBEAT_WINDOW_SEC = 60
export const TICK_SEC = 20
export const HB_LIMIT = HEARTBEAT_WINDOW_SEC / TICK_SEC // 3 ticks; must equal HB_LIMIT in live-promotion.qnt

export const KINDS = ['shipDev', 'checksPass', 'staffWalk', 'startShow', 'endShow', 'lift', 'freeze', 'backup', 'migrate', 'beginSwap', 'callArrives', 'completeSwap', 'heartbeat', 'tick', 'confirm', 'rollback'] as const
export type Kind = (typeof KINDS)[number]
export interface Event { kind: Kind; sha?: number }

export interface State {
  dev: number; live: number; lastGood: number
  passed: number[]; walked: number[]; backups: number[]; migrated: number[]; bad: number[]
  showOn: boolean; frozen: boolean; swapping: boolean; held: boolean; watching: boolean; hbSeen: boolean; hbAge: number
  movedDuringShow: boolean; movedWhileFrozen: boolean; migratedWithoutBackup: boolean; refusedDuringSwap: boolean
}
export const initial = (): State => ({
  dev: 0, live: 0, lastGood: 0, passed: [0], walked: [0], backups: [0], migrated: [0], bad: [],
  showOn: false, frozen: true, swapping: false, held: false, watching: false, hbSeen: false, hbAge: 0,
  movedDuringShow: false, movedWhileFrozen: false, migratedWithoutBackup: false, refusedDuringSwap: false,
})

export type Effect =
  | { kind: 'take-backup'; sha: number }
  | { kind: 'run-migrations'; sha: number }
  | { kind: 'hold-calls' }
  | { kind: 'queue-call' }
  | { kind: 'refuse-call' }
  | { kind: 'swap'; from: number; to: number }
  | { kind: 'release-calls' }
  | { kind: 'watch-heartbeat'; deadlineSec: number }
  | { kind: 'mark-last-good'; sha: number }
  | { kind: 'rollback'; from: number; to: number; reason: string }
  | { kind: 'refused'; invariant: string; reason: string }
export interface Step { ok: boolean; state: State; effects: Effect[] }

// ---- caps outside the model ------------------------------------------------------------------------------------------
export interface DriftInput { unshippedCommits: number; unshippedMigrations: number }
export interface DriftCaps { maxCommits: number; maxMigrations: number }
export const DEFAULT_CAPS: DriftCaps = { maxCommits: 60, maxMigrations: 8 }
export function checkDrift(d: DriftInput, caps: DriftCaps = DEFAULT_CAPS): string[] {
  const out: string[] = []
  if (d.unshippedCommits > caps.maxCommits) out.push(`${d.unshippedCommits} unshipped commits exceed the cap of ${caps.maxCommits}: ship in smaller steps`)
  if (d.unshippedMigrations > caps.maxMigrations) out.push(`${d.unshippedMigrations} unshipped migrations exceed the cap of ${caps.maxMigrations}: ship in smaller steps`)
  return out
}

/** liveValue null = LIVE never sets it. A waiver turns a block into a warning and needs a reason. */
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

export interface Fence { planGeneration: number; appliedGeneration: number }
/** Everything outside the model the guards read. `caps` and `flags` fall back to the release config's. */
export interface Context { drift?: DriftInput; caps?: DriftCaps; devFlags?: Record<string, string | undefined>; flags?: FlagRegistry; fence?: Fence; config?: ReleaseConfig }

// ---- the release config: untrusted input, bounded, never throws --------------------------------------------------------
export interface ReleaseConfig { killSwitch: boolean; caps: DriftCaps; flags: FlagRegistry }
/** 200 flags against Cloudflare's ~60 in use when its feature file doubled; 64 KiB is far above any real config. */
export const CONFIG_LIMITS = { maxBytes: 65_536, maxFlags: 200 } as const
export const CONFIG_SCHEMA = 'siso.release-config/1'
export const SAFE_CONFIG: ReleaseConfig = { killSwitch: true, caps: DEFAULT_CAPS, flags: {} }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

/** Parses one release-config artifact; every problem is returned, nothing throws. */
export function parseReleaseConfig(text: string): Parsed<ReleaseConfig> {
  const bytes = new TextEncoder().encode(text).length
  if (bytes === 0 || text.trim() === '') return err('release config is empty')
  if (bytes > CONFIG_LIMITS.maxBytes) return err(`release config is ${bytes} bytes, over the cap of ${CONFIG_LIMITS.maxBytes}`)
  let raw: unknown
  try { raw = parseJson(text) } catch (e) { return err(`release config is not JSON: ${e instanceof Error ? e.message : String(e)}`) }
  if (!isRecord(raw)) return err('release config must be a JSON object')
  const unknownKeys = Object.keys(raw).filter((k) => !['schema', 'killSwitch', 'caps', 'flags'].includes(k))
  if (unknownKeys.length) return err(`release config has unknown keys: ${unknownKeys.join(', ')}`)
  if (raw['schema'] !== CONFIG_SCHEMA) return err(`release config schema must be ${CONFIG_SCHEMA}`)
  if (typeof raw['killSwitch'] !== 'boolean') return err('killSwitch must be true or false')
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
  return ok({ killSwitch: raw['killSwitch'], caps: { maxCommits: caps['maxCommits'], maxMigrations: caps['maxMigrations'] }, flags })
}

export interface ConfigLoad { config: ReleaseConfig; source: 'fresh' | 'last-known-good'; problem: string | null }
/** The loader: a bad artifact (missing, empty, oversized, duplicate, malformed) keeps the last-known-good config serving. */
export function loadReleaseConfig(text: string | null, lastKnownGood: ReleaseConfig = SAFE_CONFIG): ConfigLoad {
  const parsed = text === null ? err('release config is missing') : parseReleaseConfig(text)
  return parsed.ok ? { config: parsed.value, source: 'fresh', problem: null } : { config: lastKnownGood, source: 'last-known-good', problem: parsed.error }
}

// ---- the machine -----------------------------------------------------------------------------------------------------
export type Fault = 'allowDuringShow' | 'allowWhileFrozen' | 'promoteUnproven' | 'migrateWithoutBackup' | 'swapWithoutHold' | 'ignoreHeartbeatDeadline' | 'repromoteBad' | 'rollbackKeepsWatching'
export interface GateOptions { faults?: readonly Fault[] }

const has = (a: readonly number[], x: number): boolean => a.includes(x)
const add = (a: readonly number[], x: number): number[] => (has(a, x) ? [...a] : [...a, x].toSorted((p, q) => p - q))
const refuse = (invariant: string, reason: string) => ({ invariant, reason })

export function createGate(opts: GateOptions = {}): (s: State, e: Event, ctx?: Context) => Step {
  const f = new Set(opts.faults ?? [])
  /** First failing guard as { invariant, reason }, or null when the event is enabled. Mirrors `guard` in the .qnt. */
  const guard = (s: State, e: Event, ctx: Context): { invariant: string; reason: string } | null => {
    const quiet = (): { invariant: string; reason: string } | null =>
      (!f.has('allowWhileFrozen') && s.frozen ? refuse('neverWhileFrozen', 'LIVE is frozen') : null) ?? (!f.has('allowDuringShow') && s.showOn ? refuse('neverDuringShow', 'a show is on') : null) ?? (s.swapping ? refuse('swapInProgress', 'a swap is in progress') : null)
    switch (e.kind) {
      case 'shipDev': return s.swapping ? refuse('swapInProgress', 'DEV cannot move mid-swap') : null
      case 'checksPass': case 'callArrives': return null
      case 'staffWalk': return has(s.passed, s.dev) ? null : refuse('liveIsProven', 'the staff creator walks only a SHA whose checks passed')
      case 'startShow': return s.showOn ? refuse('showAlreadyOn', 'a show is already on') : s.swapping ? refuse('swapInProgress', 'no show starts mid-swap') : null
      case 'endShow': return s.showOn ? null : refuse('noShow', 'no show is on')
      case 'lift': return s.frozen ? null : refuse('notFrozen', 'LIVE is not frozen')
      case 'freeze': return s.frozen ? refuse('alreadyFrozen', 'LIVE is already frozen') : s.swapping ? refuse('swapInProgress', 'no freeze mid-swap') : null
      case 'backup':
        return quiet() ?? (s.dev === s.live ? refuse('nothingToShip', 'DEV is LIVE') : null) ?? (!f.has('promoteUnproven') && !(has(s.passed, s.dev) && has(s.walked, s.dev)) ? refuse('liveIsProven', `SHA ${s.dev} is not proven`) : null) ?? (has(s.backups, s.dev) ? refuse('backedUp', 'backup already taken') : null)
      case 'migrate':
        return quiet() ?? (ctx.config?.killSwitch ? refuse('killSwitch', 'the release kill switch is on') : null) ?? (s.dev === s.live ? refuse('nothingToShip', 'DEV is LIVE') : null) ?? (has(s.migrated, s.dev) ? refuse('migrated', 'already migrated') : null) ?? (!f.has('migrateWithoutBackup') && !has(s.backups, s.dev) ? refuse('backupBeforeMigrate', `no backup for SHA ${s.dev} yet`) : null)
      case 'beginSwap': {
        const q = quiet(); if (q) return q
        if (ctx.config?.killSwitch) return refuse('killSwitch', 'the release kill switch is on')
        if (ctx.fence) { const g = checkFence(ctx.fence.planGeneration, ctx.fence.appliedGeneration); if (!g.ok) return refuse('generationFence', g.error) }
        if (s.watching) return refuse('watchInProgress', 'the previous swap is still being watched')
        if (s.dev === s.live) return refuse('nothingToShip', 'DEV is LIVE')
        if (!f.has('promoteUnproven') && !(has(s.passed, s.dev) && has(s.walked, s.dev))) return refuse('liveIsProven', `SHA ${s.dev} is not proven`)
        if (!f.has('repromoteBad') && has(s.bad, s.dev)) return refuse('rolledBack', `SHA ${s.dev} already rolled back`)
        if (!has(s.migrated, s.dev)) return refuse('backupBeforeMigrate', `SHA ${s.dev} is not migrated (backup, then migrate, then swap)`)
        const drift = ctx.drift ? checkDrift(ctx.drift, ctx.caps ?? ctx.config?.caps) : []
        if (drift.length) return refuse('driftCap', drift.join('; '))
        const registry = ctx.flags ?? ctx.config?.flags
        const flags = ctx.devFlags && registry ? checkFlagParity(ctx.devFlags, registry).filter((x) => x.severity === 'block') : []
        if (flags.length) return refuse('flagParity', flags.map((x) => x.message).join('; '))
        return null
      }
      case 'completeSwap': return s.swapping ? null : refuse('noSwap', 'no swap in progress')
      case 'heartbeat': return s.watching ? null : refuse('notWatching', 'no swap is being watched')
      case 'tick': return s.watching && (f.has('ignoreHeartbeatDeadline') || s.hbAge < HB_LIMIT) ? null : refuse('creatorHeartbeat60sOrRollback', 'time cannot pass: roll back or hear the creator')
      case 'confirm': return s.watching && s.hbSeen && !s.swapping ? null : refuse('creatorHeartbeat60sOrRollback', 'LIVE is confirmed only after a creator heartbeat')
      case 'rollback':
        if (s.swapping) return refuse('swapInProgress', 'a swap in progress completes first')
        if (s.live === s.lastGood) return refuse('nothingToRollBack', 'LIVE is already last good')
        return !s.showOn || (s.watching && s.hbAge >= HB_LIMIT) ? null : refuse('neverDuringShow', 'no rollback mid-show unless the creator went silent')
    }
  }
  return (s, e, ctx = {}) => {
    const why = guard(s, e, ctx)
    if (why) return { ok: false, state: s, effects: [{ kind: 'refused', ...why }] }
    const n: State = { ...s, passed: [...s.passed], walked: [...s.walked], backups: [...s.backups], migrated: [...s.migrated], bad: [...s.bad] }
    const fx: Effect[] = []
    switch (e.kind) {
      case 'shipDev': n.dev = e.sha ?? s.dev; break
      case 'checksPass': n.passed = add(s.passed, s.dev); break
      case 'staffWalk': n.walked = add(s.walked, s.dev); break
      case 'startShow': n.showOn = true; break
      case 'endShow': n.showOn = false; break
      case 'lift': n.frozen = false; break
      case 'freeze': n.frozen = true; break
      case 'backup': n.backups = add(s.backups, s.dev); fx.push({ kind: 'take-backup', sha: s.dev }); break
      case 'migrate':
        n.migrated = add(s.migrated, s.dev); n.migratedWithoutBackup = s.migratedWithoutBackup || !has(s.backups, s.dev)
        fx.push({ kind: 'run-migrations', sha: s.dev }); break
      case 'beginSwap':
        n.swapping = true; n.held = !f.has('swapWithoutHold')
        if (n.held) fx.push({ kind: 'hold-calls' })
        break
      case 'callArrives':
        n.refusedDuringSwap = s.refusedDuringSwap || (s.swapping && !s.held)
        if (s.swapping) fx.push({ kind: s.held ? 'queue-call' : 'refuse-call' })
        break
      case 'completeSwap':
        n.live = s.dev; n.lastGood = s.live; n.swapping = false; n.held = false; n.watching = true; n.hbSeen = false; n.hbAge = 0
        n.movedDuringShow = s.movedDuringShow || s.showOn; n.movedWhileFrozen = s.movedWhileFrozen || s.frozen
        fx.push({ kind: 'swap', from: s.live, to: s.dev }, { kind: 'release-calls' }, { kind: 'watch-heartbeat', deadlineSec: HEARTBEAT_WINDOW_SEC }); break
      case 'heartbeat': n.hbSeen = true; n.hbAge = 0; break
      case 'tick': n.hbAge = s.hbAge + 1; break
      case 'confirm': n.lastGood = s.live; n.watching = false; n.hbSeen = false; n.hbAge = 0; fx.push({ kind: 'mark-last-good', sha: s.live }); break
      case 'rollback':
        n.live = s.lastGood; n.bad = add(s.bad, s.live)
        if (!f.has('rollbackKeepsWatching')) { n.watching = false; n.hbSeen = false; n.hbAge = 0 }
        fx.push({ kind: 'rollback', from: s.live, to: s.lastGood, reason: s.watching && s.hbAge >= HB_LIMIT ? 'creator heartbeat silent for 60 s' : 'rolled back' }); break
    }
    return { ok: true, state: n, effects: fx }
  }
}
export const step = createGate()

/** The seven invariants, evaluated on a state (same definitions as `val inv` in the .qnt). */
export function invariants(s: State): Record<string, boolean> {
  return {
    liveIsProven: has(s.passed, s.live) && has(s.walked, s.live),
    lastGoodIsProven: has(s.passed, s.lastGood) && has(s.walked, s.lastGood),
    neverDuringShow: !s.movedDuringShow,
    neverWhileFrozen: !s.movedWhileFrozen,
    backupBeforeMigrate: !s.migratedWithoutBackup,
    noRefusedCallDuringSwap: !s.refusedDuringSwap,
    creatorHeartbeat60sOrRollback: !s.watching || s.hbAge <= HB_LIMIT,
  }
}
export const broken = (s: State): string[] => Object.entries(invariants(s)).filter(([, holds]) => !holds).map(([k]) => k)

/** Which events the gate enables in a state: what the replay compares with the spec's `en`. */
export const enabled = (s: State, gate: (s: State, e: Event, ctx?: Context) => Step = step): Kind[] => KINDS.filter((k) => gate(s, { kind: k, sha: 1 }).ok)
