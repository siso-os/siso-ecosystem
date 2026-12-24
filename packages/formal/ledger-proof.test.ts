// SPDX-License-Identifier: MIT
// Catches: an IdempotencyLedger or RetryBudget that is not the proved one. ledger-core/ holds both in Rattle (room for two keys, any keys and
// any order of events): proved that no key is applied twice unless it was forgotten after it finished, that a key that runs is never
// forgotten, and that the budget stays between 0 and its capacity. Here the real code and the proved program answer the same 1,000 runs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { test } from 'node:test'
import { IdempotencyLedger, RetryBudget, type Idempotent } from '../contract/reliability.api.ts'

/** sha256 of the proved program's answers to `RUNS`. Where it runs (Linux x64) it is asked again; elsewhere the code is held to this. */
const PROVED = '210971b60acc6ebfad6e55e1e3a3124d8f00d2e624d6acd7ce640dea18aedc5c'
const PROGRAM = process.platform === 'linux' && process.arch === 'x64' ? join(import.meta.dirname, 'ledger-core', 'ledger-linux-x64') : null
const ROOM = 2, STEPS = 20, BUDGET = { capacity: 20, retryCost: 5, timeoutCost: 10, successRefund: 1 }
const [BEGIN, COMMIT, CRASH, ACQUIRE] = [0, 1, 2, 3], WORDS = ['started', 'conflict', 'full', 'replayed', 'applied', 'crashed', 'granted', 'denied', 'refunded', 'nothing runs']
type Word = 'started' | 'conflict' | 'full' | 'replayed' | 'applied' | 'crashed' | 'granted' | 'denied' | 'refunded' | 'nothing runs'
interface Ledger { run(key: string, request: unknown, effect: () => Promise<number>): Promise<Idempotent<number>>; readonly size: number }
type Make = (onEvict: (key: string) => void) => Ledger
const real: Make = (onEvict) => new IdempotencyLedger<number>({ maxKeys: ROOM, onEvict })

/** Each run: the key that is counted, then twenty steps of what happens and to which key, or for how many tokens. */
function runs(count: number, start: number): number[][] {
  let seed = start
  const next = (n: number): number => {
    seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0
    return ((seed ^ (seed >>> 13)) >>> 0) % n
  }
  const step = (): number[] => {
    const kind = [BEGIN, BEGIN, BEGIN, COMMIT, COMMIT, CRASH, ACQUIRE, 4][next(8)] ?? BEGIN
    return [kind, kind === ACQUIRE ? 5 + 5 * next(2) : kind === 4 ? 5 * next(3) : 1 + next(3)]
  }
  return Array.from({ length: count }, () => [1 + next(3), ...Array.from({ length: STEPS }, step).flat()])
}
const settled = async (): Promise<void> => { for (let i = 0; i < 8; i++) await Promise.resolve() }

/** One run on the code, written as the program writes it: the word, the value, the keys held, the counted key's applies and evictions, the tokens. */
async function answers(run: readonly number[], make: Make): Promise<number[]> {
  const counted = run[0] ?? 0, budget = new RetryBudget(BUDGET), out: number[] = []
  let evicted = 0, applied = 0, version = 0
  const ledger = make((key) => { evicted += key === String(counted) ? 1 : 0 })
  const open = new Map<number, { commit: (v: number) => void; crash: () => void; end: () => Promise<Idempotent<number> | null> }[]>()
  const begin = async (key: number): Promise<[Word, number]> => {
    let end: Idempotent<number> | null = null, hooks: { commit: (v: number) => void; crash: () => void } | null = null
    const effect = (): Promise<number> => new Promise((commit, reject) => { hooks = { commit, crash: () => { reject(new Error('before the commit')) } } })
    void ledger.run(String(key), { key }, effect).then((r) => { end = r }, () => {})
    await settled()
    if (hooks !== null) { open.set(key, [...open.get(key) ?? [], { ...(hooks as { commit: (v: number) => void; crash: () => void }), end: async () => { await settled(); return end } }]); return ['started', 0] }
    const said = end as Idempotent<number> | null
    if (said?.kind === 'replayed') return ['replayed', said.value]
    assert.equal(said?.kind, 'conflict')
    return [said?.kind === 'conflict' && said.error.includes('ledger full') ? 'full' : 'conflict', 0]
  }
  for (let i = 1; i < run.length; i += 2) {
    const kind = run[i] ?? 0, x = run[i + 1] ?? 0
    let said: [Word, number]
    if (kind === BEGIN) said = await begin(x)
    else if (kind === COMMIT || kind === CRASH) {
      const effect = open.get(x)?.shift()
      if (effect === undefined) said = ['nothing runs', 0]
      else if (kind === CRASH) { effect.crash(); assert.equal(await effect.end(), null); said = ['crashed', 0] }
      else {
        effect.commit(++version)
        applied += x === counted ? 1 : 0
        assert.deepEqual(await effect.end(), { kind: 'applied', value: version })
        said = ['applied', version]
      }
    } else if (kind === ACQUIRE) said = [budget.acquire(x === BUDGET.timeoutCost ? 'timeout' : 'error') === null ? 'denied' : 'granted', 0]
    else { budget.succeeded(x); said = ['refunded', 0] }
    out.push(WORDS.indexOf(said[0]), said[1], ledger.size, applied, evicted, budget.tokens)
  }
  return out
}
const RUNS = runs(1000, 20261224)
const all = async (make: Make, asked = RUNS): Promise<number[][]> => Promise.all(asked.map((r) => answers(r, make)))
const digest = (rows: readonly number[][]): string => createHash('sha256').update(Buffer.from(rows.flat())).digest('hex')
function proved(program: string, asked: readonly number[][]): number[][] {
  const { status, stdout } = spawnSync(program, [], { input: Buffer.from(asked.flat()), maxBuffer: 1 << 26 }), long = STEPS * 6
  assert.deepEqual([status, stdout.length], [0, asked.length * long])
  return asked.map((_, i) => [...stdout.subarray(i * long, (i + 1) * long)])
}

test('the ledger and the budget answer as the proved program does, and every answer is given', async () => {
  const got = await all(real), given = new Set(got.flatMap((r) => r.filter((_, i) => i % 6 === 0)))
  assert.deepEqual(WORDS.filter((_, i) => !given.has(i)), [])
  assert.ok(got.some((r) => r.some((x, i) => i % 6 === 4 && x > 1)), 'a key is forgotten more than once')
  if (PROGRAM !== null) {
    const more = runs(10_000, 5)
    for (const [asked, ours] of [[RUNS, got], [more, await all(real, more)]] as const) {
      const apart = proved(PROGRAM, asked).flatMap((p, i) => p.join() === ours[i]?.join() ? [] : [`${String(asked[i])}: proved ${p.join()}, code ${String(ours[i])}`])
      assert.deepEqual(apart.slice(0, 3), [])
    }
    assert.equal(digest(proved(PROGRAM, RUNS)), PROVED)
  }
  assert.equal(digest(got), PROVED)
})

/** P18 and V13 (N21) of the audits: no guard for a key that runs, and room made by forgetting the oldest key, finished or not. */
const planted = (fault: 'no guard' | 'evicts what runs'): Make => (onEvict) => {
  const held = new Map<string, number | null>()
  return {
    get size() { return held.size },
    async run(key, _request, effect) {
      const seen = held.get(key)
      if (typeof seen === 'number') return { kind: 'replayed', value: seen }
      if (seen === null && fault !== 'no guard') return { kind: 'conflict', error: 'in flight' }
      if (seen === undefined && held.size >= ROOM) {
        const old = [...held].find(([, v]) => v !== null || fault === 'evicts what runs')?.[0]
        if (old === undefined) return { kind: 'conflict', error: 'idempotency ledger full' }
        held.delete(old)
        onEvict(old)
      }
      held.set(key, null)
      try { const value = await effect(); held.set(key, value); return { kind: 'applied', value } } catch (e) { held.delete(key); throw e }
    },
  }
}
test('a ledger with no guard for a key that runs, and one that forgets such a key, are told apart from the proved program', async () => {
  for (const fault of ['no guard', 'evicts what runs'] as const) {
    const got = await Promise.allSettled(RUNS.slice(0, 200).map((r) => answers(r, planted(fault))))
    const right = await all(real, RUNS.slice(0, 200))
    assert.ok(got.some((g, i) => g.status === 'rejected' || g.value.join() !== right[i]?.join()), fault)
  }
})
