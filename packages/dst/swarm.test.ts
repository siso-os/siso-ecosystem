import assert from 'node:assert/strict'
import { test } from 'node:test'
import { reduce, type Reducer, type Session } from './demo-session-core.ts'
import { modelReduce } from './model.ts'
import { DEFAULT_SIM, planSession, runPlan, simulateMany } from './simulate.ts'
import { drawConfig, hunt } from './swarm.ts'
import type { Cents } from '../contract/index.ts'

/** Depth bug: the total drifts by one cent once K tips in a row were applied with no applied mode change between. */
export function streakBug(k: number): Reducer {
  const streak = new WeakMap<Session, number>()
  return (s, c) => {
    const r = reduce(s, c)
    const prev = streak.get(s) ?? 0
    const n = r.outcome === 'applied' ? (c.kind === 'tip' ? prev + 1 : 0) : prev
    const session = n >= k && r.outcome === 'applied' ? { ...r.session, total: (r.session.total + 1) as Cents } : r.session
    streak.set(session, n)
    return { ...r, session }
  }
}
/** Depth bug: dedup consults only the last W command ids, so a late duplicate is applied again. Invariants stay true. */
export function windowBug(w: number): Reducer {
  const order = new WeakMap<Session, readonly string[]>()
  return (s, c) => {
    const ids = order.get(s) ?? []
    const r = reduce({ ...s, seen: new Set(ids.slice(-w)) }, c)
    const session = { ...r.session, seen: new Set(s.seen).add(c.id) }
    order.set(session, ids.includes(c.id) ? ids : [...ids, c.id])
    return { ...r, session }
  }
}

const BASE = 424_242
const BUDGET = 2_000

test('drawConfig: the same seed draws the same config; magnitude draws sizes and rates in range; fixed is the base', () => {
  assert.deepEqual(drawConfig(7, 'magnitude'), drawConfig(7, 'magnitude'))
  assert.equal(drawConfig(7, 'fixed'), DEFAULT_SIM)
  const configs = Array.from({ length: 400 }, (_, i) => drawConfig(BASE + i, 'magnitude'))
  for (const c of configs) {
    assert.ok(c.rooms >= 1 && c.rooms <= 5 && c.commands >= 4 && c.commands <= 60)
    for (const p of [c.faults.dropRate, c.faults.rateLimitRate, c.faults.duplicateRate]) assert.ok(p >= 0 && p <= 0.4)
    assert.ok((c.kinds ?? []).length >= 1)
  }
  const swarm = Array.from({ length: 400 }, (_, i) => drawConfig(BASE + i, 'swarm'))
  assert.ok(swarm.every((c) => c.rooms === DEFAULT_SIM.rooms && c.commands === DEFAULT_SIM.commands), 'coin-flip swarm keeps the sizes')
  const dropOff = configs.filter((c) => c.faults.dropRate === 0).length
  assert.ok(dropOff > 120 && dropOff < 280, `each fault is a coin flip (${dropOff}/400 sessions without drops)`)
  assert.ok(new Set(configs.map((c) => c.commands)).size > 30, 'the session length is drawn, not fixed')
  const one = drawConfig(BASE, 'magnitude')
  assert.deepEqual(runPlan(planSession(BASE, one), one).traceHash, runPlan(planSession(BASE, one), one).traceHash, 'one seed replays exactly')
})

test('the default config is untouched: swarm support changes no pinned simulation', () => {
  assert.equal(simulateMany(200, 9).digest, simulateMany(200, 9, { ...DEFAULT_SIM }).digest)
  assert.deepEqual(simulateMany(300, BASE, { ...DEFAULT_SIM, model: modelReduce }).failingSeeds, [], 'the real core agrees with the model under chaos')
})

test('swarm + magnitude finds the 12-tip streak bug within 2,000 sessions; the fixed config does not', () => {
  const cfg = { ...DEFAULT_SIM, reducer: streakBug(12) }
  const fixed = hunt(BUDGET, BASE, 'fixed', cfg)
  const mag = hunt(BUDGET, BASE, 'magnitude', cfg)
  assert.equal(fixed.failingSeed, null, `fixed found it at session ${fixed.sessions}`)
  assert.notEqual(mag.failingSeed, null, 'swarm + magnitude must find it')
  assert.ok(mag.first?.violations[0]?.broken.includes('ledger-balances'))
  console.log(`# streak K=12: fixed none in ${fixed.sessions}, swarm+magnitude at session ${mag.sessions} (seed ${mag.failingSeed})`)
})

test('swarm + magnitude with the model oracle finds the 20-id dedup window bug within 2,000 sessions; fixed does not, and the invariants never see it', () => {
  const cfg = { ...DEFAULT_SIM, reducer: windowBug(20), model: modelReduce }
  const mag = hunt(BUDGET, BASE, 'magnitude', cfg)
  const fixed = hunt(BUDGET, BASE, 'fixed', cfg)
  assert.notEqual(mag.failingSeed, null, 'swarm + magnitude must find it')
  assert.deepEqual(mag.first?.violations[0]?.broken, ['model-divergence'], 'only the differential oracle sees a re-applied duplicate')
  const { model: _model, ...invariantsOnly } = cfg
  assert.equal(hunt(BUDGET, BASE, 'magnitude', invariantsOnly).failingSeed, null, 'without the model the invariants never fire')
  assert.equal(fixed.failingSeed, null, `fixed found it at session ${fixed.sessions}`)
  console.log(`# dedup W=20: fixed none in ${fixed.sessions}, swarm+magnitude at session ${mag.sessions} (seed ${mag.failingSeed})`)
})
