// SPDX-License-Identifier: MIT
// Catches: a release gate that is not the proved one. release-core/ holds the release machine in Rattle, proved to keep every promise of
// release-gate.ts in every state; here both answer the same questions: every event, in 1,000 states and at every milestone of a release.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  createGate, FAULTS, initial, KILL_OFF, KINDS, SPEC_TARGET, step, type Event, type Gate, type KillSwitch, type Kind, type State,
} from '../deploy/release-gate.ts'

/** sha256 of the proved program's answers to `ALL`. Where it runs (Linux x64) it is asked again; elsewhere the gate is held to this. */
const PROVED = 'c10874d1b40316437c08415c4144527fba98e7575f0f90515f37974bc6f2ca67'
const PROGRAM = process.platform === 'linux' && process.arch === 'x64' ? join(import.meta.dirname, 'release-core', 'release-gate-linux-x64') : null

/** Each switch with the levels that bite this release: said here, not asked of the gate. */
const SWITCHES: readonly (readonly [KillSwitch, number])[] = [
  [KILL_OFF, 0], [{ global: true, backends: [], brands: [] }, 1], [{ global: false, backends: ['api', 'worker'], brands: [] }, 2],
  [{ global: false, backends: [], brands: ['acme'] }, 4], [{ global: false, backends: ['worker'], brands: [] }, 0],
  [{ global: false, backends: [], brands: ['globex'] }, 0],
  [{ global: true, backends: ['api'], brands: ['acme', 'globex'] }, 7],
]
const biting = (k: KillSwitch): number =>
  SWITCHES.find(([s]) => JSON.stringify(s) === JSON.stringify(k))?.[1] ?? assert.fail('a switch that is not in SWITCHES')
const bits = (...b: boolean[]): number => b.reduce((n, x, i) => n + (x ? 1 << i : 0), 0)
const card = (s: State, id: number): number[] =>
  [id, bits(...[s.passed, s.walked, s.backups, s.migrated, s.bad].map((set) => set.includes(id)))]
const bytes = (s: State): number[] => {
  const kill = biting(s.killSwitch)
  return [...card(s, s.dev), ...card(s, s.live), ...card(s, s.lastGood),
    bits(s.showOn, s.frozen, s.swapping, s.held, s.watching, s.hbSeen, (kill & 1) !== 0, s.flagDrift),
    bits(s.movedDuringShow, s.movedWhileFrozen, s.migratedWithoutBackup, s.refusedDuringSwap, s.forwardWhileKilled,
      s.staleSwap, s.driftSwap, s.paritySwap),
    s.hbAge, s.planGen, s.appliedGen, s.drift, kill >> 1]
}
interface Question { readonly s: State; readonly e: Event & { readonly sha: number; readonly killSwitch: KillSwitch } }
/** What the gate says, as the program writes it: allowed or not, then the state after it. */
const answer = (gate: Gate, { s, e }: Question): number[] => { const r = gate(s, e); return [r.ok ? 1 : 0, ...bytes(r.state)] }
/** Of LIVE and last good only `passed` and `walked` are followed by the proof: the rest of their flags is cleared on both sides. */
const known = (row: readonly number[]): number[] => row.map((x, i) => i === 4 || i === 6 ? x & 3 : x)
const digest = (rows: readonly number[][]): string => createHash('sha256').update(Buffer.from(rows.flatMap(known))).digest('hex')
function proved(program: string, asked: readonly Question[]): number[][] {
  const input = Buffer.from(asked.flatMap(({ s, e }) => [KINDS.indexOf(e.kind), biting(e.killSwitch), ...card(s, e.sha), ...bytes(s)]))
  const { status, stdout } = spawnSync(program, [], { input, maxBuffer: 1 << 26 })
  assert.deepEqual([status, stdout.length], [0, asked.length * 14])
  return asked.map((_, i) => [...stdout.subarray(i * 14, i * 14 + 14)])
}

function states(count: number, start: number): State[] {
  let seed = start
  const next = (n: number): number => {
    seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0
    return ((seed ^ (seed >>> 13)) >>> 0) % n
  }
  const yes = (): boolean => next(2) === 1, ids = [0, 1, 2, 3], some = (): number[] => ids.filter(() => next(4) !== 0)
  return Array.from({ length: count }, (_, i) => {
    const dev = next(4), swapping = i % 4 === 0, watching = i % 4 === 1, other = (id: number): number => (id + 1 + next(3)) % 4
    const live = swapping || yes() ? other(dev) : next(4), lastGood = watching ? other(live) : next(4)
    const proven = (): number[] => ids.filter((id) => id === live || id === lastGood || (swapping && id === dev) || next(4) !== 0)
    const s: State = {
      ...initial(), dev, live, lastGood, passed: proven(), walked: proven(), backups: some(), migrated: some(), bad: some().filter(yes),
      showOn: !swapping && yes(), frozen: !swapping && yes(), swapping, held: swapping, watching, hbSeen: yes(), hbAge: next(4),
      killSwitch: SWITCHES[next(3) === 0 ? next(SWITCHES.length) : 0]?.[0] ?? KILL_OFF,
      planGen: next(4), appliedGen: next(3), drift: next(4), flagDrift: next(4) === 0,
    }
    if (i % 4 !== 3) return s
    // All that a swap needs, but for one thing at most.
    const ready: State = {
      ...s, live: other(dev), passed: ids, walked: ids, backups: ids, migrated: ids, bad: [], showOn: false, frozen: false,
      killSwitch: KILL_OFF, planGen: 2, appliedGen: 1, drift: 2, flagDrift: false,
    }
    const without = ids.filter((id) => id !== dev || id === lastGood)
    const but: Partial<State>[] = [{}, { showOn: true }, { frozen: true }, { planGen: 1 }, { drift: 3 }, { flagDrift: true }, { bad: [dev] }, { live: dev },
      { passed: without }, { walked: without }, { migrated: [] }, { migrated: [], backups: [] },
      ...SWITCHES.map(([killSwitch]) => ({ killSwitch }))]
    return { ...ready, ...but[next(but.length)] }
  })
}
const everyEvent = (s: State, i: number): Question[] =>
  KINDS.map((kind, k) => ({ s, e: { kind, sha: (i + k) % 5, killSwitch: SWITCHES[(i + k) % SWITCHES.length]?.[0] ?? KILL_OFF } }))

/** The milestones that the Quint witnesses looked for: the events that lead there, and what is then so. */
const READY: readonly Kind[] = ['lift', 'shipDev', 'checksPass', 'staffWalk', 'backup', 'migrate']
const LIVE: readonly Kind[] = [...READY, 'beginSwap', 'completeSwap']
const by = (n: number): Event => ({ kind: 'setKillSwitch', killSwitch: SWITCHES[n]?.[0] ?? KILL_OFF })
const heldBackBy = (invariant: string) => (s: State): boolean => {
  const [x] = step(s, { kind: 'beginSwap' }).effects
  return x?.kind === 'refused' && x.invariant === invariant
}
const MILESTONES: readonly (readonly [string, readonly (Kind | Event)[], (s: State) => boolean])[] = [
  ['promoted', LIVE, (s) => s.live === 1 && s.watching],
  ['confirmed', [...LIVE, 'heartbeat', 'confirm'], (s) => s.lastGood === 1 && !s.watching],
  ['rolled back', [...LIVE, 'rollback'], (s) => s.live === 0 && s.bad.includes(1)],
  ['silent for the whole window', [...LIVE, 'tick', 'tick', 'tick'], (s) => s.watching && s.hbAge === 3],
  ['rolled back in a show after silence', [...LIVE, 'startShow', 'tick', 'tick', 'tick', 'rollback'], (s) => s.live === 0 && s.showOn],
  ...[1, 2, 3].map((n) => [`rolled back under level ${String(n)} alone`, [...LIVE, by(n), 'rollback'],
    (s: State) => s.live === 0 && biting(s.killSwitch) === 1 << (n - 1)] as const),
  ['a swap called off under the switch', [...READY, 'beginSwap', by(1), 'abortSwap'], (s) => s.live === 0 && !s.swapping && !s.held],
  ['another backend named', [by(4), ...LIVE], (s) => s.live === 1],
  ['another brand named', [by(5), ...LIVE], (s) => s.live === 1],
  ['only the plan is old', [...READY, 'replayPlan'], heldBackBy('generationFence')],
  ['only the drift is too far', [...READY, 'commit', 'commit', 'commit'], heldBackBy('driftCap')],
  ['only a flag differs', [...READY, 'flagDiverge'], heldBackBy('flagParity')],
]
const walked = MILESTONES.flatMap(([name, events, there]) => {
  const seen = [initial()]
  for (const x of events) {
    const e: Event = typeof x === 'string' ? { kind: x, sha: 1 } : x, r = step(seen.at(-1) ?? initial(), e)
    assert.ok(r.ok, `${name}: ${e.kind} is refused`)
    seen.push(r.state)
  }
  assert.ok(there(seen.at(-1) ?? initial()), `${name} is not reached`)
  return seen
})
const ALL = [...states(1000, 20261224), ...walked].flatMap(everyEvent)
const says = (gate: Gate, asked = ALL): number[][] => asked.map((q) => answer(gate, q))

test('the gate answers as the proved program does, and every event is both allowed and refused where it can be', () => {
  const got = says(step), ever = (ok: number): Kind[] => KINDS.filter((k) => ALL.some((q, i) => q.e.kind === k && got[i]?.[0] === ok))
  const never = KINDS.filter((k) => !ever(0).includes(k))
  assert.deepEqual([ever(1), never], [KINDS, ['checksPass', 'callArrives', 'setKillSwitch', 'replayPlan']])
  if (PROGRAM !== null) {
    const more = states(10_000, 5).flatMap(everyEvent), want = says(step, more)
    const apart = (ours: number[][], asked: Question[]): string[] => proved(PROGRAM, asked).flatMap((p, i) => {
      const theirs = known(p).join(), mine = known(ours[i] ?? []).join()
      return theirs === mine ? [] : [`${JSON.stringify(asked[i])}: proved ${theirs}, gate ${mine}`]
    })
    assert.deepEqual([...apart(got, ALL), ...apart(want, more)].slice(0, 5), [])
    assert.equal(digest(proved(PROGRAM, ALL)), PROVED)
  }
  assert.equal(digest(got), PROVED)
})

test('every planted fault of the gate is told apart from the proved program', () => {
  assert.deepEqual(FAULTS.filter((f) => digest(says(createGate({ faults: [f] }))) === PROVED), [])
})

test('what the proof does not follow: no other commit changes, a rollback marks the one it took back, and the target stays', () => {
  for (const { s, e } of ALL) {
    const n = step(s, e).state, but = (set: readonly number[], ...ids: number[]): number[] => set.filter((x) => !ids.includes(x))
    const back = n !== s && e.kind === 'rollback'
    for (const k of ['passed', 'walked', 'backups', 'migrated'] as const) assert.deepEqual(but(n[k], s.dev), but(s[k], s.dev), `${e.kind}: ${k}`)
    assert.deepEqual(new Set(n.bad), new Set(back ? [...s.bad, s.live] : s.bad), e.kind)
    assert.deepEqual(n.target, SPEC_TARGET)
  }
})
