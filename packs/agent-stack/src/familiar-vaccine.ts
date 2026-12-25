// Familiar v0 self-testing ScarVaccine verifier (mandatory negative control + stateless flags + privacy wall) and PR reporter.
import { scanText } from './bullshit-detector.ts'
import { assertCrossVendor } from './familiar-policy.ts'
import { scanForLeaks } from './leak.ts'

const SCAR_VACCINE_SCHEMA = 'siso.scar-vaccine/1'
const ALLOWED_REGEX_FLAGS = /^[imsu]*$/

/** Verify a ScarVaccine: catches brokenFixture, leaves fixedFixture clean, uses stateless flags, zero leaks. */
export function verifyScarVaccine(raw: unknown): { ok: boolean; brokenCaught: boolean; fixedClean: boolean; errors: string[] } {
  const errors: string[] = []
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, brokenCaught: false, fixedClean: false, errors: ['vaccine must be a JSON object'] }
  }
  const v = raw as Record<string, unknown>
  if (v['schema'] !== SCAR_VACCINE_SCHEMA) errors.push(`schema must be "${SCAR_VACCINE_SCHEMA}"`)
  if (typeof v['id'] !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(v['id'])) errors.push('id must be kebab-case')
  if (typeof v['invariant'] !== 'string' || v['invariant'].trim().length < 5) errors.push('invariant must be a concise description (>=5 chars)')
  if (typeof v['pattern'] !== 'string' || !v['pattern']) errors.push('pattern must be a non-empty RegExp string')
  if (typeof v['brokenFixture'] !== 'string' || !v['brokenFixture']) errors.push('brokenFixture is required')
  if (typeof v['fixedFixture'] !== 'string' || !v['fixedFixture']) errors.push('fixedFixture is required')
  if (typeof v['brokenFixture'] === 'string' && v['brokenFixture'] === v['fixedFixture']) errors.push('brokenFixture and fixedFixture must differ')
  if (v['flags'] !== undefined && (typeof v['flags'] !== 'string' || !ALLOWED_REGEX_FLAGS.test(v['flags']))) {
    errors.push('flags may only use stateless regex flags [imsu] (stateful g/y flags refused)')
  }
  for (const leak of scanForLeaks(JSON.stringify(v))) errors.push(`leak ${leak.kind}/${leak.rule}`)

  let brokenCaught = false
  let fixedClean = false
  if (
    typeof v['pattern'] === 'string' && v['pattern'] &&
    typeof v['brokenFixture'] === 'string' && typeof v['fixedFixture'] === 'string' &&
    (v['flags'] === undefined || (typeof v['flags'] === 'string' && ALLOWED_REGEX_FLAGS.test(v['flags'])))
  ) {
    let re: RegExp
    try { re = new RegExp(v['pattern'], typeof v['flags'] === 'string' ? v['flags'] : '') } catch (e) {
      errors.push(`invalid regex pattern: ${(e as Error).message}`)
      return { ok: false, brokenCaught: false, fixedClean: false, errors }
    }
    brokenCaught = re.test(v['brokenFixture'])
    fixedClean = !re.test(v['fixedFixture'])
    if (!brokenCaught) errors.push('NEGATIVE_CONTROL_FAILED: pattern did not catch brokenFixture (vacuous vaccine)')
    if (!fixedClean) errors.push('FALSE_POSITIVE: pattern matched fixedFixture')
  }
  return { ok: errors.length === 0 && brokenCaught && fixedClean, brokenCaught, fixedClean, errors }
}

/** Render a bullshit-checked, leak-scanned Familiar PR body / run report. */
export function renderFamiliarReport(input: {
  runId: string
  objectiveId: string
  objectiveTitle: string
  redCmd: string
  verifyCmd: string
  verifyExitCode: number
  authorLane: string
  authorVendor: string
  judgeLane: string
  judgeVendor: string
  judgeVerdict: 'approved' | 'rejected'
  sandboxKind: string
  oracleViolations: number
  diffFiles: number
  diffLoc: number
  summary: string
}): { ok: boolean; markdown: string; findings: string[] } {
  const findings: string[] = []
  const xv = assertCrossVendor(input.authorVendor, input.judgeVendor)
  if (!xv.ok && xv.error) findings.push(xv.error)
  if (input.oracleViolations > 0) findings.push(`oracle membrane had ${input.oracleViolations} violation(s)`)
  if (input.verifyExitCode !== 0) findings.push(`verify command exited ${input.verifyExitCode}`)

  const markdown = [
    `## Familiar v0 Run Report (\`${input.runId}\`)`,
    '',
    `- **Objective:** \`${input.objectiveId}\` — ${input.objectiveTitle}`,
    `- **Summary:** ${input.summary.trim()}`,
    `- **Author lane:** \`${input.authorLane}\` (${input.authorVendor})`,
    `- **Cross-vendor judge:** \`${input.judgeLane}\` (${input.judgeVendor}) — **${input.judgeVerdict}**`,
    `- **Oracle membrane:** \`${input.sandboxKind}\` (${input.oracleViolations} violations)`,
    `- **Diff surface:** ${input.diffFiles} file(s), ${input.diffLoc} LOC`,
    '',
    '### Verification Proof',
    `- RED probe: \`${input.redCmd}\``,
    `- GREEN gate: \`${input.verifyCmd}\` -> exit \`${input.verifyExitCode}\``,
    '',
  ].join('\n')

  for (const bs of scanText(markdown, 'familiar-report.md')) findings.push(`bullshit-detector [${bs.rule}] L${bs.line}: ${bs.match}`)
  for (const leak of scanForLeaks(markdown)) findings.push(`leak [${leak.kind}/${leak.rule}]`)
  return { ok: findings.length === 0, markdown, findings }
}
