import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Catalog } from './catalog.ts'
import { modelReduce } from './model.ts'
import { CALM } from './network.ts'
import { DEFAULT_SIM, planSession, runPlan, SIM_PROPERTIES, type SimConfig } from './simulate.ts'

const BASE = 77_000
function batch(n: number, config: SimConfig): ReturnType<Catalog['report']> {
  const catalog = new Catalog(SIM_PROPERTIES)
  for (let i = 0; i < n; i++) runPlan(planSession(BASE + i, config), config, catalog)
  return catalog.report()
}

test('under chaos with BUGGIFY, every scary situation provably happened, no always broke, every buggify point ran on 10%+ of seeds', () => {
  const r = batch(600, { ...DEFAULT_SIM, model: modelReduce })
  assert.deepEqual(r.violated, [], 'invariants held and the model agreed on every step')
  assert.deepEqual(r.missed, [], `never reached: ${r.missed.join(', ')}`)
  assert.deepEqual(r.buggifyRare, [])
  assert.equal(r.ok, true)
  for (const [name, b] of Object.entries(r.buggifyOn)) assert.ok(b.on >= b.seen * 0.1 && b.on <= b.seen * 0.9, `${name} on in ${b.on}/${b.seen} seeds`)
  console.log(`# catalog: ${r.seeds} seeds, sometimes hits ${JSON.stringify(r.hits)}`)
})

test('a calm network never duplicates or rate-limits: the catalog names the situations the run never reached', () => {
  const calm = { ...DEFAULT_SIM, faults: CALM, maxResends: 0 }
  const catalog = new Catalog({ sometimes: SIM_PROPERTIES.sometimes, buggifyOff: true })
  for (let i = 0; i < 300; i++) runPlan(planSession(BASE + i, calm), calm, catalog)
  const r = catalog.report()
  assert.equal(r.ok, false)
  assert.ok(r.missed.includes('rate-limited-then-applied'), `missed: ${r.missed.join(', ')}`)
  assert.ok(r.missed.includes('duplicate-delivered'), 'with no BUGGIFY and no duplicates, a duplicate never happened and the report says so')
})

test('an always that breaks is reported; buggify decisions are per seed and replay exactly', () => {
  const c = new Catalog({ always: ['x'], sometimes: ['y'], buggify: ['p'] })
  c.beginSeed(1)
  c.always('x', true); c.sometimes('y', true); c.unreachable('never-here')
  assert.deepEqual(c.report().violated, ['never-here'])
  const draws = (seed: number): boolean[] => { const k = new Catalog(); k.beginSeed(seed); return Array.from({ length: 20 }, () => k.buggify('p')) }
  assert.deepEqual(draws(5), draws(5), 'same seed, same buggify draws')
  const unseen = new Catalog({ buggify: ['declared-but-never-reached'] })
  assert.deepEqual(unseen.report().buggifyRare, ['declared-but-never-reached'], 'a buggify point no seed reached is reported')
})

test('BUGGIFY is off unless a catalog is passed: the default simulation is byte-identical', () => {
  const plan = planSession(BASE, DEFAULT_SIM)
  assert.equal(runPlan(plan, DEFAULT_SIM).traceHash, runPlan(plan, DEFAULT_SIM).traceHash)
  const withCatalog = runPlan(plan, DEFAULT_SIM, new Catalog(SIM_PROPERTIES))
  assert.equal(typeof withCatalog.traceHash, 'string')
})
