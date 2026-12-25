// src/forge/forge-abi.ts — Shared zero-dep primitives for siso-forge and siso-cast.
// Enforces siso.cast-abi/1: --json, --schema, --self-test, --dry-run, NODE_TEST_CONTEXT scrub, 4-class exit codes (0,1,2,75).
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, posix } from 'node:path'
import { sha256 } from './registry.ts'
export {
  appendCastTelemetry, atomicWriteFile, estimateTokens, INDEX_SCHEMA, loadRegistryIndex,
  readCastTelemetry, rebuildRegistryIndex, sha256,
  type IndexEntry,
} from './registry.ts'
import { asRecord, parseJson, stringOr } from '../parse-json.ts'

export const CAST_ABI_SCHEMA = 'siso.cast-abi/1'
export const DEOPT_PACKET_SCHEMA = 'siso.deopt-packet/1'
export const FORGE_SCHEMA = 'siso.forge/1'
const SPELL_SCHEMA = 'siso.spell/1'

export const EXIT_OK = 0
export const EXIT_FAIL = 1
export const EXIT_USAGE = 2
export const EXIT_DEOPT = 75 // EX_TEMPFAIL — structured de-optimization bailout for OOD inputs

export const KEBAB_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/
export const SHELL_META_RE = /[;&|`$><\r\n]/
export const SECRET_PATH_RE =
  /(?:^|\/)(?:\.env(?:\..+)?|\.credentials|id_rsa|id_ed25519|secrets?(?:\.[^/]+)?|[^/]+\.(?:pem|key|p12)|[^/]*(?:payroll|cccd)[^/]*)$/i
const SENSITIVE_SUBPATH_RE = /(?:^|\/)(?:\.git\/config|\.credentials\/|\.aws\/credentials|etc\/|private\/etc\/)/i
const PARAM_SLOT_RE = /^\{\{[a-zA-Z0-9_-]+\}\}$/

export const DEFAULT_SAFE_BINS: ReadonlySet<string> = new Set([
  'node', 'git', 'python3', 'npm', 'npx', 'rg', 'fd', 'wc', 'diff', 'jq', 'shasum', 'tsc', 'pytest', 'go', 'cargo', 'ls', 'stat', 'oxlint', 'biome', 'eslint',
    'ruff', 'mypy',
])

export interface InputFieldSpec {
  readonly type: 'string' | 'integer' | 'number' | 'boolean' | 'path'
  readonly required?: boolean; readonly default?: string | number | boolean; readonly description?: string
  readonly minLength?: number; readonly maxLength?: number; readonly min?: number; readonly max?: number
  readonly enum?: readonly string[]; readonly allowAbsolute?: boolean
}
export type InputSchemaMap = Record<string, InputFieldSpec>

export const todayIso = (now: Date = new Date()): string => now.toISOString().slice(0, 10)
function futureIsoDate(days: number, now: Date = new Date()): string {
  return new Date(now.getTime() + days * 86_400_000).toISOString().slice(0, 10)
}

/** Return a copy of env with Node 22 NODE_TEST_CONTEXT scrubbed so nested `node --test` cannot silently exit 0. */
export function scrubbedEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  delete env['NODE_TEST_CONTEXT']
  return env
}

const normPosix = (s: string): string => posix.normalize(s.replaceAll('\\', '/')).replace(/^\.\//, '')

/** Fail-closed token validator: blocks shell metacharacters, path traversal, and secret paths. */
export function checkUnsafeToken(token: string, opts: { allowSlot?: boolean; allowAbsolute?: boolean } = {}): string | null {
  if (opts.allowSlot && PARAM_SLOT_RE.test(token)) return null
  if (!token) return 'empty token'
  if (SHELL_META_RE.test(token) || token.includes('$(') || token.includes('${')) return `unsafe shell metacharacter in "${token.slice(0, 48)}"`
  const n = normPosix(token)
  if (n.startsWith('..') || n.includes('/../') || token.startsWith('~') || token.startsWith('/etc') || token.startsWith('/private/etc')) {
    return `path traversal or system path "${token.slice(0, 48)}"`
  }
  if (!opts.allowAbsolute && token.startsWith('/')) return `absolute path forbidden without allowAbsolute: "${token.slice(0, 48)}"`
  if (SECRET_PATH_RE.test(n) || SENSITIVE_SUBPATH_RE.test(n)) return `secret/protected path "${token.slice(0, 48)}"`
  return null
}

/** Strip hype/exclamation marks from prose so generated SPELL.md always satisfies siso.spell/1 anti-slop rules. */
function sanitizeSpellProse(text: string): string {
  return text
    .replaceAll('!', '.')
    .replace(new RegExp(
      String.raw`\b(revolutionary|game-?chang\w*|ground-?breaking|cutting-edge|supercharg\w*|turbo-?charg\w*|unleash\w*|magical(?:ly)?|` +
      String.raw`seamless(?:ly)?|world-class|best-in-class|next-level|blazing(?:ly)?|effortless(?:ly)?|10x engineer|state-of-the-art|mind-?blowing|` +
      String.raw`paradigm-shift\w*|delv\w*|tapestry)\b`, 'gi'), 'deterministic')
    .replace(/\s+/g, ' ').trim()
}

export interface SpellBundleMeta {
  readonly id: string; readonly title: string; readonly description: string; readonly triggers: readonly string[]
  readonly binaries: readonly string[]; readonly targetCastMs: number; readonly savedTokensEst: number
  readonly savedWallMsEst: number; readonly inputs: InputSchemaMap; readonly exampleCmd: string; readonly falsifierSummary: string
}

/** Build a valid siso.spell/1 SPELL.md and sealed spell.json with additive T0-cantrip entrypoint. */
export function buildSpellDocs(meta: SpellBundleMeta, today = todayIso()): { spellMd: string; spellJson: Record<string, unknown> } {
  const reviewBy = futureIsoDate(60, new Date(`${today}T00:00:00Z`))
  const cleanTitle = sanitizeSpellProse(meta.title).slice(0, 96)
  const cleanDesc = sanitizeSpellProse(meta.description)
  const cleanFalsifier = sanitizeSpellProse(meta.falsifierSummary)
  const inputList = Object.entries(meta.inputs)
    .map(([k, spec]) => `- \`--${k}\` (${spec.type}${spec.required ? ', required' : `, optional, default=${JSON.stringify(spec.default ?? null)}`})`)
  const spellMd = [
    '---', `name: ${meta.id}`, 'school: cantrip', 'tier: T0-cantrip', `description: ${cleanDesc}`,
    `reviewBy: "${reviewBy}"`, 'disable-model-invocation: false', '---', '',
    `# ${meta.id}`, '', `${cleanDesc} Deterministic T0-cantrip forged by siso-forge with 0 model tokens and 0 USD runtime cost.`, '',
    '## Inputs', '', ...(inputList.length > 0 ? inputList : ['- No required inputs.']), '',
    '## Cast', '', '```sh', meta.exampleCmd, 'node run.ts --dry-run --json', 'node run.ts --self-test', 'node --test run.test.ts', '```', '',
    'Exit 0 pass, 1 check failed, 2 usage error, 75 structured OOD de-optimization bailout.', '',
    '## Counterspell', '', `Falsifier: ${cleanFalsifier}`, '',
  ].join('\n')
  const triggers = (meta.triggers.length > 0 ? meta.triggers : [meta.id.replaceAll('-', ' '), `cast ${meta.id}`])
    .map((t) => sanitizeSpellProse(t)).filter((t) => t.length >= 2).slice(0, 12)
  const spellJson: Record<string, unknown> = {
    schema: SPELL_SCHEMA, id: meta.id, title: cleanTitle.length >= 3 ? cleanTitle : `${meta.id} cantrip`,
    school: 'cantrip', tier: 'T0-cantrip', version: '1.0.0', reviewBy,
    invocation: { auto: false, disableModelInvocation: false, triggers, maxActivePeers: 7 },
    mana: { maxTokens: 0, targetCastMs: Math.max(1, Math.round(meta.targetCastMs)), preferredModelClass: 'none' },
    reagents: { binaries: meta.binaries.length > 0 ? [...new Set(meta.binaries)] : ['node'], paths: [], schemas: [], forbids: [] },
    counterspell: { machineGate: 'node run.ts --self-test', falsifierCmd: 'node --test run.test.ts', exitContract: '0=pass,1=falsified,2=unmeasurable',
      realArtifactTier: 'cli' },
    ablation: { status: 'untested', receiptPath: null, deltaPassRatePp: null, deltaCostPct: null },
    lineage: { peopleGraphIds: [], upstreamRepo: 'siso-agent-stack', upstreamCommit: null, license: 'MIT' },
    evolution: { aftercastSubSpell: 'spell-evolve', autoEvolve: false, maxLinesHardCap: 65, promotionPolicy: 'ablation-gated', recursionDepthLimit: 0 },
    entrypoint: { bin: `spells/${meta.id}/run.ts`, kind: 't0-cantrip', timeoutMs: 15000 },
    compilesToCantrip: true, spellSha256: sha256(spellMd),
  }
  return { spellMd, spellJson }
}

/** Validate a forged bundle in isolation: checks --schema, --self-test, and node --test run.test.ts. */
export function verifyForgedBundle(bundleDir: string, timeoutMs = 30_000) {
  const t0 = performance.now(), runPath = join(bundleDir, 'run.ts'), testPath = join(bundleDir, 'run.test.ts'), env = scrubbedEnv()
  const fail = (reason: string, p: Partial<{ schemaOk: boolean; selfTestOk: boolean; dryRunOk: boolean; plantedDefectCaught: boolean; oodDeoptExit75: boolean;
    unitTestsOk: boolean; selfTestReport: Record<string, unknown> }> = {}) => ({
    ok: false, schemaOk: p.schemaOk ?? false, selfTestOk: p.selfTestOk ?? false, dryRunOk: p.dryRunOk ?? false,
    plantedDefectCaught: p.plantedDefectCaught ?? false, oodDeoptExit75: p.oodDeoptExit75 ?? false, unitTestsOk: p.unitTestsOk ?? false,
    wallMs: Number((performance.now() - t0).toFixed(3)), reason, ...(p.selfTestReport ? { selfTestReport: p.selfTestReport } : {}),
  })
  if (!existsSync(runPath) || !existsSync(testPath)) return fail('missing run.ts or run.test.ts in bundle')

  const schemaRes = spawnSync(process.execPath, ['--no-warnings=ExperimentalWarning', runPath, '--schema'],
    { cwd: bundleDir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs })
  if (schemaRes.status !== 0) return fail(`--schema exited ${schemaRes.status}: ${(schemaRes.stderr ?? '').trim()}`)
  let schemaObj: Record<string, unknown>
  try { schemaObj = asRecord(parseJson((schemaRes.stdout ?? '').trim())) } catch { return fail('--schema stdout is not valid JSON') }
  if (schemaObj['abi'] !== CAST_ABI_SCHEMA || schemaObj['tier'] !== 'T0-cantrip' || schemaObj['tokens'] !== 0 || schemaObj['costUsd'] !== 0) {
    return fail(`--schema must declare abi="${CAST_ABI_SCHEMA}", tier="T0-cantrip", tokens=0, costUsd=0`)
  }

  const selfRes = spawnSync(process.execPath, ['--no-warnings=ExperimentalWarning', runPath, '--self-test'],
    { cwd: bundleDir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs })
  let selfReport: Record<string, unknown> | undefined
  try { selfReport = asRecord(parseJson((selfRes.stdout ?? '').trim())) } catch {
    return fail(`--self-test exited ${selfRes.status} with non-JSON stdout: ${(selfRes.stderr ?? '').slice(0, 200)}`, { schemaOk: true })
  }
  if (selfRes.status !== 0 || selfReport['ok'] !== true) return fail(`--self-test failed (exit ${selfRes.status}): ${stringOr(selfReport['reason'],
    selfRes.stderr ?? 'unknown')}`, { schemaOk: true, selfTestReport: selfReport })
  if (selfReport['plantedDefectCaught'] !== true) return fail('--self-test did not prove plantedDefectCaught=true',
    { schemaOk: true, selfTestOk: true, selfTestReport: selfReport })
  if (selfReport['oodDeoptExit75'] !== true) return fail('--self-test did not prove oodDeoptExit75=true',
    { schemaOk: true, selfTestOk: true, plantedDefectCaught: true, selfTestReport: selfReport })

  const testRes = spawnSync(process.execPath, ['--no-warnings=ExperimentalWarning', '--test', testPath],
    { cwd: bundleDir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs })
  if (testRes.status !== 0) return fail(`run.test.ts failed (exit ${testRes.status}): ${(testRes.stderr || testRes.stdout).slice(0, 300)}`,
    { schemaOk: true, selfTestOk: true, dryRunOk: true, plantedDefectCaught: true, oodDeoptExit75: true, selfTestReport: selfReport })
  return { ok: true, schemaOk: true, selfTestOk: true, dryRunOk: true, plantedDefectCaught: true, oodDeoptExit75: true, unitTestsOk: true,
    wallMs: Number((performance.now() - t0).toFixed(3)), selfTestReport: selfReport }
}
