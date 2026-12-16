// The differential oracle earns its place on planted mutants of the real core: each one is a one-token edit of
// demo-session-core.ts, loaded as its own module, then hunted by the bounded-exhaustive pass under both oracles.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { makeTmp } from '../../test-support/support.ts'
import { reduce, type Reducer } from './demo-session-core.ts'
import { ALPHABET, exhaustive } from './exhaustive.ts'
import { modelReduce } from './model.ts'

const CORE = join(import.meta.dirname, 'demo-session-core.ts')
const CONTRACT = pathToFileURL(join(import.meta.dirname, '..', 'contract')).href

/** One-token edits, each a real bug. Comments name the class; the invariants see only the first four. */
const MUTANTS: readonly [string, string, string][] = [
  ['private-allows-go-live', "      if (anyPrivate) return 'go-live: a private show is running';\n", ''],
  ['private-keeps-others-live', "mode: r.id === room.id ? 'private' : 'off-air'", "mode: r.id === room.id ? 'private' : r.mode"],
  ['tip-skips-total', 'total: addCents(s.total, c.cents),', 'total: s.total,'],
  ['tip-skips-earned', 'earned: addCents(r.earned, c.cents)', 'earned: r.earned'],
  ['dedup-off', 'if (s.seen.has(c.id))', 'if (s.seen.has(`${c.id}!`))'],
  ['seen-never-grows', 'const seen = new Set(s.seen).add(c.id);', 'const seen = new Set(s.seen);'],
  ['tip-while-off-air', "if (room.mode === 'off-air') return `tip:", "if (room.mode === 'private') return `tip:"],
  ['go-live-while-live', "if (room.mode !== 'off-air') return `go-live:", "if (room.mode === 'private') return `go-live:"],
  ['private-from-off-air', "if (room.mode !== 'live') return `start-private:", "if (room.mode === 'private') return `start-private:"],
  ['end-private-from-live', "if (room.mode !== 'private') return `end-private:", "if (room.mode === 'off-air') return `end-private:"],
  ['unknown-room-not-remembered', 'return { session: { ...s, seen, lastAt }, outcome: \'rejected\', reason: `unknown room', 'return { session: { ...s, lastAt }, outcome: \'rejected\', reason: `unknown room'],
  ['off-air-twice-applied', "if (room.mode === 'off-air') return `go-off-air:", "if (room.mode === 'private') return `go-off-air:"],
]

async function load(dir: string, name: string, search: string, replace: string): Promise<Reducer> {
  const src = readFileSync(CORE, 'utf8')
  assert.equal(src.split(search).length, 2, `${name}: the search text occurs exactly once`)
  const file = join(dir, `core-${name}.ts`)
  writeFileSync(file, src.replace(search, replace).replaceAll("'../contract/", `'${CONTRACT}/`))
  const mod = (await import(pathToFileURL(file).href)) as { reduce: Reducer }
  return mod.reduce
}

test('the real core agrees with the reference model on every sequence to depth 5 (161,050 steps), and the invariants hold', () => {
  const t0 = performance.now()
  const model = exhaustive(reduce, { depth: 5, oracle: 'model' })
  const ms = performance.now() - t0
  assert.equal(model.counterexample, null, JSON.stringify(model.counterexample))
  assert.equal(model.steps, 161_050, '10 first steps (no resend yet), then 11 actions each: 10 x (1 + 11 + ... + 11^4)')
  assert.equal(exhaustive(reduce, { depth: 5, oracle: 'invariants' }).counterexample, null)
  assert.equal(exhaustive(modelReduce, { depth: 4, oracle: 'invariants' }).counterexample, null, 'the model itself keeps the invariants')
  console.log(`# exhaustive depth 5: ${model.steps} differential steps in ${ms.toFixed(0)} ms (${Math.round(model.steps / (ms / 1000))} steps/s)`)
})

test('differential oracle kills every planted mutant; the invariants alone kill only the ones that break a ledger or a mode rule', async (t) => {
  const dir = makeTmp(t, 'dst-mutants')
  const byModel: string[] = []
  const byInvariants: string[] = []
  const shortest: number[] = []
  for (const [name, search, replace] of MUTANTS) {
    const sut = await load(dir, name, search, replace)
    const m = exhaustive(sut, { depth: 5, oracle: 'model' })
    if (m.counterexample) { byModel.push(name); shortest.push(m.counterexample.actions.length) }
    if (exhaustive(sut, { depth: 4, oracle: 'invariants' }).counterexample) byInvariants.push(name)
  }
  assert.deepEqual(byModel, MUTANTS.map(([n]) => n), 'the differential oracle kills all of them')
  assert.deepEqual(byInvariants, ['private-allows-go-live', 'private-keeps-others-live', 'tip-skips-total', 'tip-skips-earned'])
  assert.ok(Math.max(...shortest) <= 3, `every counterexample is 3 steps or shorter (got ${shortest.join(',')})`)
  console.log(`# differential oracle: ${byModel.length}/${MUTANTS.length} mutants killed; invariants alone: ${byInvariants.length}/${MUTANTS.length}`)
})

test('a counterexample is the shortest sequence and names what diverged', async (t) => {
  const sut = await load(makeTmp(t, 'dst-cx'), 'dedup', 'if (s.seen.has(c.id))', 'if (s.seen.has(`${c.id}!`))')
  const cx = exhaustive(sut, { depth: 5, oracle: 'model' }).counterexample
  assert.deepEqual(cx?.actions, ['go-live r0', 'resend'])
  assert.match(cx?.why ?? '', /outcome rejected, model says duplicate/)
  assert.equal(ALPHABET.length, 11)
})
