// CANTRIP-01: siso-self-test-gate — Pre-flight validator self-test + non-empty discovery guard + NODE_TEST_CONTEXT scrub.
// Zero dependencies, $0, 0 tokens. Strict JSON on stdout; diagnostics only on stderr. Exit: 0 pass, 1 falsified, 2 unreadable/empty.
import { spawnSync } from 'node:child_process'
import { existsSync, globSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { sha256, todayIso, verifyCatalog, verifySpell } from '../spells.ts'

export interface SelfTestGateReport {
  readonly ok: boolean
  readonly exitCode: 0 | 1 | 2
  readonly selfTestPassed: boolean
  readonly plantedDefectCaught: boolean
  readonly scannedCount: number
  readonly wallMs: number
  readonly tokens: 0
  readonly costUsd: 0
  readonly reason?: string
}

export interface SelfTestGateOptions {
  readonly validator: readonly string[]
  readonly fixturesDir: string
  readonly targetGlob: string
  readonly cwd?: string
  readonly timeoutMs?: number
}

/** Return a copy of env with Node 22 NODE_TEST_CONTEXT scrubbed so nested `node --test` cannot silently exit 0. */
export function scrubbedEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  delete env['NODE_TEST_CONTEXT']
  return env
}

function runValidator(cmd: readonly string[], args: readonly string[], cwd: string, timeoutMs: number): { status: number; stderr: string } {
  const [bin, ...prefix] = cmd
  if (!bin) return { status: 2, stderr: 'empty validator command' }
  const res = spawnSync(bin, [...prefix, ...args], { cwd, env: scrubbedEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs })
  if (res.error) return { status: 2, stderr: res.error.message }
  return { status: res.status ?? 1, stderr: res.stderr ?? '' }
}

function discoverFixtures(dir: string): { valid: string[]; defect: string[] } {
  const root = resolve(dir)
  if (!existsSync(root)) return { valid: [], defect: [] }
  const valid = globSync('{valid*,pass/*}', { cwd: root }).map((p) => join(root, p)).toSorted()
  const defect = globSync('{defect*,planted*,fail/*}', { cwd: root }).map((p) => join(root, p)).toSorted()
  return { valid, defect }
}

/** Run CANTRIP-01 gate: verify planted defect is caught, valid fixture passes, target glob is non-empty, and targets pass. */
export function runSelfTestGate(opts: SelfTestGateOptions): SelfTestGateReport {
  const t0 = performance.now()
  const cwd = resolve(opts.cwd ?? process.cwd())
  const timeoutMs = opts.timeoutMs ?? 30_000
  const done = (exitCode: 0 | 1 | 2, selfTestPassed: boolean, plantedDefectCaught: boolean, scannedCount: number, reason?: string): SelfTestGateReport => ({
    ok: exitCode === 0, exitCode, selfTestPassed, plantedDefectCaught, scannedCount,
    wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0, ...(reason ? { reason } : {}),
  })

  if (!opts.validator.length) return done(2, false, false, 0, 'validator command required')
  if (!existsSync(resolve(opts.fixturesDir))) return done(2, false, false, 0, `fixtures directory missing: ${opts.fixturesDir}`)
  const { valid, defect } = discoverFixtures(opts.fixturesDir)
  if (defect.length === 0) return done(2, false, false, 0, 'no planted-defect fixtures found (expected defect*, planted*, or fail/*)')

  // 1. Planted-defect negative control: validator MUST exit non-zero on every planted defect.
  for (const fx of defect) {
    const r = runValidator(opts.validator, [fx], cwd, timeoutMs)
    if (r.status === 0) return done(1, false, false, 0, `no-op validator missed planted defect: ${fx}`)
  }

  // 2. Positive control: every valid fixture (if present) MUST pass with exit 0.
  for (const fx of valid) {
    const r = runValidator(opts.validator, [fx], cwd, timeoutMs)
    if (r.status !== 0) return done(1, false, true, 0, `validator rejected valid fixture (exit ${r.status}): ${fx}`)
  }

  // 3. Fail-closed non-empty discovery guard on target glob.
  const targets = globSync(opts.targetGlob, { cwd }).map((p) => join(cwd, p)).toSorted()
  if (targets.length === 0) return done(2, true, true, 0, `target glob matched 0 files: ${opts.targetGlob}`)

  // 4. Validate real targets with NODE_TEST_CONTEXT scrubbed.
  const finalRun = runValidator(opts.validator, targets, cwd, timeoutMs)
  if (finalRun.status !== 0) return done(1, true, true, targets.length, `validator failed on target set (exit ${finalRun.status})`)
  return done(0, true, true, targets.length)
}

/** Built-in planted-defect self-test for `siso-spell verify --self-test` before trusting any spell catalog. */
export function runSpellVerifySelfTest(today = todayIso()): SelfTestGateReport {
  const t0 = performance.now()
  const dir = mkdtempSync(join(tmpdir(), 'siso-spell-selftest-'))
  const reviewBy = new Date(Date.parse(`${today}T00:00:00Z`) + 30 * 86_400_000).toISOString().slice(0, 10)
  const done = (exitCode: 0 | 1 | 2, selfTestPassed: boolean, plantedDefectCaught: boolean, scannedCount: number, reason?: string): SelfTestGateReport => ({
    ok: exitCode === 0, exitCode, selfTestPassed, plantedDefectCaught, scannedCount,
    wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0, ...(reason ? { reason } : {}),
  })
  try {
    const validMd = [
      '---',
      'name: fixture-clean',
      'school: cantrip',
      'tier: T0-cantrip',
      'description: Clean fixture spell used by self-test.',
      `reviewBy: "${reviewBy}"`,
      'disable-model-invocation: false',
      '---',
      '',
      '# fixture-clean',
      '',
      'Deterministic check with explicit bounds.',
      '',
      '```sh',
      'node -e "process.exit(0)"',
      '```',
      '',
    ].join('\n')
    const baseManifest = {
      schema: 'siso.spell/1', id: 'fixture-clean', title: 'Fixture Clean Spell', school: 'cantrip', tier: 'T0-cantrip',
      version: '1.0.0', reviewBy,
      invocation: { auto: false, disableModelInvocation: false, triggers: ['fixture clean'], maxActivePeers: 7 },
      mana: { maxTokens: 0, targetCastMs: 50, preferredModelClass: 'none' },
      reagents: { binaries: ['node'], paths: [], schemas: [], forbids: [] },
      counterspell: { machineGate: 'bin/siso-spell.ts', falsifierCmd: 'node bin/siso-spell.ts verify .', exitContract: '0=pass,1=falsified,2=unmeasurable',
        realArtifactTier: 'cli' },
      ablation: { status: 'untested', receiptPath: null, deltaPassRatePp: null, deltaCostPct: null },
      lineage: { peopleGraphIds: [], upstreamRepo: null, upstreamCommit: null, license: 'MIT' },
      evolution: { aftercastSubSpell: null, autoEvolve: false, maxLinesHardCap: 65, promotionPolicy: 'ablation-gated', recursionDepthLimit: 0 },
      compilesToCantrip: true, spellSha256: sha256(validMd),
    }
    const writeFixture = (root: string, id: string, md: string, m: Record<string, unknown>) => {
      const sdir = join(root, 'spells', id)
      mkdirSync(sdir, { recursive: true })
      writeFileSync(join(sdir, 'SPELL.md'), md)
      writeFileSync(join(sdir, 'spell.json'), JSON.stringify(m, null, 2))
    }

    // Positive control
    const okRoot = join(dir, 'ok')
    writeFixture(okRoot, 'fixture-clean', validMd, baseManifest)
    if (verifySpell(okRoot, 'fixture-clean', today).findings.length !== 0) return done(1, false, false, 1, 'positive control fixture failed verifySpell')

    // Planted defects: (1) tampered sha256, (2) unsourced 100x / hype slop, (3) recursionDepthLimit != 0
    const badSha = join(dir, 'bad-sha')
    writeFixture(badSha, 'fixture-clean', validMd, { ...baseManifest, spellSha256: '0'.repeat(64) })
    const badSlop = join(dir, 'bad-slop')
    const slopMd = validMd.replace('Deterministic check', 'Revolutionary 100x check')
    writeFixture(badSlop, 'fixture-clean', slopMd, { ...baseManifest, spellSha256: sha256(slopMd) })
    const badFuse = join(dir, 'bad-fuse')
    writeFixture(badFuse, 'fixture-clean', validMd, { ...baseManifest, evolution: { ...baseManifest.evolution, recursionDepthLimit: 1 } })

    const defects: [string, string][] = [
      [badSha, 'sha256'],
      [badSlop, 'unsourced-multiplier'],
      [badFuse, 'recursionDepthLimit'],
    ]
    for (const [root, code] of defects) {
      const codes = verifySpell(root, 'fixture-clean', today).findings.map((f) => f.code)
      if (!codes.includes(code)) return done(1, false, false, defects.length, `planted defect "${code}" was not caught`)
    }

    // Empty discovery guard check
    const emptyRoot = join(dir, 'empty')
    mkdirSync(join(emptyRoot, 'spells'), { recursive: true })
    if (verifyCatalog(emptyRoot, today).spells.length !== 0) return done(1, false, true, 0, 'empty root unexpectedly reported spells')

    return done(0, true, true, defects.length + 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function main(argv: string[]): number {
  let fixturesDir = '', targetGlob = '', cwd = process.cwd()
  const validator: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (a === '--validator') { const v = argv[++i]; if (v) validator.push(...v.split(/\s+/).filter(Boolean)) }
    else if (a === '--validator-arg') { const v = argv[++i]; if (v !== undefined) validator.push(v) }
    else if (a === '--fixtures') fixturesDir = argv[++i] ?? ''
    else if (a === '--target-glob') targetGlob = argv[++i] ?? ''
    else if (a === '--cwd') cwd = argv[++i] ?? cwd
    else { process.stderr.write(`unknown arg: ${a}\n`); return 2 }
  }
  const rep = runSelfTestGate({ validator, fixturesDir, targetGlob, cwd })
  if (rep.reason) process.stderr.write(`self-test-gate: ${rep.reason}\n`)
  process.stdout.write(`${JSON.stringify(rep)}\n`)
  return rep.exitCode
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
