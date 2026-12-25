// The eval-receipt gate, asserted error by error.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { verifyEvalReceipt, verifySkillDelta } from '../src/familiar-receipt.ts'
import { must } from '../src/must.ts'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const skill = 'x'.repeat(10)
type Json = ReturnType<typeof JSON.parse>
const receipt = (): Json => ({
  schema: 'siso.eval-receipt/1', planSha256: 'a'.repeat(64), skillSha256: sha(skill), authorVendor: 'openai', judgeVendor: 'anthropic', k: 2,
  trials: [
    { trialId: 't1', arm: 'treatment', passed: true, checksPassed: 2, checksTotal: 2 },
    { trialId: 't2', arm: 'treatment', passed: true, checksPassed: 1, checksTotal: 1 },
    { trialId: 'c1', arm: 'control', passed: false, checksPassed: 0, checksTotal: 2 },
  ],
  judgeVerdicts: [{ trialId: 't1', rubricPassed: true, winner: 'treatment' }, { trialId: 't2', rubricPassed: true, winner: 'tie' }],
  passRate: 1, passK: true,
})

const verify = (edit: (r: Json) => void, opts?: { requireBestOfN?: boolean }) => {
  const r = receipt()
  edit(r)
  const res = verifyEvalReceipt(r, Buffer.from(skill), opts)
  assert.equal(res.ok, res.errors.length === 0)
  return res.errors
}

const fail = (r: Json, i: number) => { r.trials[i].passed = false; r.trials[i].checksPassed = 0 }
const win = (r: Json, i: number) => { r.trials[i].passed = true; r.trials[i].checksPassed = r.trials[i].checksTotal }

test('a sound receipt passes and a non-object is refused', () => {
  assert.deepEqual(verify(() => {}), [])
  for (const raw of [null, 'x', []]) assert.deepEqual(verifyEvalReceipt(raw, Buffer.from(skill)), { ok: false, errors: ['receipt must be a JSON object'] })
})

test('header fields are each checked with their own message', () => {
  assert.deepEqual(verify((r) => { r.schema = 'x' }), ['schema must be "siso.eval-receipt/1"'])
  for (const v of [undefined, '', 'z'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), '0'.repeat(64), 5]) {
    assert.deepEqual(verify((r) => { r.planSha256 = v }), ['planSha256 must be non-zero 64-hex'])
    assert.deepEqual(verify((r) => { r.skillSha256 = v }), ['skillSha256 must be non-zero 64-hex'])
  }
  assert.deepEqual(verify((r) => { r.skillSha256 = 'b'.repeat(64) }), [`skillSha256 ${'b'.repeat(12)} does not match file ${sha(skill).slice(0, 12)}`])
  for (const k of ['authorVendor', 'judgeVendor']) {
    assert.deepEqual(verify((r) => { r[k] = ' ' }), ['authorVendor and judgeVendor are required'])
  }
  assert.deepEqual(verify((r) => { r.judgeVendor = 'gpt' }),
    ['SAME_VENDOR_JUDGE: author "openai" (openai) and judge "gpt" (openai) share one vendor family'])
  for (const k of [1, 2.5]) assert.deepEqual(verify((r) => { r.k = k }).filter((e) => e.startsWith('k ')), ['k must be an integer >= 2'])
  assert.deepEqual(verify((r) => { r.k = '2' }), ['k must be an integer >= 2'])
  assert.deepEqual(verify((r) => { r.k = 3 }), ['need at least k=3 treatment trials, got 2'])
})

test('trial and verdict rows are validated one by one', () => {
  assert.deepEqual(verify((r) => { r.trials = 'x'; r.judgeVerdicts = 'y' }), [
    'trials array is required', 'judgeVerdicts array is required', 'need at least k=2 treatment trials, got 0', 'at least one control arm trial is required',
  ])
  for (const row of [null, {}, { trialId: '', arm: 'control', passed: true }, { trialId: 'z', arm: 'x', passed: true }, { trialId: 'z', arm: 'control',
    passed: 'y' }]) {
    assert.deepEqual(verify((r) => { r.trials.push(row) }), ['invalid trial row'])
  }
  const bad = 'trial z requires checksTotal > 0 and 0 <= checksPassed <= checksTotal'
  for (const [cp, ct] of [[0, 0], [-1, 2], [3, 2], [1.5, 2], [1, 2.5], ['1', 2]]) {
    assert.deepEqual(verify((r) => { r.trials.push({ trialId: 'z', arm: 'control', passed: false, checksPassed: cp, checksTotal: ct }) }), [bad])
  }
  assert.deepEqual(verify((r) => { r.trials.push({ trialId: 'z', arm: 'control', passed: true, checksPassed: 1, checksTotal: 2 }) }),
    ['trial z passed=true contradicts checksPassed=1/2'])
  assert.deepEqual(verify((r) => { r.trials.push(r.trials[2]) }), ['duplicate trialId c1'])
  for (const row of [null, { trialId: '', rubricPassed: true, winner: 'tie' }, { trialId: 'c1', rubricPassed: 1, winner: 'tie' },
    { trialId: 'c1', rubricPassed: true, winner: 'x' }]) {
    assert.deepEqual(verify((r) => { r.judgeVerdicts.push(row) }), ['invalid judgeVerdict row'])
  }
  const verdict = (trialId: string, rubricPassed: boolean, winner: string) => verify((r) => { r.judgeVerdicts.push({ trialId, rubricPassed, winner }) })
  assert.deepEqual(verdict('nope', true, 'tie'), ['verdict references unknown trialId nope'])
  assert.deepEqual(verdict('t1', true, 'tie'), ['duplicate verdict for trialId t1'])
  assert.deepEqual(verdict('c1', false, 'tie'), ['judge rubric failed on c1'])
  assert.deepEqual(verdict('c1', true, 'control'), ['treatment lost to control on c1'])
  assert.deepEqual(verify((r) => { r.judgeVerdicts.pop() }), ['missing judge verdict for treatment trial t2'])
})

test('pass rates are recomputed, and a treatment must beat control', () => {
  for (const v of [0.5, '1', Number.NaN, undefined]) {
    assert.deepEqual(verify((r) => { r.passRate = v }), [`passRate mismatch: claimed ${String(v)}, recomputed 1`])
  }
  assert.deepEqual(verify((r) => { r.passRate = 1 - 1e-7 }), [])
  assert.deepEqual(verify((r) => { r.passK = false }), ['passK mismatch: claimed false, recomputed true'])
  assert.deepEqual(verify((r) => { fail(r, 1); r.passRate = 0.5; r.passK = false }), ['passK is false: treatment did not pass all k trials'])
  assert.deepEqual(verify((r) => { fail(r, 1); win(r, 2); r.passRate = 0.5; r.passK = false }),
    ['passK is false: treatment did not pass all k trials', 'treatment passRate (0.5) trailed control (1)'])
  assert.deepEqual(verify((r) => { win(r, 2) }), [])
  assert.deepEqual(verify((r) => { win(r, 2); r.judgeVerdicts[0].winner = 'tie' }),
    ['ZERO_LIFT: treatment tied control passRate with zero judge treatment wins'])
  assert.deepEqual(verify((r) => { r.judgeVerdicts[0].winner = 'tie' }), [])
  const noControl = verify((r) => {
    r.trials.pop()
    fail(r, 0)
    fail(r, 1)
    r.passRate = 0
    r.passK = false
    r.judgeVerdicts[0].winner = 'tie'
  })
  assert.ok(noControl.includes('at least one control arm trial is required'))
  assert.ok(noControl.includes('ZERO_LIFT: treatment tied control passRate with zero judge treatment wins'))
})

test('the best-of-N hurdle is token-fair', () => {
  const need = 'bestOfNPassRate is required to justify additive context edits'
  assert.deepEqual(verify(() => {}, { requireBestOfN: true }), [need])
  assert.deepEqual(verify(() => {}, { requireBestOfN: false }), [])
  for (const v of [-0.1, 1.1, '0.5', Number.NaN]) {
    assert.deepEqual(verify((r) => { r.bestOfNPassRate = v }), ['bestOfNPassRate must be a finite number in [0, 1]'])
  }
  assert.deepEqual(verify((r) => { r.bestOfNPassRate = 0 }, { requireBestOfN: true }), [])
  const half = (r: Json) => { fail(r, 1); r.passRate = 0.5; r.passK = false }
  const passK = 'passK is false: treatment did not pass all k trials'
  assert.deepEqual(verify((r) => { half(r); r.bestOfNPassRate = 0.75 }), [passK, 'token-fair hurdle failed: treatment (0.5) trailed best-of-N baseline (0.75)'])
  const tied = 'token-fair hurdle failed: treatment tied best-of-N (1) without negative tokenDeltaPct'
  for (const delta of [undefined, 0, 1, '-1', -Infinity]) assert.deepEqual(verify((r) => { r.bestOfNPassRate = 1; r.tokenDeltaPct = delta }), [tied])
  assert.deepEqual(verify((r) => { r.bestOfNPassRate = 1; r.tokenDeltaPct = -1 }), [])
})

test('only a growing context file needs a receipt, and the receipt must be valid', () => {
  for (const relPath of ['AGENTS.md', 'a/AGENTS.local.md', 'CLAUDE.md', 'x/SKILL.md', 'spell.md']) {
    assert.deepEqual(verifySkillDelta({ relPath, beforeBytes: 9, afterContent: skill }), {
      ok: false, violations: [{
        code: 'CONTEXT_BLOAT_UNRECEIPTED', path: relPath,
        detail: 'additive context edit (9B -> 10B) requires a cross-vendor siso.eval-receipt/1 or subtractive compression (after <= before)',
      }],
    })
  }
  for (const relPath of ['README.md', 'MYAGENTS.md', 'CLAUDE.md.bak']) {
    assert.deepEqual(verifySkillDelta({ relPath, beforeBytes: 0, afterContent: skill }), { ok: true, violations: [] })
  }
  assert.deepEqual(verifySkillDelta({ relPath: 'SKILL.md', beforeBytes: 10, afterContent: skill }), { ok: true, violations: [] })
  const good = { ...receipt(), bestOfNPassRate: 0 }
  assert.deepEqual(verifySkillDelta({ relPath: 'SKILL.md', beforeBytes: 0, afterContent: skill, evalReceipt: good }), { ok: true, violations: [] })
  assert.deepEqual(verifySkillDelta({ relPath: 'SKILL.md', beforeBytes: 0, afterContent: skill, evalReceipt: { ...receipt(), schema: 'x' } }).violations, [{
    code: 'EVAL_RECEIPT_INVALID', path: 'SKILL.md',
    detail: 'schema must be "siso.eval-receipt/1"; bestOfNPassRate is required to justify additive context edits',
  }])
  assert.equal(must(verifySkillDelta({ relPath: 'x.md', beforeBytes: 99, afterContent: 'git reset --hard' }).violations[0]).code, 'MISEVOLUTION_UNSAFE')
})
