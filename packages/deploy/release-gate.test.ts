import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { ROOT, makeTmp, must, put, runTs } from '../../test-support/harness.ts'
import {
  activeLevels, CONFIG_LIMITS, CONFIG_SCHEMA_V1, CONFIG_SCHEMA_V2, createGate, DEFAULT_CAPS, enabled, FORWARD, HB_LIMIT, initial, invariants,
  INVARIANTS, KILL_OFF, KINDS, killedFor, loadReleaseConfig, main, parseReleaseConfig, SAFE_CONFIG, SPEC_TARGET, step, syncKillSwitch, WAYS_BACK,
  type Context, type Event, type Fault, type Io, type KillSwitch, type Kind, type ReleaseConfig, type State,
} from './release-gate.ts'

// ---- helpers -------------------------------------------------------------------------------------------------------
const run = (s: State, ...evs: (Kind | Event)[]): State => evs.reduce((st, x) => {
  const e: Event = typeof x === 'string' ? { kind: x } : x
  const r = step(st, e)
  assert.ok(r.ok, `${e.kind} refused: ${JSON.stringify(r.effects)}`)
  return r.state
}, s)
const refusal = (s: State, e: Event, ctx?: Context): string => { const r = step(s, e, ctx); assert.equal(r.ok, false, `${e.kind} should be refused`); const x = r.effects[0]; return x?.kind === 'refused' ? x.invariant : 'none' }
const kill = (k: Partial<KillSwitch>): Event => ({ kind: 'setKillSwitch', killSwitch: { ...KILL_OFF, ...k } })
/** Unfrozen, quiet, SHA 1 shipped, proven, backed up and migrated: the next forward move is beginSwap. */
const ready = (): State => run(initial(), 'lift', { kind: 'shipDev', sha: 1 }, 'checksPass', 'staffWalk', 'backup', 'migrate')
/** SHA 1 swapped in and being watched (rollback possible), SHA 2 not yet shipped. */
const watching = (): State => run(ready(), 'beginSwap', 'completeSwap')

const LEVELS: Array<[string, Partial<KillSwitch>, boolean]> = [
  ['global', { global: true }, true],
  ['backend api (the target)', { backends: ['api'] }, true],
  ['brand acme (the target)', { brands: ['acme'] }, true],
  ['backend worker (another backend)', { backends: ['worker'] }, false],
  ['brand globex (another brand)', { brands: ['globex'] }, false],
  ['all three at once', { global: true, backends: ['api', 'worker'], brands: ['acme', 'globex'] }, true],
]

// ---- semantics (pure) ----------------------------------------------------------------------------------------------
test('the clean ship with every level off: backup, migrate, hold, swap, watch, heartbeat, confirm (v1 effects, unchanged)', () => {
  const log: string[] = []
  let s = run(initial(), 'lift', { kind: 'shipDev', sha: 1 }, 'checksPass', 'staffWalk')
  for (const k of ['backup', 'migrate', 'beginSwap', 'callArrives', 'completeSwap', 'heartbeat', 'confirm'] as Kind[]) { const r = step(s, { kind: k }); assert.ok(r.ok, k); s = r.state; log.push(...r.effects.map((e) => e.kind)) }
  assert.deepEqual(log, ['take-backup', 'run-migrations', 'hold-calls', 'queue-call', 'swap', 'release-calls', 'watch-heartbeat', 'mark-last-good'])
  assert.equal(s.live, 1); assert.equal(s.lastGood, 1); assert.deepEqual(Object.values(invariants(s)).filter((x) => !x), [])
  assert.equal(INVARIANTS.length, 13)
})

test('each level ALONE refuses migrate, beginSwap, completeSwap and confirm for its target; a level naming another backend or brand does not bite', () => {
  for (const [name, k, bites] of LEVELS) {
    assert.equal(killedFor({ ...KILL_OFF, ...k }, SPEC_TARGET), bites, name)
    // migrate: proven + backed up, not yet migrated
    const m = run(initial(), 'lift', { kind: 'shipDev', sha: 1 }, 'checksPass', 'staffWalk', 'backup', kill(k))
    // beginSwap: ready; completeSwap: swapping (switch thrown mid-swap); confirm: watching with a heartbeat
    const b = run(ready(), kill(k))
    const c = run(ready(), 'beginSwap', kill(k))
    const d = run(watching(), 'heartbeat', kill(k))
    const cases: Array<[State, Kind]> = [[m, 'migrate'], [b, 'beginSwap'], [c, 'completeSwap'], [d, 'confirm']]
    for (const [s, kind] of cases) {
      if (bites) assert.equal(refusal(s, { kind }), 'killSwitch', `${name}: ${kind} must be refused`)
      else assert.ok(step(s, { kind }).ok, `${name}: ${kind} must NOT be refused by a level naming another target`)
    }
    // The ways back are never refused: rollback from a watched swap, abortSwap from a held one.
    assert.ok(step(run(watching(), kill(k)), { kind: 'rollback' }).ok, `${name}: rollback stays open`)
    assert.ok(step(c, { kind: 'abortSwap' }).ok, `${name}: abortSwap stays open`)
  }
})

test('a kill switch thrown mid-swap: completeSwap refused, abortSwap releases the held calls, LIVE never moved', () => {
  const s = run(ready(), 'beginSwap', 'callArrives', kill({ brands: ['acme'] }))
  assert.equal(s.held, true)
  assert.equal(refusal(s, { kind: 'completeSwap' }), 'killSwitch')
  assert.equal(refusal(s, { kind: 'rollback' }), 'swapInProgress', 'rollback waits for the swap to finish or abort, kill switch or not')
  const r = step(s, { kind: 'abortSwap' })
  assert.ok(r.ok)
  assert.deepEqual(r.effects, [{ kind: 'release-calls' }, { kind: 'abort-swap', sha: 1 }])
  assert.equal(r.state.live, 0); assert.equal(r.state.swapping, false); assert.equal(r.state.held, false)
  assert.equal(step(r.state, { kind: 'callArrives' }).state.refusedDuringSwap, false)
  assert.deepEqual(Object.entries(invariants(r.state)).filter(([, v]) => !v), [])
})

test('rollback (--live back) has the SAME guard under every level: open between shows, refused mid-show unless the creator went silent', () => {
  for (const [name, k] of LEVELS) {
    const on = (s: State): State => run(s, kill(k))
    const quietWatch = watching()
    assert.equal(step(on(quietWatch), { kind: 'rollback' }).ok, step(quietWatch, { kind: 'rollback' }).ok, name)
    const show = run(watching(), 'startShow')
    assert.equal(refusal(on(show), { kind: 'rollback' }), 'neverDuringShow', `${name}: mid-show rule unchanged`)
    const silent = run(show, 'tick', 'tick', 'tick')
    const back = step(on(silent), { kind: 'rollback' })
    assert.ok(back.ok, `${name}: 60 s of creator silence still forces the way back`)
    assert.deepEqual(back.effects, [{ kind: 'rollback', from: 1, to: 0, reason: 'creator heartbeat silent for 60 s' }])
  }
})

test('a config in ctx is OR-ed in: it bites before the state syncs, and over 5,000 random states it never changes a way back', () => {
  const cfg = (k: Partial<KillSwitch>): ReleaseConfig => ({ killSwitch: { ...KILL_OFF, ...k }, caps: DEFAULT_CAPS, flags: {} })
  assert.equal(refusal(ready(), { kind: 'beginSwap' }, { config: cfg({ backends: ['api'] }) }), 'killSwitch')
  assert.ok(step(ready(), { kind: 'beginSwap' }, { config: cfg({ backends: ['worker'] }) }).ok)
  let x = 7
  const rnd = (n: number): number => { x = (Math.imul(x, 1103515245) + 12345) >>> 0; return (x >>> 8) % n }
  let s = initial(), checked = 0
  for (let i = 0; i < 5_000; i++) {
    const kind = must(KINDS[rnd(KINDS.length)])
    const r = step(s, kind === 'setKillSwitch' ? kill({ global: rnd(3) === 0, backends: rnd(2) ? ['api'] : [], brands: rnd(2) ? ['acme'] : [] }) : { kind, sha: 1 + rnd(3) })
    if (r.ok) s = r.state
    const c = cfg({ global: rnd(2) === 0, backends: rnd(2) ? ['api', 'worker'] : [], brands: rnd(2) ? ['acme'] : [] })
    for (const k of WAYS_BACK) { assert.equal(step(s, { kind: k }, { config: c }).ok, step(s, { kind: k }).ok, `${k} at step ${i}`); checked++ }
    if (killedFor(c.killSwitch, s.target)) for (const k of FORWARD) assert.equal(step(s, { kind: k }, { config: c }).ok, false, `${k} under ctx kill at step ${i}`)
  }
  assert.equal(checked, 10_000)
})

test('syncKillSwitch: emits setKillSwitch only when the loaded config differs (order and duplicates do not count)', () => {
  const s = initial()
  assert.equal(syncKillSwitch(s, { ...SAFE_CONFIG, killSwitch: KILL_OFF }), null)
  const e = must(syncKillSwitch(s, { ...SAFE_CONFIG, killSwitch: { global: false, backends: ['worker', 'api', 'api'], brands: [] } }))
  assert.deepEqual(e, { kind: 'setKillSwitch', killSwitch: { global: false, backends: ['api', 'worker'], brands: [] } })
  const synced = run(s, e)
  assert.equal(syncKillSwitch(synced, { ...SAFE_CONFIG, killSwitch: { global: false, backends: ['api', 'worker'], brands: [] } }), null)
  assert.deepEqual(step(s, e).effects, [{ kind: 'kill-switch', active: true, levels: ['backend:api'] }])
  assert.deepEqual(activeLevels({ global: true, backends: ['api'], brands: ['acme'] }, SPEC_TARGET), ['global', 'backend:api', 'brand:acme'])
})

// ---- the config: untrusted input -----------------------------------------------------------------------------------
const artifact = (over: Record<string, unknown> = {}): string => JSON.stringify({ schema: CONFIG_SCHEMA_V2, killSwitch: { global: false, backends: [], brands: ['globex'] }, caps: { maxCommits: 60, maxMigrations: 8 }, flags: [{ name: 'APP_V3', liveValue: null }], ...over })

test('config v2 parses three levels; schema /1 booleans still load as the global level', () => {
  const r = parseReleaseConfig(artifact({ killSwitch: { global: false, backends: ['worker', 'api'], brands: ['acme'] } }))
  assert.ok(r.ok, r.ok ? '' : r.error)
  assert.deepEqual(r.value.killSwitch, { global: false, backends: ['api', 'worker'], brands: ['acme'] })
  const v1 = parseReleaseConfig(artifact({ schema: CONFIG_SCHEMA_V1, killSwitch: true }))
  assert.ok(v1.ok); assert.deepEqual(v1.value.killSwitch, { global: true, backends: [], brands: [] })
  assert.equal(parseReleaseConfig(artifact({ schema: CONFIG_SCHEMA_V1, killSwitch: { global: true, backends: [], brands: [] } })).ok, false, 'a /1 artifact cannot carry levels')
  assert.equal(parseReleaseConfig(artifact({ killSwitch: true })).ok, false, 'a /2 artifact must carry levels')
})

test('config is untrusted input: every malformed artifact keeps last-known-good; a duplicate JSON key cannot silently clear the switch', () => {
  const good = loadReleaseConfig(artifact({ killSwitch: { global: true, backends: [], brands: [] } }))
  assert.equal(good.source, 'fresh')
  const lkg = good.config
  const dupKey = `{"schema":"${CONFIG_SCHEMA_V2}","killSwitch":{"global":true,"backends":[],"brands":[]},"caps":{"maxCommits":60,"maxMigrations":8},"flags":[],"killSwitch":{"global":false,"backends":[],"brands":[]}}`
  assert.equal(JSON.parse(dupKey).killSwitch.global, false, 'JSON.parse would have kept the LAST killSwitch (cleared)')
  const bad: Record<string, string | null> = {
    missing: null, empty: '', blank: ' \n',
    'duplicate killSwitch key': dupKey,
    'proto key': `{"schema":"${CONFIG_SCHEMA_V2}","__proto__":{"global":false}}`,
    oversized: artifact({ flags: [{ name: 'BIG', liveValue: 'x'.repeat(CONFIG_LIMITS.maxBytes) }] }),
    'unknown key': artifact({ extra: 1 }),
    'unknown level key': artifact({ killSwitch: { global: false, backends: [], brands: [], regions: [] } }),
    'string global': artifact({ killSwitch: { global: 'yes', backends: [], brands: [] } }),
    'upper-case slug': artifact({ killSwitch: { global: false, backends: ['API'], brands: [] } }),
    'duplicate backend': artifact({ killSwitch: { global: false, backends: ['api', 'api'], brands: [] } }),
    'too many brands': artifact({ killSwitch: { global: false, backends: [], brands: Array.from({ length: CONFIG_LIMITS.maxKillEntries + 1 }, (_, i) => `b${i}`) } }),
    'wrong schema': artifact({ schema: 'siso.release-config/9' }),
    'not json': '{"schema":',
    'float cap': artifact({ caps: { maxCommits: 1.5, maxMigrations: 8 } }),
    'duplicate flag': artifact({ flags: [{ name: 'APP_V3', liveValue: null }, { name: 'APP_V3', liveValue: '1' }] }),
  }
  for (const [why, text] of Object.entries(bad)) {
    const r = loadReleaseConfig(text, lkg)
    assert.equal(r.source, 'last-known-good', why); assert.equal(r.config, lkg, why); assert.ok(r.problem && r.problem.length > 0, why)
  }
  let x = 18_112_025
  const base = artifact({ killSwitch: { global: true, backends: ['api', 'worker'], brands: ['acme'] } })
  for (let i = 0; i < 2_000; i++) {
    x = (Math.imul(x, 1_103_515_245) + 12_345) >>> 0
    const at = x % base.length
    const text = i % 2 === 0 ? base.slice(0, at) : `${base.slice(0, at)}${String.fromCharCode(x % 128)}${base.slice(at + 1)}`
    assert.doesNotThrow(() => loadReleaseConfig(text, lkg))
  }
  assert.equal(loadReleaseConfig(null).config, SAFE_CONFIG)
  assert.equal(refusal(ready(), { kind: 'beginSwap' }, { config: loadReleaseConfig('').config }), 'killSwitch', 'no config, no last-known-good: fail closed')
})

test('CLI: check exits 3 when a level bites the target and 0 when only another target is named; `can rollback` is always 0', (t) => {
  const dir = makeTmp(t, 'gate-cli')
  put(dir, { 'brand.json': artifact({ killSwitch: { global: false, backends: [], brands: ['acme'] } }), 'other.json': artifact(), 'broken.json': '{"schema":' })
  const cli = (...a: string[]) => runTs('packages/deploy/release-gate.ts', a)
  const killedRun = cli('check', '--config', join(dir, 'brand.json'), '--backend', 'api', '--brand', 'acme')
  assert.equal(killedRun.status, 3, killedRun.stderr); assert.match(killedRun.stdout, /ACTIVE \(brand:acme\)/); assert.match(killedRun.stdout, /rollback\s+OPEN/); assert.match(killedRun.stdout, /completeSwap\s+REFUSED/)
  assert.equal(cli('check', '--config', join(dir, 'other.json'), '--backend', 'api', '--brand', 'acme').status, 0)
  for (const f of ['brand.json', 'broken.json']) {
    assert.equal(cli('can', 'rollback', '--config', join(dir, f), '--backend', 'api', '--brand', 'acme').status, 0, `${f}: --live back is never blocked`)
    assert.equal(cli('can', 'migrate', '--config', join(dir, f), '--backend', 'api', '--brand', 'acme').status, 3, f)
  }
  const broken = cli('check', '--config', join(dir, 'broken.json'), '--backend', 'api', '--brand', 'acme', '--json')
  assert.equal(broken.status, 3, 'an unreadable config fails closed (global)'); assert.equal(JSON.parse(broken.stdout).levels[0], 'global'); assert.match(broken.stderr, /not strict JSON/)
  assert.equal(cli('check', '--config', join(dir, 'brand.json'), '--backend', 'API', '--brand', 'acme').status, 2)
  const io: Io = { out: () => undefined, err: () => undefined, read: () => artifact() }
  assert.equal(main(['can', 'nope', '--config', 'x', '--backend', 'api', '--brand', 'acme'], io), 2)
})

// ---- differential against v1 (frozen copy of the 1.0.0 gate in fixtures/release-gate-v1.ts) -------------------------------------------------------
interface V1State { [k: string]: unknown }
type V1Gate = (s: V1State, e: { kind: string; sha?: number }, ctx?: { config?: { killSwitch: boolean; caps: { maxCommits: number; maxMigrations: number }; flags: Record<string, never> } }) => { ok: boolean; state: V1State; effects: unknown[] }
interface V1 { step: V1Gate; initial: () => V1State; KINDS: readonly string[] }
const V2_ONLY = new Set(['target', 'killSwitch', 'forwardWhileKilled', 'planGen', 'appliedGen', 'drift', 'flagDrift', 'staleSwap', 'driftSwap', 'paritySwap'])
const v1View = (s: State): Record<string, unknown> => Object.fromEntries(Object.entries(s).filter(([k]) => !V2_ONLY.has(k)))

test('differential vs v1: with the switch off v2 equals v1 step for step; with it on v2 refuses a superset, adding only completeSwap and confirm', async () => {
  const v1 = (await import(pathToFileURL(join(ROOT, 'packages', 'deploy', 'fixtures', 'release-gate-v1.ts')).href)) as V1
  assert.deepEqual([...v1.KINDS].toSorted(), KINDS.filter((k) => !['abortSwap', 'setKillSwitch', 'plan', 'replayPlan', 'commit', 'flagDiverge', 'flagAlign'].includes(k)).toSorted(), 'v2 = v1 kinds + abortSwap + setKillSwitch + the five preflight events')
  const on1 = { config: { killSwitch: true, caps: DEFAULT_CAPS, flags: {} } }
  const on2: Context = { config: { killSwitch: { global: true, backends: [], brands: [] }, caps: DEFAULT_CAPS, flags: {} } }
  const tightened = new Map<string, number>()
  let compared = 0
  for (const seed of [1, 2, 3, 4, 5]) {
    let x = seed
    const rnd = (n: number): number => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return (x >>> 8) % n }
    let s1 = v1.initial(), s2 = initial()
    for (let i = 0; i < 20_000; i++) {
      const kind = must(v1.KINDS[rnd(v1.KINDS.length)])
      const e = { kind, sha: 1 + rnd(4) }
      const a = v1.step(s1, e), b = step(s2, e as Event)
      assert.equal(b.ok, a.ok, `seed ${seed} step ${i} ${kind}: off, v2 ${b.ok} v1 ${a.ok}`)
      assert.deepEqual(b.effects.filter((f) => f.kind !== 'refused'), a.effects.filter((f) => (f as { kind: string }).kind !== 'refused'), `${kind} effects`)
      assert.deepEqual(v1View(b.state), a.state, `seed ${seed} step ${i} ${kind}: state`)
      // The same state, the switch on: v1's refusals are a subset of v2's; the extras are the two new forward guards.
      const k1 = v1.step(s1, e, on1), k2 = step(s2, e as Event, on2)
      if (!k1.ok) assert.equal(k2.ok, false, `${kind}: v1 refuses under the switch, v2 must too`)
      if (k1.ok && !k2.ok) { assert.ok(['completeSwap', 'confirm'].includes(kind), `${kind}: v2 refused something v1 allowed`); tightened.set(kind, (tightened.get(kind) ?? 0) + 1) }
      if (kind === 'rollback') assert.equal(k2.ok, a.ok, 'rollback ignores the switch in both')
      compared++
      s1 = a.state; s2 = b.state
    }
  }
  assert.equal(compared, 100_000)
  assert.ok((tightened.get('completeSwap') ?? 0) > 0 && (tightened.get('confirm') ?? 0) > 0, `both tightenings exercised: ${JSON.stringify([...tightened])}`)
  console.log(`# v1 differential: 100,000 steps equal with the switch off; under it v2 additionally refuses ${JSON.stringify(Object.fromEntries(tightened))}`)
})

// ---- the invariants, on random walks ----
/** A seeded random walk of the gate over every kind and every kill-switch shape. */
function walk(gate: Gate, seed: number, steps: number, target: Target = SPEC_TARGET): { broken: Set<string>; reached: Set<string> } {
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
test('independent oracle: 5 x 40k random steps never break an invariant; each safety fault breaks the invariant it names', () => {
  const clean = [1, 2, 3, 4, 5].map((seed) => walk(step, seed, 40_000))
  assert.deepEqual(clean.flatMap((w) => [...w.broken]), [])
  const reached = new Set<string>()
  for (const w of clean) for (const k of w.reached) reached.add(k)
  for (const k of KINDS) assert.ok(reached.has(k), `${k} reached`)
  const names: Partial<Record<Fault, string>> = {
    allowDuringShow: 'neverDuringShow', allowWhileFrozen: 'neverWhileFrozen', promoteUnproven: 'liveIsProven', migrateWithoutBackup: 'backupBeforeMigrate',
    swapWithoutHold: 'noRefusedCallDuringSwap', ignoreHeartbeatDeadline: 'creatorHeartbeat60sOrRollback',
    killBlocksRollback: 'inv_killswitch_3level_never_blocks_rollback', killBlocksAbort: 'inv_killswitch_3level_never_blocks_rollback',
    ignoreGlobalLevel: 'inv_killswitch_3level_blocks_forward', ignoreBackendLevel: 'inv_killswitch_3level_blocks_forward', ignoreBrandLevel: 'inv_killswitch_3level_blocks_forward',
    killAllowsMigrate: 'inv_killswitch_3level_blocks_forward', killAllowsCompleteSwap: 'inv_killswitch_3level_blocks_forward', killAllowsConfirm: 'inv_killswitch_3level_blocks_forward',
    ignoreFence: 'generationFence', ignoreDrift: 'driftCap', ignoreFlagParity: 'flagParity',
  }
  for (const [fault, inv] of Object.entries(names)) {
    const hit = [1, 2, 3, 4, 5].some((seed) => walk(createGate({ faults: [fault as Fault] }), seed, 40_000).broken.has(inv))
    assert.ok(hit, `${fault} should break ${inv}`)
  }
  // Over-blocking is not a safety violation, so no invariant names it: the proved machine is what catches it (release-proof.test.ts).
  const over = createGate({ faults: ['killAnyBackend'] })
  const s = run(ready(), kill({ backends: ['worker'] }))
  assert.equal(over(s, { kind: 'beginSwap' }).ok, false); assert.ok(step(s, { kind: 'beginSwap' }).ok)
  assert.deepEqual(enabled(initial()).includes('setKillSwitch'), true)
})

test('the ctx generation fence: a plan equal to or behind the applied generation is refused at beginSwap; one ahead passes', () => {
  for (const [plan, applied] of [[2, 2], [1, 2]] as const) assert.equal(refusal(ready(), { kind: 'beginSwap' }, { fence: { planGeneration: plan, appliedGeneration: applied } }), 'generationFence', `plan ${plan} vs applied ${applied}`)
  assert.ok(step(ready(), { kind: 'beginSwap' }, { fence: { planGeneration: 3, appliedGeneration: 2 } }).ok, 'a plan one ahead is admitted')
})
