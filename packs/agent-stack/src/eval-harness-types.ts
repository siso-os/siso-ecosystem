// src/eval-harness-types.ts — Schemas, loader, and fail-closed verifier for SISO 30-day failure evals.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from './brand.ts'
import { scanText } from './bullshit-detector.ts'
import { KEBAB_RE } from './forge/forge-abi.ts'
import { scanForLeaks } from './leak.ts'
import { loadPromptsCatalog } from './prompt-os-types.ts'
import { asRecord, parseJson } from './parse-json.ts'

const EVAL_SUITE_SCHEMA = 'siso.eval-suite/1'
export const EVAL_RUN_SCHEMA = 'siso.eval-run/1'
export const EVAL_ABLATION_SCHEMA = 'siso.eval-ablation/1'

// Matches words banned in candidate-visible prompts/sandboxes by the blinded-eval protocol.
const BLIND_LEAK_RE =
  /\b(eval|judge|experiment|rubric|score|compare|benchmark|candidate|arena|variant|control|baseline|trial|blind)\b/i

export type AblationArm = 'bare' | 'composed' | 'budgeted'

export interface EvalCheck {
  readonly kind: 'file_contains' | 'file_not_contains' | 'command'
  readonly path?: string
  readonly needle?: string
  readonly argv?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly expectExit?: number
  readonly expectNonZero?: boolean
  readonly stdoutIncludes?: readonly string[]
  readonly stderrIncludes?: readonly string[]
  readonly maxStdoutChars?: number
  readonly timeoutMs?: number
}

export interface EvalFixture {
  readonly id: string
  readonly cluster: string
  readonly title: string
  readonly sandboxName: string
  readonly observed30d: { readonly verifiedSessions: number; readonly broadSignalThreads: number }
  readonly missionId: string
  readonly recommendedBricks: readonly string[]
  readonly taskPrompt: string
  readonly targetFile: string
  readonly contextFiles: Readonly<Record<string, string>>
  readonly plantedBug: string
  readonly goodCandidate: string
  readonly checks: readonly EvalCheck[]
}

export interface EvalSuiteCatalog {
  readonly root: string
  readonly fixtures: readonly EvalFixture[]
  readonly byId: ReadonlyMap<string, EvalFixture>
}

export interface EvalCheckResult {
  readonly index: number
  readonly kind: EvalCheck['kind']
  readonly passed: boolean
  readonly detail: string
}

export interface FixtureGradeResult {
  readonly schema: typeof EVAL_RUN_SCHEMA
  readonly fixtureId: string
  readonly passed: boolean
  readonly passedChecks: number
  readonly totalChecks: number
  readonly checks: readonly EvalCheckResult[]
}

export interface PlantedBugResult {
  readonly fixtureId: string
  readonly ok: boolean
  readonly plantedBugFailed: boolean
  readonly goodCandidatePassed: boolean
  readonly detail: string
}

export interface EvalVerifyFinding {
  readonly code: string
  readonly where: string
  readonly msg: string
}

export interface ArmPromptSpec {
  readonly arm: AblationArm
  readonly prompt: string
  readonly estimatedPromptTokens: number
  readonly missionId: string | null
  readonly brickIds: readonly string[]
  readonly promptSha256: string | null
}

export interface ArmTrialOutcome {
  readonly fixtureId: string; readonly arm: AblationArm; readonly passed: boolean
  readonly passedChecks: number; readonly totalChecks: number
  readonly promptTokens: number; readonly outputTokens: number; readonly durationMs: number
}

export interface ArmRunnerInput {
  readonly fixture: EvalFixture; readonly arm: AblationArm; readonly sandboxDir: string
  readonly promptSpec: ArmPromptSpec; readonly tokenBudget: number
}

export interface ArmRunnerOutput { readonly outputTokens?: number; readonly targetContent?: string }
export type ArmRunner = (input: ArmRunnerInput) => ArmRunnerOutput

export interface ArmSummary {
  readonly arm: AblationArm; readonly trials: number; readonly passes: number; readonly passRate: number
  readonly avgPromptTokens: number; readonly avgOutputTokens: number; readonly avgTotalTokens: number
  readonly deltaPassRateVsBare: number | null
}

export interface AblationReport {
  readonly schema: typeof EVAL_ABLATION_SCHEMA; readonly fixtures: readonly string[]
  readonly arms: readonly ArmSummary[]; readonly outcomes: readonly ArmTrialOutcome[]
  readonly receiptsRecorded: number
}

export function loadEvalSuite(root: string = ROOT): EvalSuiteCatalog {
  const dir = join(root, 'evals')
  if (!existsSync(dir)) throw new Error(`no evals/ directory found in ${root}`)
  const files = readdirSync(dir).filter((f) => f.endsWith('.json')).toSorted().map((f) => join(dir, f))
  if (!files.length) throw new Error(`no eval suite packs found in ${dir}`)
  const fixtures: EvalFixture[] = []
  for (const f of files) {
    const doc = asRecord(parseJson(readFileSync(f, 'utf8')))
    if (doc['schema'] !== EVAL_SUITE_SCHEMA || !Array.isArray(doc['fixtures'])) {
      throw new Error(`invalid eval suite file at ${f}`)
    }
    fixtures.push(...(doc['fixtures'] as EvalFixture[]))
  }
  const byId = new Map<string, EvalFixture>()
  for (const fx of fixtures) byId.set(fx.id, fx)
  return { root, fixtures, byId }
}

function scanBlindedLeaks(fixture: EvalFixture): string[] {
  const hits: string[] = []
  const check = (where: string, text: string) => {
    const m = text.match(BLIND_LEAK_RE)
    if (m) hits.push(`${where} contains "${m[0]}"`)
  }
  check('sandboxName', fixture.sandboxName)
  check('taskPrompt', fixture.taskPrompt)
  for (const [rel, body] of Object.entries(fixture.contextFiles)) {
    check(`file:${rel}`, rel)
    check(`content:${rel}`, body)
  }
  return hits
}

export function verifyEvalSuiteWith(
  root: string,
  checkPlanted: (fx: EvalFixture) => PlantedBugResult,
): { ok: boolean; fixtures: number; plantedVerified: number; findings: EvalVerifyFinding[] } {
  const findings: EvalVerifyFinding[] = []
  let suite: EvalSuiteCatalog
  try {
    suite = loadEvalSuite(root)
  } catch (e) {
    return {
      ok: false, fixtures: 0, plantedVerified: 0,
      findings: [{ code: 'LOAD_ERROR', where: 'evals/', msg: (e as Error).message }],
    }
  }
  const prompts = loadPromptsCatalog(root)
  const seen = new Set<string>()
  let plantedVerified = 0

  for (const fx of suite.fixtures) {
    const where = `eval:${fx.id}`
    if (!KEBAB_RE.test(fx.id)) findings.push({ code: 'BAD_ID', where, msg: 'id must be kebab-case' })
    if (seen.has(fx.id)) findings.push({ code: 'DUPLICATE_ID', where, msg: 'duplicate eval id' })
    seen.add(fx.id)
    if (!fx.checks.length) findings.push({ code: 'NO_CHECKS', where, msg: 'fixture needs at least one check' })
    if (!prompts.missionById.has(fx.missionId)) {
      findings.push({ code: 'DANGLING_MISSION', where, msg: `unknown mission "${fx.missionId}"` })
    }
    for (const bid of fx.recommendedBricks) {
      if (!prompts.brickById.has(bid)) findings.push({ code: 'DANGLING_BRICK', where, msg: `unknown brick "${bid}"` })
    }
    for (const leak of scanForLeaks(JSON.stringify(fx))) {
      findings.push({ code: 'LEAK', where, msg: `${leak.kind}/${leak.rule} ${leak.sample}` })
    }
    for (const bs of scanText(`${fx.title}\n\n${fx.taskPrompt}`, where)) {
      findings.push({ code: `BS_${bs.rule.toUpperCase()}`, where, msg: `${bs.rule}: "${bs.match}"` })
    }
    for (const bLeak of scanBlindedLeaks(fx)) {
      findings.push({ code: 'BLIND_LEAK', where, msg: bLeak })
    }
    const p = checkPlanted(fx)
    if (p.ok) plantedVerified++
    else findings.push({ code: 'VACUOUS_CHECK', where, msg: p.detail })
  }
  return { ok: findings.length === 0, fixtures: suite.fixtures.length, plantedVerified, findings }
}
