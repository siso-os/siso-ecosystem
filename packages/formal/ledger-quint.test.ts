// P18, the second spec: idempotency-ledger.qnt typechecks, its invariant holds along random simulation, every witness
// is reached, and every trace (witnesses and random) replays on the real IdempotencyLedger and RetryBudget. A planted
// double-apply (a ledger with no in-flight guard) diverges on the replay, so the spec is bound to the code, not beside it.
// V13 (re-audit #3): the spec bounds the ledger at MAX_KEYS and the replay drives a ledger exactly as small; a ledger that
// evicts a key still in flight (N21) answers "started" where the spec says "full", so the spec catches N21 as the DST does.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { mapBounded } from '../contract/contract.api.ts'
import type { Idempotent } from '../contract/reliability.api.ts'
import { findQuint, TMP_PREFIX } from '../../test-support/harness.ts'
import {
  LEDGER_BUDGET, LEDGER_MAIN, LEDGER_MAX_KEYS, LEDGER_SPEC, LEDGER_WITNESSES, readTrace, replayLedger, type ReplayLedger,
} from './ledger-trace-replay.ts'
import { quintAsync } from './release-trace-replay.ts'

const bin = findQuint()
const dir = mkdtempSync(join(tmpdir(), `${TMP_PREFIX}ledger-traces-`))
after(() => rmSync(dir, { recursive: true, force: true }))
const common = ['run', LEDGER_SPEC, `--main=${LEDGER_MAIN}`, '--seed=7', '--n-threads=1']
// Warm ~/.quint rust-evaluator once serially so parallel runs never race on cold HOME download, then fan out.
const typecheck = quintAsync(bin, ['typecheck', LEDGER_SPEC])
const warmup = quintAsync(bin, [...common, '--max-samples=1', '--max-steps=1'])
const witnesses = warmup.then(() => mapBounded(LEDGER_WITNESSES, availableParallelism(), async (w) => ({
  w, r: await quintAsync(bin, [...common, `--invariant=${w}`, '--max-samples=5000', '--max-steps=30', `--out-itf=${join(dir, `${w}.itf.json`)}`]),
})))
const random = warmup.then(() => quintAsync(bin, [...common, '--invariant=inv', '--max-samples=500', '--max-steps=30', '--n-traces=6',
  `--out-itf=${join(dir, 'random.{seq}.itf.json')}`]))

/** The planted bug: no in-flight guard, so a duplicate that lands while the first apply runs applies again. */
class NoRunningGuard implements ReplayLedger {
  readonly #done = new Map<string, number>()
  #running = 0
  get size(): number { return this.#done.size + this.#running }
  async run(key: string, _request: unknown, effect: () => Promise<number>): Promise<Idempotent<number>> {
    const seen = this.#done.get(key)
    if (seen !== undefined) return { kind: 'replayed', value: seen }
    // Bounded like the real ledger (oldest finished key out, else full): the only bug planted is the missing guard.
    if (this.size >= LEDGER_MAX_KEYS) {
      const oldest = this.#done.keys().next()
      if (oldest.done === true) return { kind: 'conflict', error: 'idempotency ledger full' }
      this.#done.delete(oldest.value)
    }
    this.#running += 1
    try { const value = await effect(); this.#done.set(key, value); return { kind: 'applied', value } } finally { this.#running -= 1 }
  }
}

/** N21, planted: a bounded ledger that makes room by forgetting the oldest key, finished or not. */
class EvictsRunning implements ReplayLedger {
  readonly #entries = new Map<string, { done: boolean; value: number }>()
  get size(): number { return this.#entries.size }
  async run(key: string, _request: unknown, effect: () => Promise<number>): Promise<Idempotent<number>> {
    const e = this.#entries.get(key)
    if (e?.done === true) return { kind: 'replayed', value: e.value }
    if (e !== undefined) return { kind: 'conflict', error: 'in flight' }
    if (this.#entries.size >= LEDGER_MAX_KEYS) this.#entries.delete(this.#entries.keys().next().value ?? '')
    const mine = { done: false, value: 0 }
    this.#entries.set(key, mine)
    try { mine.value = await effect(); mine.done = true; return { kind: 'applied', value: mine.value } } catch (err) {
      if (this.#entries.get(key) === mine) this.#entries.delete(key)
      throw err
    }
  }
}

test('ledger spec: its budget constants equal the replay\'s, it typechecks and `inv` holds along 500 random runs', async () => {
  const text = readFileSync(LEDGER_SPEC, 'utf8')
  const val = (name: string): number => Number(new RegExp(`pure val ${name} = (\\d+)`).exec(text)?.[1])
  const spec = { capacity: val('CAPACITY'), retryCost: val('RETRY_COST'), timeoutCost: val('TIMEOUT_COST'), successRefund: val('SUCCESS_REFUND') }
  assert.deepEqual(spec, LEDGER_BUDGET)
  assert.equal(val('MAX_KEYS'), LEDGER_MAX_KEYS)
  const [tc, r] = await Promise.all([typecheck, random])
  assert.equal(tc.status, 0, tc.out)
  assert.equal(r.status, 0, r.out)
})

test('ledger spec: every witness is reached, and every witness and random trace replays on the real ledger and budget', async () => {
  for (const { w, r } of await witnesses) assert.ok(r.status === 1 && /Invariant violated/.test(r.out), `${w} was not reached: ${r.out.slice(-400)}`)
  await random
  const files = [...LEDGER_WITNESSES.map((w) => `${w}.itf.json`), ...Array.from({ length: 6 }, (_, i) => `random.${i}.itf.json`)]
  for (const f of files) {
    const states = readTrace(join(dir, f))
    assert.ok(states.length >= 2, `${f} has steps`)
    assert.equal(await replayLedger(states), null, f)
  }
})

test('P18: a planted double-apply (no in-flight guard) diverges on the spec\'s replay: the conflict witness catches it', async () => {
  await witnesses
  const d = await replayLedger(readTrace(join(dir, 'wConflict.itf.json')), () => new NoRunningGuard())
  assert.ok(d !== null, 'the planted double-apply replayed clean')
  assert.match(d, /the spec says conflict 0, the code says started 0/)
})

test('V13 (N21): a ledger that evicts a key still in flight diverges on the spec\'s replay: the full witness catches it', async () => {
  await witnesses
  const d = await replayLedger(readTrace(join(dir, 'wFull.itf.json')), () => new EvictsRunning())
  assert.ok(d !== null, 'the planted in-flight eviction replayed clean')
  assert.match(d, /the spec says full 0, the code says started 0/)
})
