// rewrite.strangler-seam-first: a big-bang rewrite is red, an expired or ownerless override is red, a strangler seam with
// a wired parity check (or a valid 14-day override) is green.
//   TZ=UTC node --test packages/rewrite-gates/strangler-seam-first.test.ts
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { checkStranglerSeamAt, evaluateStranglerSeam, main } from './strangler-seam-first.ts'
import type { StranglerInput } from './strangler-seam-first.ts'
import { codes, tempTree } from './test-util.ts'

const TODAY = '2026-12-11'
const SEAMED = {
  id: 'billing-v2', legacy: 'src/billing', replacement: 'src/billing-next', strategy: 'strangler',
  seam: { kind: 'router', path: 'src/billing/seam.ts' }, parity: { kind: 'differential', check: 'test/billing-parity.test.ts' },
}
const BIG_BANG = { id: 'billing-v2', legacy: 'src/billing', replacement: 'src/billing-next', strategy: 'big-bang' }
const OVERRIDE = { rewrite: 'billing-v2', reason: 'legacy vendor API shuts down on the 20th', owner: 'payments-lead', expiresAt: '2026-12-20',
  exitGate: 'npm run parity:billing' }
const FILES = new Set(['src/billing/seam.ts', 'test/billing-parity.test.ts'])

const input = (rewrites: readonly unknown[], overrides: readonly unknown[] | null = null, over: Partial<StranglerInput> = {}): StranglerInput => ({
  manifest: { schema: 'siso.rewrite/1', rewrites },
  override: overrides === null ? null : { schema: 'siso.rewrite-override/1', overrides },
  exists: (rel) => FILES.has(rel), runners: 'node --test test/billing-parity.test.ts', today: TODAY, ...over,
})

describe('rewrite.strangler-seam-first', () => {
  test('green: a strangler seam with a live, wired differential parity check', () => {
    const r = evaluateStranglerSeam(input([SEAMED]))
    assert.deepEqual([r.ok, codes(r), r.stats], [true, [], { rewrites: 1, overrides: 0, seamed: 1 }])
  })

  test('red: a big-bang rewrite with no seam and no parity harness', () => {
    const r = evaluateStranglerSeam(input([BIG_BANG]))
    assert.equal(r.ok, false)
    assert.deepEqual(codes(r), ['rewrite/big-bang', 'rewrite/no-parity', 'rewrite/no-seam'])
    assert.ok(r.findings.every((f) => f.severity === 'hard'))
  })

  test('red: a seam whose file is gone, and a parity check that no runner runs', () => {
    const r = evaluateStranglerSeam(input([SEAMED], null, { exists: (rel) => rel === 'test/billing-parity.test.ts', runners: 'npm test' }))
    assert.deepEqual(codes(r), ['rewrite/no-seam', 'rewrite/parity-not-wired'])
  })

  test('green: a valid override (reason, owner, exitGate, <= 14 days) turns the big-bang findings soft', () => {
    const r = evaluateStranglerSeam(input([BIG_BANG], [OVERRIDE]))
    assert.equal(r.ok, true)
    assert.ok(r.findings.length > 0 && r.findings.every((f) => f.severity === 'soft'), 'the risk stays visible, as a warning')
    assert.equal(r.stats['overrides'], 1)
  })

  test('red: an expired override, a missing owner, a blank reason, no exitGate and a 30-day window are each refused', () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ ...OVERRIDE, expiresAt: '2026-12-10' }, 'override/expired'],
      [{ ...OVERRIDE, owner: '  ' }, 'override/no-owner'],
      [{ ...OVERRIDE, reason: '   ' }, 'override/short-reason'],
      [{ ...OVERRIDE, reason: 'because' }, 'override/short-reason'],
      [{ ...OVERRIDE, exitGate: '' }, 'override/no-exit-gate'],
      [{ ...OVERRIDE, expiresAt: '2027-01-10' }, 'override/too-long'],
      [{ ...OVERRIDE, expiresAt: '2026-02-30' }, 'override/bad-date'],
      [{ ...OVERRIDE, rewrite: 'search-v3' }, 'override/unknown-rewrite'],
    ]
    for (const [o, code] of cases) {
      const r = evaluateStranglerSeam(input([BIG_BANG], [o]))
      assert.equal(r.ok, false, code)
      assert.ok(codes(r).includes(code), `${code}: ${codes(r).join(', ')}`)
      assert.ok(codes(r).includes('rewrite/big-bang'), 'a refused override leaves the big-bang finding hard')
    }
  })

  test('vacuity: an empty manifest, a wrong schema and an empty override file are hard; no manifest at all checks 0 rewrites', () => {
    assert.deepEqual(codes(evaluateStranglerSeam(input([]))), ['rewrite/empty-manifest'])
    assert.deepEqual(codes(evaluateStranglerSeam({ ...input([SEAMED]), manifest: { rewrites: [SEAMED] } })), ['rewrite/bad-schema'])
    assert.deepEqual(codes(evaluateStranglerSeam(input([SEAMED], []))), ['override/empty'])
    const none = evaluateStranglerSeam({ ...input([]), manifest: null })
    assert.deepEqual([none.ok, none.stats['rewrites']], [true, 0])
  })

  test('disk + CLI: big-bang repo exits 1, the seamed twin exits 0, bad JSON or a bad date exits 2', (t) => {
    const seamTree = {
      'src/billing/seam.ts': 'export {}\n', 'test/billing-parity.test.ts': 'export {}\n',
      'package.json': JSON.stringify({ scripts: { parity: 'node --test test/billing-parity.test.ts' } }),
    }
    const red = tempTree({ ...seamTree, 'rewrite.json': JSON.stringify({ schema: 'siso.rewrite/1', rewrites: [BIG_BANG] }) })
    const green = tempTree({ ...seamTree, 'rewrite.json': JSON.stringify({ schema: 'siso.rewrite/1', rewrites: [SEAMED] }) })
    const broken = tempTree({ 'rewrite.json': '{ nope' })
    t.after(() => { red.cleanup(); green.cleanup(); broken.cleanup() })
    const out: string[] = []
    const io = { out: (s: string): void => { out.push(s) }, err: (s: string): void => { out.push(s) } }
    assert.equal(main(['--repo', red.dir, '--today', TODAY], io), 1)
    assert.equal(main(['--repo', green.dir, '--today', TODAY], io), 0)
    assert.equal(checkStranglerSeamAt(green.dir, TODAY).stats['seamed'], 1)
    assert.equal(main(['--repo', broken.dir, '--today', TODAY], io), 2)
    assert.equal(main(['--repo', green.dir, '--today', '2026-13-01'], io), 2)
    assert.equal(main(['--bogus'], io), 2)
    assert.match(out.join('\n'), /FAIL rewrite\.strangler-seam-first .*\n {2}HARD rewrite\/big-bang billing-v2/)
  })
})
