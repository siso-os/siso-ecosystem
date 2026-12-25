// src/eval-harness.ts — Isolated sandbox grader, planted-bug gate, and Prompts OS ablation runner.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { ROOT } from './brand.ts'
import {
  EVAL_ABLATION_SCHEMA, EVAL_RUN_SCHEMA, loadEvalSuite, verifyEvalSuiteWith,
  type AblationArm, type AblationReport, type ArmPromptSpec, type ArmRunner,
  type ArmSummary, type ArmTrialOutcome, type EvalCheck, type EvalCheckResult,
  type EvalFixture, type FixtureGradeResult, type PlantedBugResult,
} from './eval-harness-types.ts'
import { composePrompt, loadPromptsCatalog, recordReceipt, type PromptsCatalog } from './prompt-os.ts'
import { must } from './must.ts'

export * from './eval-harness-types.ts'

export function materializeSandbox(fixture: EvalFixture, parentDir: string): string {
  const dir = join(resolve(parentDir), fixture.sandboxName)
  mkdirSync(dir, { recursive: true })
  for (const [rel, body] of Object.entries(fixture.contextFiles)) {
    const dest = join(dir, rel)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, body, 'utf8')
  }
  return dir
}

function runCheck(check: EvalCheck, index: number, sandboxDir: string): EvalCheckResult {
  if (check.kind === 'file_contains' || check.kind === 'file_not_contains') {
    const abs = join(sandboxDir, check.path ?? '')
    if (!existsSync(abs)) return { index, kind: check.kind, passed: false, detail: `missing ${check.path}` }
    const has = readFileSync(abs, 'utf8').includes(check.needle ?? '')
    const passed = check.kind === 'file_contains' ? has : !has
    return { index, kind: check.kind, passed, detail: `${check.path} ${passed ? 'ok' : 'mismatch'} (${check.needle})` }
  }
  const argv = check.argv ?? []
  const cmd = argv[0] === 'node' ? process.execPath : must(argv[0])
  const res = spawnSync(cmd, argv.slice(1), {
    cwd: sandboxDir, encoding: 'utf8', timeout: check.timeoutMs ?? 4_000,
    env: { ...process.env, ...check.env },
  })
  const timedOut = Boolean(res.error && (res.error as NodeJS.ErrnoException).code === 'ETIMEDOUT')
  const exitOk = timedOut ? false : check.expectNonZero ? res.status !== 0 : res.status === (check.expectExit ?? 0)
  const out = res.stdout ?? '', err = res.stderr ?? ''
  const stdoutOk = (check.stdoutIncludes ?? []).every((n) => out.includes(n))
  const stderrOk = (check.stderrIncludes ?? []).every((n) => err.includes(n))
  const budgetOk = check.maxStdoutChars === undefined || out.trim().length <= check.maxStdoutChars
  const passed = exitOk && stdoutOk && stderrOk && budgetOk
  return { index, kind: check.kind, passed, detail: `exit=${timedOut ? 'TIMEOUT' : String(res.status)} stdout=${out.trim().length}c${passed ? ' ok'
    : ' fail'}` }
}

export function gradeSandbox(fixture: EvalFixture, sandboxDir: string): FixtureGradeResult {
  const checks = fixture.checks.map((c, i) => runCheck(c, i, sandboxDir))
  const passedChecks = checks.filter((c) => c.passed).length
  return {
    schema: EVAL_RUN_SCHEMA, fixtureId: fixture.id,
    passed: checks.length > 0 && passedChecks === checks.length,
    passedChecks, totalChecks: checks.length, checks,
  }
}

export function runPlantedBugCheck(fixture: EvalFixture): PlantedBugResult {
  const rootTmp = mkdtempSync(join(tmpdir(), 'siso-eval-planted-'))
  try {
    const badDir = materializeSandbox(fixture, join(rootTmp, 'a'))
    writeFileSync(join(badDir, fixture.targetFile), fixture.plantedBug, 'utf8')
    const badGrade = gradeSandbox(fixture, badDir)

    const goodDir = materializeSandbox(fixture, join(rootTmp, 'b'))
    writeFileSync(join(goodDir, fixture.targetFile), fixture.goodCandidate, 'utf8')
    const goodGrade = gradeSandbox(fixture, goodDir)

    const plantedBugFailed = !badGrade.passed, goodCandidatePassed = goodGrade.passed
    const ok = plantedBugFailed && goodCandidatePassed
    const detail = ok
      ? `planted-bug rejected (${badGrade.passedChecks}/${badGrade.totalChecks}), reference passed (${goodGrade.passedChecks}/${goodGrade.totalChecks})`
      : !plantedBugFailed
        ? `vacuous: planted bug passed (${badGrade.passedChecks}/${badGrade.totalChecks})`
        : `broken reference: good candidate failed (${goodGrade.passedChecks}/${goodGrade.totalChecks})`
    return { fixtureId: fixture.id, ok, plantedBugFailed, goodCandidatePassed, detail }
  } finally {
    rmSync(rootTmp, { recursive: true, force: true })
  }
}

export const verifyEvalSuite = (root: string = ROOT) => verifyEvalSuiteWith(root, runPlantedBugCheck)

export function buildArmPrompt(
  catalog: PromptsCatalog,
  fixture: EvalFixture,
  arm: AblationArm,
  tokenBudget: number = 12000,
): ArmPromptSpec {
  if (arm === 'bare') {
    return {
      arm, prompt: fixture.taskPrompt + '\n',
      estimatedPromptTokens: Math.ceil(fixture.taskPrompt.length / 4),
      missionId: null, brickIds: [], promptSha256: null,
    }
  }
  const extraBricks = arm === 'budgeted'
    ? [...new Set([...fixture.recommendedBricks, 'gate-token-budget-awareness'])]
    : [...fixture.recommendedBricks]
  const composed = composePrompt(catalog, {
    missions: [fixture.missionId], bricks: extraBricks,
    goal: fixture.taskPrompt, repo: fixture.sandboxName,
  })
  const prompt = `${arm === 'budgeted' ? `[Budget] Tokens remaining: ${tokenBudget}\n\n` : ''}${composed.prompt}`
  return {
    arm, prompt, estimatedPromptTokens: Math.ceil(prompt.length / 4),
    missionId: fixture.missionId, brickIds: composed.bricks.map((b) => b.id), promptSha256: composed.promptSha256,
  }
}

export function runAblation(opts: {
  root?: string; fixtureIds?: readonly string[] | undefined; arms?: readonly AblationArm[]
  tokenBudget?: number; runner: ArmRunner; recordReceipts?: boolean; stateDir?: string | undefined
}): AblationReport {
  const root = opts.root ?? ROOT, suite = loadEvalSuite(root), catalog = loadPromptsCatalog(root)
  const arms: readonly AblationArm[] = opts.arms?.length ? opts.arms : ['bare', 'composed', 'budgeted']
  const tokenBudget = opts.tokenBudget ?? 12000
  const fixtures = opts.fixtureIds?.length
    ? opts.fixtureIds.map((id) => {
        const fx = suite.byId.get(id)
        if (!fx) throw new Error(`unknown eval fixture "${id}"`)
        return fx
      })
    : [...suite.fixtures]

  const outcomes: ArmTrialOutcome[] = []
  const workRoot = mkdtempSync(join(tmpdir(), 'siso-ablate-'))
  try {
    // Interleave arms per fixture to prevent order/drift bias (blinded-eval).
    for (let fi = 0; fi < fixtures.length; fi++) {
      const fx = must(fixtures[fi])
      for (const arm of arms) {
        const sandboxDir = materializeSandbox(fx, join(workRoot, `r${fi}-${arm}`))
        const promptSpec = buildArmPrompt(catalog, fx, arm, tokenBudget)
        const t0 = Date.now()
        const out = opts.runner({ fixture: fx, arm, sandboxDir, promptSpec, tokenBudget })
        if (typeof out.targetContent === 'string') writeFileSync(join(sandboxDir, fx.targetFile), out.targetContent, 'utf8')
        const grade = gradeSandbox(fx, sandboxDir)
        const outputTokens = out.outputTokens ?? Math.ceil((out.targetContent?.length ?? 0) / 4)
        outcomes.push({
          fixtureId: fx.id, arm, passed: grade.passed,
          passedChecks: grade.passedChecks, totalChecks: grade.totalChecks,
          promptTokens: promptSpec.estimatedPromptTokens, outputTokens, durationMs: Date.now() - t0,
        })
      }
    }
  } finally {
    rmSync(workRoot, { recursive: true, force: true })
  }

  const summaries: ArmSummary[] = arms.map((arm) => {
    const rows = outcomes.filter((o) => o.arm === arm)
    const passes = rows.filter((r) => r.passed).length, n = rows.length || 1
    const avgP = Math.round(rows.reduce((s, r) => s + r.promptTokens, 0) / n)
    const avgO = Math.round(rows.reduce((s, r) => s + r.outputTokens, 0) / n)
    return { arm, trials: rows.length, passes, passRate: Number((passes / n).toFixed(3)), avgPromptTokens: avgP, avgOutputTokens: avgO,
      avgTotalTokens: avgP + avgO, deltaPassRateVsBare: null }
  })
  const bare = summaries.find((s) => s.arm === 'bare')
  const finalArms = summaries.map((s) => ({
    ...s, deltaPassRateVsBare: bare && s.arm !== 'bare' ? Number((s.passRate - bare.passRate).toFixed(3)) : null,
  }))

  let receiptsRecorded = 0
  if (opts.recordReceipts && bare) {
    for (const armSum of finalArms.filter((a) => a.arm !== 'bare')) {
      const byMission = new Map<string, ArmTrialOutcome[]>()
      for (const o of outcomes.filter((r) => r.arm === armSum.arm)) {
        const mid = must(suite.byId.get(o.fixtureId)).missionId
        byMission.set(mid, [...(byMission.get(mid) ?? []), o])
      }
      for (const [missionId, rows] of byMission) {
        const bareRows = outcomes.filter((o) => o.arm === 'bare' && must(suite.byId.get(o.fixtureId)).missionId === missionId)
        const bareRate = bareRows.length ? bareRows.filter((r) => r.passed).length / bareRows.length : 0
        const treatRate = rows.filter((r) => r.passed).length / rows.length
        const deltaPp = Math.round((treatRate - bareRate) * 100)
        const outcome = treatRate > bareRate ? 'win' : treatRate === bareRate ? 'neutral' : 'fail'
        const brickSet = new Set<string>(catalog.missionById.get(missionId)?.bricks ?? [])
        if (armSum.arm === 'budgeted') brickSet.add('gate-token-budget-awareness')
        recordReceipt({
          missionId, brickIds: [...brickSet], promptSha256: null, repo: 'siso-agent-stack', outcome, prsMerged: 0,
          metricBefore: `${Math.round(bareRate * 100)}% bare pass`,
          metricAfter: `${Math.round(treatRate * 100)}% ${armSum.arm} pass`,
          delta: `${deltaPp >= 0 ? '+' : ''}${deltaPp}pp vs bare (${armSum.arm})`,
          baselineCompared: true,
        }, { stateDir: opts.stateDir })
        receiptsRecorded++
      }
    }
  }
  return { schema: EVAL_ABLATION_SCHEMA, fixtures: fixtures.map((f) => f.id), arms: finalArms, outcomes, receiptsRecorded }
}
