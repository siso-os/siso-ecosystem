// P18: the DST harness drives the real IdempotencyLedger through a release adapter, and a planted double-apply is found.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { IdempotencyLedger } from '../contract/reliability.api.ts'
import type { Idempotent } from '../contract/reliability.api.ts'
import { FAULTS } from '../deploy/release-gate.ts'
import { createGate } from '../deploy/index.ts'
import {
  DEFAULT_RELEASE_SIM, contractLedger, exploreGate, exploreReleases, simulateGate, simulateReleases, type LedgerLike, type MakeLedger,
} from './release-ledger-dst.ts'

/** The planted bug: a ledger that forgets a key is still running, so a duplicate that lands mid-apply applies again. */
class NoRunningGuard implements LedgerLike<string> {
  readonly #done = new Map<string, string>()
  async run(key: string, _request: unknown, effect: () => Promise<string>): Promise<Idempotent<string>> {
    const seen = this.#done.get(key)
    if (seen !== undefined) return { kind: 'replayed', value: seen }
    const value = await effect()
    this.#done.set(key, value)
    return { kind: 'applied', value }
  }
}
const real = (): LedgerLike<string> => new IdempotencyLedger<string>({ maxKeys: 1_024 })
/** The planted N21: a full ledger evicts its oldest key even while that key's effect is still running. */
class EvictsRunning implements LedgerLike<string> {
  readonly #entries = new Map<string, { state: 'running' | 'done'; value?: string }>()
  readonly maxKeys: number
  constructor(maxKeys: number) { this.maxKeys = maxKeys }
  async run(key: string, _request: unknown, effect: () => Promise<string>): Promise<Idempotent<string>> {
    const seen = this.#entries.get(key)
    if (seen?.state === 'running') return { kind: 'conflict', error: 'running' }
    if (seen?.state === 'done') return { kind: 'replayed', value: seen.value ?? '' }
    if (this.#entries.size >= this.maxKeys) { const [oldest] = this.#entries.keys(); if (oldest !== undefined) this.#entries.delete(oldest) }
    this.#entries.set(key, { state: 'running' })
    try {
      const value = await effect()
      this.#entries.set(key, { state: 'done', value })
      return { kind: 'applied', value }
    } catch (e) { this.#entries.delete(key); throw e }
  }
}

test('P18: 400 seeded runs of the contract ledger under dup, ack loss, reorder and crash: no double-apply, nothing lost or stuck', async () => {
  const r = await exploreReleases(20_261_209, 400, real)
  assert.equal(r.failure, null, JSON.stringify(r.failure))
  assert.equal(r.runs, 400)
})

test('P18: a planted double-apply (no in-flight guard) is found, and its seed replays to the same violations', async () => {
  const r = await exploreReleases(20_261_209, 400, () => new NoRunningGuard())
  assert.ok(r.failure, 'the planted double-apply survived 400 seeds')
  assert.ok(r.failure.violations.some((v) => v.startsWith('double-apply:')), r.failure.violations.join(', '))
  const again = await simulateReleases(r.failure.seed, new NoRunningGuard())
  assert.deepEqual(again, r.failure, 'the failing seed is its own reproduction')
})

test('P18: the run is a pure function of the seed, and the fault budget actually bites (crashes, resends, replays happen)', async () => {
  const a = await simulateReleases(7, real()), b = await simulateReleases(7, real())
  assert.deepEqual(a, b)
  assert.notDeepEqual(await simulateReleases(8, real()), a)
  const calm = await simulateReleases(7, real(), { ...DEFAULT_RELEASE_SIM, dupRate: 0, ackLossRate: 0, crashRate: 0 })
  assert.equal(calm.applies, DEFAULT_RELEASE_SIM.releases)
  assert.ok(a.events > calm.events, `chaos added no events (${a.events} vs ${calm.events})`)
})

test('P18: the real release gate step() under duplicated, dropped and reordered events breaks no invariant over 200 seeds', () => {
  const r = exploreGate(20_261_209, 200)
  assert.equal(r.failure, null, JSON.stringify(r.failure))
  assert.ok(simulateGate(1).accepted > 100, 'the gate really moves: events are accepted, not all refused')
})

test('P18: the gate DST finds 16 of the 20 planted gate faults (the other 4 are counterfactual: the proved machine owns them)', () => {
  const counterfactual = new Set(['repromoteBad', 'killBlocksRollback', 'killAnyBackend', 'killAllowsConfirm'])
  for (const f of FAULTS.filter((x) => !counterfactual.has(x))) {
    const r = exploreGate(1, 200, createGate({ faults: [f] }))
    assert.ok(r.failure, `planted gate fault ${f} survived 200 seeds`)
    assert.deepEqual(simulateGate(r.failure.seed, createGate({ faults: [f] })), r.failure, `${f}: the failing seed is its own reproduction`)
  }
})

test('V13: the bounded contract ledger (maxKeys 2..4 per seed) holds over 400 seeds; eviction really happens', async () => {
  const r = await exploreReleases(20_261_209, 400, contractLedger)
  assert.equal(r.failure, null, JSON.stringify(r.failure))
  let evicted = 0
  const counting: MakeLedger = (maxKeys, onEvict) => new IdempotencyLedger<string>({ maxKeys, onEvict: (k, st) => { evicted += 1; onEvict(k, st) } })
  for (let seed = 1; seed <= 20; seed++) await simulateReleases(seed, counting)
  assert.ok(evicted > 20, `eviction must happen in the runs (${evicted})`)
})

test('V13 (N21): a ledger that evicts a key still in flight is found as concurrent-apply, and its seed reproduces', async () => {
  const r = await exploreReleases(20_261_209, 400, (maxKeys) => new EvictsRunning(maxKeys))
  assert.ok(r.failure, 'evicting an in-flight key survived 400 seeds')
  assert.ok(r.failure.violations.some((v) => v.startsWith('concurrent-apply:')), r.failure.violations.join(', '))
  assert.deepEqual(await simulateReleases(r.failure.seed, (maxKeys) => new EvictsRunning(maxKeys)), r.failure)
})
