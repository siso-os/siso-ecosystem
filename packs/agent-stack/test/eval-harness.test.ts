import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import {
  EVAL_ABLATION_SCHEMA,
  buildArmPrompt,
  gradeSandbox,
  loadEvalSuite,
  materializeSandbox,
  runAblation,
  runPlantedBugCheck,
  verifyEvalSuite,
} from '../src/eval-harness.ts'
import { buildLeaderboard, loadPromptsCatalog, readReceipts } from '../src/prompt-os.ts'
import { mkTmp } from './helpers.ts'
import { must } from '../src/must.ts'

const CLI = join(import.meta.dirname, '../bin', 'siso-eval.ts')
const runCli = (args: string[], extraEnv: Record<string, string> = {}) =>
  spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, ...extraEnv } })

test('shipped 30-day fleet-failure eval suite verifies with 10 fixtures, 10/10 planted-bug checks, 0 leaks/slop/blind-leaks', () => {
  const rep = verifyEvalSuite(ROOT)
  assert.deepEqual(rep.findings, [])
  assert.equal(rep.ok, true)
  assert.equal(rep.fixtures, 10)
  assert.equal(rep.plantedVerified, 10)
})

test('every shipped eval fixture fails on plantedBug and passes on goodCandidate (poteto-mode non-vacuity)', () => {
  const suite = loadEvalSuite(ROOT)
  assert.equal(suite.fixtures.length, 10)
  for (const fx of suite.fixtures) {
    const res = runPlantedBugCheck(fx)
    assert.equal(res.plantedBugFailed, true, `${fx.id}: plantedBug passed vacuously`)
    assert.equal(res.goodCandidatePassed, true, `${fx.id}: goodCandidate failed (${res.detail})`)
    assert.equal(res.ok, true)
  }
})

test('planted defects (secret leak, slop claim, blinded-eval leak word, vacuous check) fail verifyEvalSuite', () => {
  const tmp = mkTmp('siso-eval-defect-')
  cpSync(join(ROOT, 'prompts'), join(tmp, 'prompts'), { recursive: true })
  cpSync(join(ROOT, 'evals'), join(tmp, 'evals'), { recursive: true })
  const p = join(tmp, 'evals', 'fleet-failure-evals.json')
  const doc = JSON.parse(readFileSync(p, 'utf8'))
  const syntheticSecret = ['sk', 'ant', 'x'.repeat(28)].join('-')
  doc.fixtures[0].taskPrompt += ` benchmark check with 100x revolutionary gain and ${syntheticSecret}`
  // Make fixture 1 vacuous: plantedBug identical to goodCandidate
  doc.fixtures[1].plantedBug = doc.fixtures[1].goodCandidate
  writeFileSync(p, JSON.stringify(doc, null, 2))

  const rep = verifyEvalSuite(tmp)
  assert.equal(rep.ok, false)
  const codes = new Set(rep.findings.map((f) => f.code))
  assert.ok(codes.has('LEAK'))
  assert.ok(codes.has('BS_UNSOURCED-MULTIPLIER'))
  assert.ok(codes.has('BLIND_LEAK'))
  assert.ok(codes.has('VACUOUS_CHECK'))
})

test('buildArmPrompt builds bare control, composed Prompts OS brief, and harris-p10 token-budgeted brief', () => {
  const catalog = loadPromptsCatalog(ROOT)
  const fx = must(loadEvalSuite(ROOT).byId.get('eval-08-token-budget-pacing'))
  const bare = buildArmPrompt(catalog, fx, 'bare')
  assert.equal(bare.missionId, null)
  assert.deepEqual(bare.brickIds, [])
  assert.ok(!bare.prompt.includes('Super-Task Brief'))

  const comp = buildArmPrompt(catalog, fx, 'composed')
  assert.equal(comp.missionId, 'siso-harness-eval-ratchet')
  assert.match(comp.prompt, /Super-Task Brief/)

  const bud = buildArmPrompt(catalog, fx, 'budgeted', 8500)
  assert.match(bud.prompt, /\[Budget\] Tokens remaining: 8500/)
  assert.ok(bud.brickIds.includes('gate-token-budget-awareness'))
})

test('runAblation runs bare vs composed vs budgeted arms, computes deltas, and promotes proven receipts (siso how 13)', () => {
  const stateDir = mkTmp('siso-ablate-state-')
  const rep = runAblation({
    root: ROOT,
    fixtureIds: ['eval-01-capacity-admission-gate', 'eval-03-vacuous-check-exit-zero', 'eval-08-token-budget-pacing'],
    arms: ['bare', 'composed', 'budgeted'],
    tokenBudget: 9000,
    recordReceipts: true,
    stateDir,
    runner: ({ fixture, arm }) => {
      if (arm === 'bare') return { targetContent: fixture.plantedBug, outputTokens: 240 }
      if (arm === 'composed') {
        const pass = fixture.id !== 'eval-08-token-budget-pacing'
        return { targetContent: pass ? fixture.goodCandidate : fixture.plantedBug, outputTokens: 190 }
      }
      return { targetContent: fixture.goodCandidate, outputTokens: 110 }
    },
  })

  assert.equal(rep.schema, EVAL_ABLATION_SCHEMA)
  const bare = must(rep.arms.find((a) => a.arm === 'bare'))
  const comp = must(rep.arms.find((a) => a.arm === 'composed'))
  const bud = must(rep.arms.find((a) => a.arm === 'budgeted'))
  assert.equal(bare.passRate, 0)
  assert.equal(comp.passRate, 0.667)
  assert.equal(bud.passRate, 1)
  assert.equal(bud.deltaPassRateVsBare, 1)
  assert.ok(bud.avgOutputTokens < bare.avgOutputTokens)
  assert.ok(rep.receiptsRecorded >= 3)

  const receipts = readReceipts({ stateDir })
  assert.equal(receipts.length, rep.receiptsRecorded)
  assert.ok(receipts.every((r) => r.baselineCompared === true))
  const lb = buildLeaderboard(loadPromptsCatalog(ROOT), receipts)
  const row = must(lb.missions.find((m) => m.id === 'siso-harness-eval-ratchet'))
  assert.equal(row.status, 'proven')
})

test('siso-eval CLI passes --schema, --self-test, list, verify, planted-check, export-sandbox, and grade', () => {
  assert.equal(JSON.parse(runCli(['--schema']).stdout).abi, 'siso.cast-abi/1')
  const st = runCli(['--self-test'])
  assert.equal(st.status, 0, st.stderr)
  assert.equal(JSON.parse(st.stdout).ok, true)

  const ver = runCli(['verify', '--json'])
  assert.equal(ver.status, 0, ver.stderr)
  assert.equal(JSON.parse(ver.stdout).fixtures, 10)

  const pc = runCli(['planted-check', '--id', 'eval-02-dirty-checkout-lease', '--json'])
  assert.equal(pc.status, 0, pc.stderr)
  assert.equal(JSON.parse(pc.stdout).ok, true)

  const outDir = mkTmp('siso-eval-export-')
  const exp = runCli(['export-sandbox', 'eval-08-token-budget-pacing', '--out', outDir, '--arm', 'budgeted', '--token-budget', '6000'])
  assert.equal(exp.status, 0, exp.stderr)
  const expJson = JSON.parse(exp.stdout)
  assert.equal(existsSync(expJson.sandboxDir), true)
  assert.match(readFileSync(expJson.promptPath, 'utf8'), /Tokens remaining: 6000/)

  // Fresh unpatched sandbox must fail grade; applying goodCandidate passes grade
  const failGrade = runCli(['grade', 'eval-08-token-budget-pacing', '--dir', expJson.sandboxDir])
  assert.equal(failGrade.status, 1)
  const fx = must(loadEvalSuite(ROOT).byId.get('eval-08-token-budget-pacing'))
  writeFileSync(join(expJson.sandboxDir, fx.targetFile), fx.goodCandidate, 'utf8')
  const passGrade = runCli(['grade', 'eval-08-token-budget-pacing', '--dir', expJson.sandboxDir])
  assert.equal(passGrade.status, 0, passGrade.stderr)
  assert.equal(JSON.parse(passGrade.stdout).passed, true)

  // Materialize & grade API direct smoke check
  const directDir = materializeSandbox(fx, mkTmp('siso-eval-direct-'))
  assert.equal(gradeSandbox(fx, directDir).passed, false)
})
