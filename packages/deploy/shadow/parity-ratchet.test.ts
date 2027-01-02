// parity-ratchet.test.ts: unit & planted-bug tests for monotonic parity ratchet ledger (`siso.parity-ratchet/1`).
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  checkBaseline,
  compareParities,
  countParities,
  formatParityReport,
  loadParityLedger,
  PARITY_RATCHET_SCHEMA,
  parityRatchetMain,
  parseParityLedger,
  type ParityLedger,
} from './parity-ratchet.ts'
import { main as shadowCliMain } from '../../../bin/siso-shadow-diff.ts'

function makeLedger(
  methods: Record<string, 'green' | 'red' | 'unprobed'>,
  extra: Partial<Omit<ParityLedger, 'schema' | 'methods'>> = {},
): ParityLedger {
  return {
    schema: PARITY_RATCHET_SCHEMA,
    commit: 'abc1234',
    surface: 'http-api',
    methods,
    directRed: 0,
    schemaCrashes: 0,
    ...extra,
  }
}

test('planted bug: green -> red regression fails closed', () => {
  const baseline = makeLedger({
    'GET /v1/items': 'green',
    'POST /v1/items': 'green',
    'DELETE /v1/items/:id': 'unprobed',
  })
  const current = makeLedger({
    'GET /v1/items': 'green',
    'POST /v1/items': 'red',
    'DELETE /v1/items/:id': 'unprobed',
  })
  const res = checkBaseline(baseline, current)
  assert.equal(res.ok, false)
  assert.equal(res.improved, false)
  assert.deepEqual(res.regressedToRed, ['POST /v1/items'])
  assert.ok(res.violations.some((v) => v.code === 'GREEN_TO_RED' && v.methodId === 'POST /v1/items'))
  assert.ok(res.violations.some((v) => v.code === 'RED_REGRESSION'))
  assert.ok(res.violations.some((v) => v.code === 'GREEN_DROP'))
  const text = formatParityReport(res, { label: 'ci' })
  assert.match(text, /GREEN_TO_RED/)
  assert.match(text, /POST \/v1\/items/)
})

test('planted bug: green -> unprobed regression fails closed', () => {
  const baseline = makeLedger({
    'GET /v1/orders': 'green',
    'POST /v1/orders': 'green',
  })
  const current = makeLedger({
    'GET /v1/orders': 'green',
    'POST /v1/orders': 'unprobed',
  })
  const res = checkBaseline(baseline, current)
  assert.equal(res.ok, false)
  assert.deepEqual(res.regressedToUnprobed, ['POST /v1/orders'])
  assert.ok(res.violations.some((v) => v.code === 'GREEN_TO_UNPROBED' && v.methodId === 'POST /v1/orders'))
  assert.ok(res.violations.some((v) => v.code === 'UNPROBED_GROWTH'))
  assert.ok(res.violations.some((v) => v.code === 'GREEN_DROP'))
})

test('planted bug: missing method without explicit retirement fails; explicit retirement with reason passes', () => {
  const baseline = makeLedger({
    'GET /v1/users': 'green',
    'POST /v1/users': 'green',
    'GET /v1/legacy': 'green',
  })

  // Missing without retirement -> FAIL!
  const missing = makeLedger({
    'GET /v1/users': 'green',
    'POST /v1/users': 'green',
  })
  const missingRes = checkBaseline(baseline, missing)
  assert.equal(missingRes.ok, false)
  assert.deepEqual(missingRes.missingMethods, ['GET /v1/legacy'])
  assert.ok(missingRes.violations.some((v) => v.code === 'MISSING_METHOD' && v.methodId === 'GET /v1/legacy'))

  // Empty retirement reason -> FAIL!
  const blankReason = makeLedger(
    { 'GET /v1/users': 'green', 'POST /v1/users': 'green' },
    { retired: { 'GET /v1/legacy': '   ' } },
  )
  const blankRes = checkBaseline(baseline, blankReason)
  assert.equal(blankRes.ok, false)
  assert.ok(blankRes.violations.some((v) => v.code === 'INVALID_RETIREMENT' && v.methodId === 'GET /v1/legacy'))

  // Explicit retirement with written reason -> PASS!
  const retired = makeLedger(
    { 'GET /v1/users': 'green', 'POST /v1/users': 'green' },
    { retired: { 'GET /v1/legacy': 'endpoint decommissioned after v2 cutover' } },
  )
  const retiredRes = checkBaseline(baseline, retired)
  assert.equal(retiredRes.ok, true, retiredRes.summary)
  assert.deepEqual(retiredRes.retiredMethods, ['GET /v1/legacy'])
  assert.deepEqual(retiredRes.missingMethods, [])
  assert.match(formatParityReport(retiredRes), /retired: GET \/v1\/legacy/)
})

test('red -> green and unprobed -> green progressions pass cleanly as improvements', () => {
  const prev = makeLedger({
    'GET /v1/a': 'green',
    'POST /v1/b': 'red',
    'PUT /v1/c': 'unprobed',
  })
  const next = makeLedger({
    'GET /v1/a': 'green',
    'POST /v1/b': 'green',
    'PUT /v1/c': 'green',
    'GET /v1/d': 'green',
  })
  const res = compareParities(prev, next)
  assert.equal(res.ok, true, res.summary)
  assert.equal(res.improved, true)
  assert.deepEqual(res.healedRedMethods, ['POST /v1/b'])
  assert.deepEqual(res.newlyProbedMethods, ['PUT /v1/c'])
  assert.deepEqual(res.addedMethods, ['GET /v1/d'])
  assert.equal(res.deltas.green, 3)
  assert.equal(res.deltas.red, -1)
  assert.equal(res.deltas.unprobed, -1)
  const report = formatParityReport(res)
  assert.match(report, /GREEN \(improved\)/)
  assert.match(report, /healed \(red -> green\): POST \/v1\/b/)
  assert.match(report, /newly probed: PUT \/v1\/c/)
  assert.match(report, /added: GET \/v1\/d/)
})

test('planted bug: schema/Zod crashes, directRed increases, and vacuous/malformed ledgers fail closed', () => {
  const base = makeLedger({ 'GET /v1/health': 'green' })

  // Zod / schema crash fails closed even when all endpoints are green.
  const crashRes = checkBaseline(base, makeLedger({ 'GET /v1/health': 'green' }, { schemaCrashes: 1 }))
  assert.equal(crashRes.ok, false)
  assert.ok(crashRes.violations.some((v) => v.code === 'SCHEMA_CRASH'))

  // Direct red route increase fails closed.
  const directRes = checkBaseline(base, makeLedger({ 'GET /v1/health': 'green' }, { directRed: 1 }))
  assert.equal(directRes.ok, false)
  assert.ok(directRes.violations.some((v) => v.code === 'DIRECT_RED_REGRESSION'))

  // Adding a brand-new red or unprobed endpoint fails closed.
  const newRed = checkBaseline(base, makeLedger({ 'GET /v1/health': 'green', 'POST /v1/new': 'red' }))
  assert.equal(newRed.ok, false)
  assert.ok(newRed.violations.some((v) => v.code === 'RED_REGRESSION'))
  assert.deepEqual(newRed.newRedMethods, ['POST /v1/new'])

  // Malformed or vacuous ledgers throw on parse.
  assert.throws(() => parseParityLedger({ schema: 'wrong/1', methods: { a: 'green' } }), /schema/)
  assert.throws(() => parseParityLedger({ schema: PARITY_RATCHET_SCHEMA, methods: {} }), /vacuous/)
  assert.throws(() => parseParityLedger({ schema: PARITY_RATCHET_SCHEMA, methods: { a: 'yellow' } }), /invalid status/)
  assert.throws(
    () => parseParityLedger({ schema: PARITY_RATCHET_SCHEMA, methods: { a: 'green' }, counts: { green: 2 } }),
    /disagrees/,
  )
  assert.equal(countParities(base).total, 1)
})

test('parityRatchetMain CLI and bin/siso-shadow-diff.ts ratchet wiring work end-to-end', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-parity-ratchet-'))
  try {
    const baseFile = join(dir, 'baseline.json')
    const greenFile = join(dir, 'current-green.json')
    const redFile = join(dir, 'current-red.json')
    writeFileSync(baseFile, JSON.stringify(makeLedger({ 'GET /a': 'green', 'POST /b': 'red' })))
    writeFileSync(greenFile, JSON.stringify(makeLedger({ 'GET /a': 'green', 'POST /b': 'green' })))
    writeFileSync(redFile, JSON.stringify(makeLedger({ 'GET /a': 'red', 'POST /b': 'red' })))

    assert.equal(loadParityLedger(baseFile).schema, PARITY_RATCHET_SCHEMA)

    let out = ''
    const capture = (s: string) => { out += s }
    assert.equal(parityRatchetMain(['--check-baseline', baseFile], capture), 0)
    assert.match(out, /GREEN/)

    out = ''
    assert.equal(parityRatchetMain(['--report', greenFile, '--baseline', baseFile], capture), 0)
    assert.match(out, /GREEN \(improved\)/)

    out = ''
    assert.equal(parityRatchetMain(['--report', redFile, '--baseline', baseFile, '--json'], capture), 1)
    assert.match(out, /GREEN_TO_RED/)

    out = ''
    assert.equal(parityRatchetMain(['--compare', baseFile, greenFile], capture), 0)
    assert.equal(parityRatchetMain(['--unknown'], capture), 2)

    // Wired through bin/siso-shadow-diff.ts ratchet subcommand.
    assert.equal(shadowCliMain(['ratchet', '--check-baseline', baseFile]), 0)
    assert.equal(shadowCliMain(['--parity-ratchet', '--report', redFile, '--baseline', baseFile]), 1)
    assert.equal(shadowCliMain(['ratchet', '--compare', baseFile, greenFile]), 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
