import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { runSelfTestGate, runSpellVerifySelfTest, scrubbedEnv } from '../src/cantrips/self-test-gate.ts'
import { main as spellMain } from '../bin/siso-spell.ts'
import { mkTmp } from './helpers.ts'
import { TODAY, quiet } from './spells-helpers.ts'

test('scrubbedEnv deletes NODE_TEST_CONTEXT while preserving other vars', () => {
  const env = scrubbedEnv({ NODE_TEST_CONTEXT: 'child-v8', SISO_KEEP: '1' })
  assert.equal('NODE_TEST_CONTEXT' in env, false)
  assert.equal(env['SISO_KEEP'], '1')
})

test('CANTRIP-01 passes on a real validator with valid + planted-defect fixtures and non-empty targets', () => {
  const dir = mkTmp('siso-stg-pass-')
  const fixtures = join(dir, 'fixtures')
  mkdirSync(fixtures)
  writeFileSync(join(fixtures, 'valid-ok.mjs'), 'export const x = 1\n')
  writeFileSync(join(fixtures, 'defect-syntax.mjs'), 'export const x = (\n')
  writeFileSync(join(dir, 'target-a.mjs'), 'export const a = 1\n')
  writeFileSync(join(dir, 'target-b.mjs'), 'export const b = 2\n')

  const rep = runSelfTestGate({
    validator: ['node', '--check'],
    fixturesDir: fixtures,
    targetGlob: 'target-*.mjs',
    cwd: dir,
  })
  assert.equal(rep.ok, true)
  assert.equal(rep.exitCode, 0)
  assert.equal(rep.selfTestPassed, true)
  assert.equal(rep.plantedDefectCaught, true)
  assert.equal(rep.scannedCount, 2)
  assert.ok(rep.wallMs >= 0 && rep.wallMs < performance.now())
  assert.equal(rep.tokens, 0)
  assert.equal(rep.costUsd, 0)
})

test('negative control 1: no-op validator (() => 0) fails closed with exit 1', () => {
  const dir = mkTmp('siso-stg-noop-')
  const fixtures = join(dir, 'fixtures')
  mkdirSync(fixtures)
  writeFileSync(join(dir, 'noop.mjs'), 'process.exit(0)\n')
  writeFileSync(join(fixtures, 'defect-broken.mjs'), 'broken (\n')
  writeFileSync(join(dir, 'target.mjs'), 'export const ok = 1\n')

  const rep = runSelfTestGate({
    validator: ['node', join(dir, 'noop.mjs')],
    fixturesDir: fixtures,
    targetGlob: 'target.mjs',
    cwd: dir,
  })
  assert.equal(rep.ok, false)
  assert.equal(rep.exitCode, 1)
  assert.equal(rep.selfTestPassed, false)
  assert.equal(rep.plantedDefectCaught, false)
})

test('negative control 2: unmatched glob (*.nevermatches) fails closed with exit 2 and scannedCount 0', () => {
  const dir = mkTmp('siso-stg-empty-')
  const fixtures = join(dir, 'fixtures')
  mkdirSync(fixtures)
  writeFileSync(join(fixtures, 'valid-ok.mjs'), 'export const x = 1\n')
  writeFileSync(join(fixtures, 'defect-bad.mjs'), 'export function (\n')

  const rep = runSelfTestGate({
    validator: ['node', '--check'],
    fixturesDir: fixtures,
    targetGlob: '*.nevermatches',
    cwd: dir,
  })
  assert.equal(rep.ok, false)
  assert.equal(rep.exitCode, 2)
  assert.equal(rep.scannedCount, 0)
})

test('negative control 3: broken nested node --test catches failure even when NODE_TEST_CONTEXT=child-v8 is set', () => {
  const dir = mkTmp('siso-stg-nested-')
  const fixtures = join(dir, 'fixtures')
  mkdirSync(fixtures)
  writeFileSync(join(fixtures, 'valid.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n")
  writeFileSync(join(fixtures, 'defect.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; test('fail', () => assert.equal(1, 2));\n")
  writeFileSync(join(dir, 'broken-target.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; test('target fail', () => assert.equal('a', 'b'));\n")

  // Run via CLI subprocess with NODE_TEST_CONTEXT=child-v8 explicitly injected!
  const res = spawnSync(
    'node',
    [join(ROOT, 'src/cantrips/self-test-gate.ts'), '--validator', 'node --test', '--fixtures', fixtures, '--target-glob', 'broken-target.test.mjs', '--cwd',
      dir],
    { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: 'child-v8' } },
  )
  assert.equal(res.status, 1)
  const out = JSON.parse(res.stdout)
  assert.equal(out.ok, false)
  assert.equal(out.exitCode, 1)
  assert.equal(out.selfTestPassed, true)
  assert.equal(out.plantedDefectCaught, true)
  assert.equal(out.scannedCount, 1)
  assert.equal(out.tokens, 0)
  assert.equal(out.costUsd, 0)
})

test('siso-spell verify --self-test runs planted-defect spell fixtures and fails closed on empty spells/', () => {
  const selfRep = runSpellVerifySelfTest(TODAY)
  assert.equal(selfRep.ok, true)
  assert.equal(selfRep.selfTestPassed, true)
  assert.equal(selfRep.plantedDefectCaught, true)
  assert.equal(selfRep.tokens, 0)

  // Real catalog passes verify --self-test --json
  const lines: string[] = []
  const log = console.log, err = console.error
  console.log = (...a: unknown[]) => lines.push(a.join(' '))
  console.error = () => {}
  let code = -1
  try { code = spellMain(['verify', ROOT, '--self-test', '--json', '--today', TODAY]) } finally { console.log = log; console.error = err }
  assert.equal(code, 0)
  const parsed = JSON.parse(lines.join('\n'))
  assert.equal(parsed.ok, true)
  assert.equal(parsed.selfTest.selfTestPassed, true)
  assert.equal(parsed.selfTest.plantedDefectCaught, true)
  assert.ok(parsed.selfTest.scannedCount > 0)

  // Empty spells/ directory fails closed with exit 2 under --self-test
  const emptyDir = mkTmp('siso-empty-spells-')
  mkdirSync(join(emptyDir, 'spells'))
  assert.equal(quiet(() => spellMain(['verify', emptyDir, '--self-test', '--today', TODAY])), 2)
})
