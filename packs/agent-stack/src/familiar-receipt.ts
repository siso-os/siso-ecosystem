// Familiar v0 cross-vendor siso.eval-receipt/1 verifier and token-conservation / anti-bloat gate.
import { createHash } from 'node:crypto'
import { assertCrossVendor } from './familiar-policy.ts'
import { scanMisevolution, type GuardViolation } from './familiar-membrane.ts'

const EVAL_RECEIPT_SCHEMA = 'siso.eval-receipt/1'

export type EvalTrial = {
  trialId: string
  arm: 'treatment' | 'control'
  passed: boolean
  checksPassed: number
  checksTotal: number
}

const CONTEXT_FILE_RE = /(?:^|\/)(?:AGENTS(?:\.[A-Za-z0-9_-]+)?\.md|CLAUDE\.md|SKILL\.md|SPELL\.md)$/i
const HEX64 = /^[0-9a-f]{64}$/
const ZERO64 = '0'.repeat(64)
const sha256Bytes = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0

export function verifyEvalReceipt(
  raw: unknown,
  skillBytes: Buffer,
  opts: { requireBestOfN?: boolean } = {},
): { ok: boolean; errors: string[] } {
  const errors: string[] = []
  if (!isObj(raw)) return { ok: false, errors: ['receipt must be a JSON object'] }
  if (raw['schema'] !== EVAL_RECEIPT_SCHEMA) errors.push(`schema must be "${EVAL_RECEIPT_SCHEMA}"`)
  if (!nonEmpty(raw['planSha256']) || !HEX64.test(raw['planSha256']) || raw['planSha256'] === ZERO64) errors.push('planSha256 must be non-zero 64-hex')
  const expectedSha = sha256Bytes(skillBytes)
  if (!nonEmpty(raw['skillSha256']) || !HEX64.test(raw['skillSha256']) || raw['skillSha256'] === ZERO64) {
    errors.push('skillSha256 must be non-zero 64-hex')
  } else if (raw['skillSha256'] !== expectedSha) {
    errors.push(`skillSha256 ${raw['skillSha256'].slice(0, 12)} does not match file ${expectedSha.slice(0, 12)}`)
  }
  if (!nonEmpty(raw['authorVendor']) || !nonEmpty(raw['judgeVendor'])) {
    errors.push('authorVendor and judgeVendor are required')
  } else {
    const xv = assertCrossVendor(raw['authorVendor'], raw['judgeVendor'])
    if (!xv.ok && xv.error) errors.push(xv.error)
  }
  const k = raw['k']
  if (typeof k !== 'number' || !Number.isInteger(k) || k < 2) errors.push('k must be an integer >= 2')

  const trials = Array.isArray(raw['trials']) ? raw['trials'] : []
  const verdicts = Array.isArray(raw['judgeVerdicts']) ? raw['judgeVerdicts'] : []
  if (trials.length === 0) errors.push('trials array is required')
  if (verdicts.length === 0) errors.push('judgeVerdicts array is required')

  const seenTrials = new Set<string>()
  const treatment: EvalTrial[] = []
  const control: EvalTrial[] = []
  for (const t of trials) {
    if (!isObj(t) || !nonEmpty(t['trialId']) || (t['arm'] !== 'treatment' && t['arm'] !== 'control') || typeof t['passed'] !== 'boolean') {
      errors.push('invalid trial row')
      continue
    }
    const cp = t['checksPassed']
    const ct = t['checksTotal']
    if (!Number.isInteger(cp) || !Number.isInteger(ct) || (ct as number) <= 0 || (cp as number) < 0 || (cp as number) > (ct as number)) {
      errors.push(`trial ${t['trialId']} requires checksTotal > 0 and 0 <= checksPassed <= checksTotal`)
      continue
    }
    if (t['passed'] !== (cp === ct)) {
      errors.push(`trial ${t['trialId']} passed=${String(t['passed'])} contradicts checksPassed=${String(cp)}/${String(ct)}`)
      continue
    }
    if (seenTrials.has(t['trialId'])) errors.push(`duplicate trialId ${t['trialId']}`)
    seenTrials.add(t['trialId'])
    const row: EvalTrial = { trialId: t['trialId'], arm: t['arm'], passed: t['passed'], checksPassed: Number(cp), checksTotal: Number(ct) }
    if (row.arm === 'treatment') treatment.push(row)
    else control.push(row)
  }
  if (typeof k === 'number' && treatment.length < k) errors.push(`need at least k=${k} treatment trials, got ${treatment.length}`)
  if (control.length === 0) errors.push('at least one control arm trial is required')

  const seenVerdicts = new Set<string>()
  let treatmentWins = 0
  for (const v of verdicts) {
    if (!isObj(v) || !nonEmpty(v['trialId']) || typeof v['rubricPassed'] !== 'boolean' || !['treatment', 'control', 'tie'].includes(String(v['winner']))) {
      errors.push('invalid judgeVerdict row')
      continue
    }
    if (!seenTrials.has(v['trialId'])) errors.push(`verdict references unknown trialId ${v['trialId']}`)
    if (seenVerdicts.has(v['trialId'])) errors.push(`duplicate verdict for trialId ${v['trialId']}`)
    seenVerdicts.add(v['trialId'])
    if (!v['rubricPassed']) errors.push(`judge rubric failed on ${v['trialId']}`)
    if (v['winner'] === 'control') errors.push(`treatment lost to control on ${v['trialId']}`)
    if (v['winner'] === 'treatment') treatmentWins += 1
  }
  for (const t of treatment) {
    if (!seenVerdicts.has(t.trialId)) errors.push(`missing judge verdict for treatment trial ${t.trialId}`)
  }

  if (treatment.length > 0) {
    const recomputedRate = treatment.filter((t) => t.passed).length / treatment.length
    const recomputedPassK = treatment.every((t) => t.passed)
    if (typeof raw['passRate'] !== 'number' || !Number.isFinite(raw['passRate']) || Math.abs(raw['passRate'] - recomputedRate) > 1e-6) {
      errors.push(`passRate mismatch: claimed ${String(raw['passRate'])}, recomputed ${recomputedRate}`)
    }
    if (raw['passK'] !== recomputedPassK) errors.push(`passK mismatch: claimed ${String(raw['passK'])}, recomputed ${recomputedPassK}`)
    if (!recomputedPassK) errors.push('passK is false: treatment did not pass all k trials')
    const ctrlRate = control.length > 0 ? control.filter((c) => c.passed).length / control.length : 0
    if (recomputedRate < ctrlRate) errors.push(`treatment passRate (${recomputedRate}) trailed control (${ctrlRate})`)
    if (recomputedRate === ctrlRate && treatmentWins === 0) errors.push('ZERO_LIFT: treatment tied control passRate with zero judge treatment wins')
    if (raw['bestOfNPassRate'] !== undefined) {
      if (typeof raw['bestOfNPassRate'] !== 'number' || !Number.isFinite(raw['bestOfNPassRate']) || raw['bestOfNPassRate'] < 0 || raw['bestOfNPassRate'] > 1) {
        errors.push('bestOfNPassRate must be a finite number in [0, 1]')
      } else if (recomputedRate < raw['bestOfNPassRate']) {
        errors.push(`token-fair hurdle failed: treatment (${recomputedRate}) trailed best-of-N baseline (${raw['bestOfNPassRate']})`)
      } else if (recomputedRate === raw['bestOfNPassRate']
        && !(typeof raw['tokenDeltaPct'] === 'number' && Number.isFinite(raw['tokenDeltaPct']) && raw['tokenDeltaPct'] < 0)) {
        errors.push(`token-fair hurdle failed: treatment tied best-of-N (${raw['bestOfNPassRate']}) without negative tokenDeltaPct`)
      }
    } else if (opts.requireBestOfN) {
      errors.push('bestOfNPassRate is required to justify additive context edits')
    }
  }
  return { ok: errors.length === 0, errors }
}

/** Anti-bloat / token-conservation gate for AGENTS.md, CLAUDE.md, SKILL.md, SPELL.md edits (RP1214B-09). */
export function verifySkillDelta(opts: {
  relPath: string
  beforeBytes: number
  afterContent: string
  evalReceipt?: unknown
}): { ok: boolean; violations: GuardViolation[] } {
  const violations: GuardViolation[] = scanMisevolution(opts.relPath, opts.afterContent)
  const afterBytes = Buffer.byteLength(opts.afterContent, 'utf8')
  if (CONTEXT_FILE_RE.test(opts.relPath) && afterBytes > opts.beforeBytes) {
    if (opts.evalReceipt === undefined) {
      violations.push({
        code: 'CONTEXT_BLOAT_UNRECEIPTED',
        path: opts.relPath,
        detail: `additive context edit (${opts
          .beforeBytes}B -> ${afterBytes}B) requires a cross-vendor siso.eval-receipt/1 or subtractive compression (after <= before)`,
      })
    } else {
      const check = verifyEvalReceipt(opts.evalReceipt, Buffer.from(opts.afterContent, 'utf8'), { requireBestOfN: true })
      if (!check.ok) violations.push({ code: 'EVAL_RECEIPT_INVALID', path: opts.relPath, detail: check.errors.join('; ') })
    }
  }
  return { ok: violations.length === 0, violations }
}
