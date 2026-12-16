import assert from 'node:assert/strict'
import { test } from 'node:test'
import { must, parseCents, type MonotonicMs } from '../contract/index.ts'
import { newSession, stamp, violations, type CommandDraft } from './demo-session-core.ts'
import { blindSearch, guidedSearch, type SearchSpec } from './reach.ts'
import { KINDS } from './simulate.ts'
import { streakBug } from './swarm.test.ts'
import type { SeededRng } from './rng.ts'

const LENGTH = 24
const ROOMS = ['r0', 'r1', 'r2']
const draftAt = (rng: SeededRng, i: number): CommandDraft => {
  const kind = rng.pick(KINDS)
  const room = rng.pick(ROOMS)
  return kind === 'tip' ? { id: `c${i}`, room, kind, cents: must(parseCents(rng.int(1, 5000))) } : { id: `c${i}`, room, kind }
}

/** The pure core under a 16-tip streak bug, driven directly (no network): 24 commands per input. */
function spec(seed: number): SearchSpec<readonly CommandDraft[]> {
  const sut = streakBug(16)
  return {
    seed, budget: 20_000,
    random: (rng) => Array.from({ length: LENGTH }, (_, i) => draftAt(rng, i)),
    mutate: (input, rng) => {
      const i = rng.int(0, LENGTH - 1)
      const out = [...input]
      const prev = input[i - 1]
      out[i] = prev && rng.chance(0.5) ? { ...prev, id: `c${i}` } : draftAt(rng, i) // copy a neighbour or draw afresh
      return out
    },
    run: (input) => {
      let s = newSession(ROOMS)
      let streak = 0
      let longest = 0
      for (const [i, d] of input.entries()) {
        const r = sut(s, stamp(d, (i + 1) as MonotonicMs))
        s = r.session
        if (r.outcome === 'applied') streak = d.kind === 'tip' ? streak + 1 : 0
        longest = Math.max(longest, streak)
        if (violations(s).length) return { failed: true, signature: [`streak:${longest}`] }
      }
      return { failed: false, signature: [`streak:${longest}`] } // the one-line deepest-state signature
    },
  }
}

test('signature guidance climbs a 16-tip counter that blind random never reaches in the same 20,000 inputs', () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    const t0 = performance.now()
    const guided = guidedSearch(spec(seed))
    const guidedMs = performance.now() - t0
    const blind = blindSearch(spec(seed))
    assert.ok(guided.found, `seed ${seed}: guided search must find the streak bug`)
    assert.equal(blind.found, null, `seed ${seed}: blind random found it at input ${blind.inputs}`)
    assert.ok(guided.inputs < blind.inputs, `guided used ${guided.inputs} inputs`)
    assert.ok(blind.signatures < 16, `blind random's deepest streak stayed under 16 (saw ${blind.signatures} distinct values)`)
    console.log(`# reach seed ${seed}: guided found streak 16 in ${guided.inputs} inputs (${guidedMs.toFixed(0)} ms, corpus ${guided.corpus}); blind none in ${blind.inputs}`)
  }
})

test('the search is deterministic: one seed, one path, one counterexample', () => {
  const a = guidedSearch(spec(9))
  const b = guidedSearch(spec(9))
  assert.equal(a.inputs, b.inputs)
  assert.deepEqual(a.found, b.found)
})
