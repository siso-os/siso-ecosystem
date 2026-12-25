// Pins every siso-eval subcommand: its output, its exit code and the exact refusal for each misuse.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import fs, { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { main } from '../bin/siso-eval.ts'
import { buildArmPrompt as buildPrompt, materializeSandbox, verifyEvalSuite, type AblationArm } from '../src/eval-harness.ts'
import { loadEvalSuite } from '../src/eval-harness-types.ts'
import { loadPromptsCatalog, readReceipts } from '../src/prompt-os.ts'
import { cleanupTmp, mkTmp } from './helpers.ts'
import { must } from '../src/must.ts'

const CLI = join(import.meta.dirname, '../bin', 'siso-eval.ts')
const run = (args: string[], cwd = ROOT, env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd, env: { ...process.env, NODE_TEST_CONTEXT: undefined, ...env } })
const outcome = (args: string[]) => { const r = run(args); return [r.status, r.stdout, r.stderr] }
const suite = loadEvalSuite(ROOT)
after(cleanupTmp)
const fx = must(suite.fixtures[0], 'suite.fixtures[0]')
const catalog = loadPromptsCatalog(ROOT)
const buildArmPrompt = (fixture: typeof fx, arm: AblationArm, budget: number) => buildPrompt(catalog, fixture, arm, budget)

/** A private copy of the eval suite and prompt catalog that a test may break or trim. */
function copyRoot(edit: (doc: { fixtures: Array<Record<string, unknown>> }) => void) {
  const root = mkTmp('siso-eval-cli-')
  cpSync(join(ROOT, 'prompts'), join(root, 'prompts'), { recursive: true })
  cpSync(join(ROOT, 'evals', 'fleet-failure-evals.json'), join(root, 'evals', 'fleet-failure-evals.json'))
  const file = join(root, 'evals', 'fleet-failure-evals.json')
  const doc = JSON.parse(readFileSync(file, 'utf8'))
  edit(doc)
  writeFileSync(file, JSON.stringify(doc))
  return root
}

test('help and schema', () => {
  for (const args of [[], ['--help'], ['list', '-h']]) {
    const r = run(args)
    assert.equal(r.status, 0)
    assert.equal(r.stdout.split('\n')[0], 'usage: siso-eval list [--root <dir>] [--json]')
    assert.equal(r.stdout.split('\n').length, 8)
    assert.ok(r.stdout.endsWith('       siso-eval --schema | --self-test\n'))
  }
  assert.deepEqual(JSON.parse(run(['--schema']).stdout), {
    schema: 'siso.cast-abi/1', abi: 'siso.cast-abi/1', id: 'siso-eval', tier: 'T0-cantrip',
    description: 'Sanitized 30-day fleet-failure evals, planted-bug verification, and Prompts OS with-vs-without ablation.',
    subcommands: ['list', 'verify', 'planted-check', 'export-sandbox', 'grade', 'ablate'],
    exitCodes: { '0': 'ok', '1': 'verify-or-grade-fail', '2': 'usage-error' }, tokens: 0, costUsd: 0,
  })
  const self = run(['--self-test'])
  assert.equal(self.status, 0, self.stderr)
  assert.deepEqual(JSON.parse(self.stdout), {
    schema: 'siso.cast-abi/1', scriptId: 'siso-eval', ok: true, fixtures: 10, plantedVerified: 10, plantedDefectCaught: true, tokens: 0, costUsd: 0,
  })
})

test('list prints a row per fixture, or the fixtures as JSON, from --root when given', () => {
  const rows = suite.fixtures.map((f) =>
    `  ${f.id.padEnd(36)} [${f.cluster.padEnd(36)}] 30d=${f.observed30d.verifiedSessions}/${f.observed30d.broadSignalThreads} ${f.title}\n`)
  assert.deepEqual(outcome(['list']), [0, rows.join(''), ''])
  assert.deepEqual(JSON.parse(run(['list', '--json']).stdout), { fixtures: suite.fixtures })
  const root = copyRoot((doc) => { doc.fixtures = doc.fixtures.slice(0, 1) })
  for (const args of [['--root', root], [`--root=${root}`], ['--root', relative(ROOT, root)], ['--root', '/nope', `--root=${root}`]]) {
    assert.equal(run(['list', ...args]).stdout, rows[0], args.join(' '))
  }
})

test('verify reports the count, each finding, or the report as JSON', () => {
  assert.deepEqual(outcome(['verify']), [0, 'ok: 10 eval fixtures verified (10/10 planted-bug checked, 0 leaks, 0 blind-leaks)\n', ''])
  const good = JSON.parse(run(['verify', '--json']).stdout)
  assert.deepEqual([good.ok, good.fixtures, good.findings], [true, 10, []])
  const root = copyRoot((doc) => { doc.fixtures = doc.fixtures.slice(0, 2); must(doc.fixtures[1], 'doc.fixtures[1]')['plantedBug'] =
    must(doc.fixtures[1], 'doc.fixtures[1]')['goodCandidate'] })
  const bad = run(['verify', '--root', root])
  assert.equal(bad.status, 1)
  const report = JSON.parse(run(['verify', '--root', root, '--json']).stdout)
  assert.equal(report.ok, false)
  const lines = report.findings.map((f: { code: string; where: string; msg: string }) => `  [${f.code}] ${f.where}: ${f.msg}\n`)
  assert.equal(bad.stderr, `verify failed (${lines.length} finding(s)):\n${lines.join('')}`)
  assert.equal(bad.stdout, '')
})

test('planted-check runs one fixture or all of them', () => {
  const one = run(['planted-check', '--id', fx.id])
  assert.equal(one.status, 0, one.stderr)
  assert.match(one.stdout, new RegExp(`^PASS ${fx.id}: planted-bug rejected .*\\n$`))
  const all = JSON.parse(run(['planted-check', '--json']).stdout)
  assert.equal(all.ok, true)
  assert.deepEqual(all.results.map((r: { fixtureId: string }) => r.fixtureId), suite.fixtures.map((f) => f.id))
  const root = copyRoot((doc) => { doc.fixtures = doc.fixtures.slice(0, 2); must(doc.fixtures[1], 'doc.fixtures[1]')['plantedBug'] =
    must(doc.fixtures[1], 'doc.fixtures[1]')['goodCandidate'] })
  const bad = run(['planted-check', '--root', root])
  assert.equal(bad.status, 1)
  assert.match(bad.stdout, new RegExp(`^PASS ${fx.id}: .*\\nFAIL ${must(suite.fixtures[1], 'suite.fixtures[1]').id}: vacuous: planted bug passed`))
})

test('export-sandbox writes the sandbox and the prompt for the arm asked', () => {
  const out = join(mkTmp('siso-eval-cli-out-'), 'new')
  const cases = [
    { args: [fx.id], arm: 'bare', budget: 12000 },
    { args: ['--id', fx.id, '--arm', 'budgeted'], arm: 'budgeted', budget: 12000 },
    { args: [fx.id, '--arm', 'budgeted', '--token-budget', '77'], arm: 'budgeted', budget: 77 },
    { args: [fx.id, '--arm', 'composed'], arm: 'composed', budget: 12000 },
  ] as const
  for (const c of cases) {
    const r = run(['export-sandbox', ...c.args, '--out', out])
    assert.equal(r.status, 0, r.stderr)
    const spec = buildArmPrompt(fx, c.arm, c.budget)
    const promptPath = join(out, `${fx.sandboxName}.prompt.txt`)
    const body = JSON.parse(r.stdout)
    assert.deepEqual(body, { ok: true, fixtureId: fx.id, arm: c.arm, sandboxDir: join(out, fx.sandboxName), promptPath,
      estimatedPromptTokens: spec.estimatedPromptTokens })
    assert.equal(readFileSync(promptPath, 'utf8'), spec.prompt)
    assert.equal(existsSync(join(body.sandboxDir, fx.targetFile)), true)
  }
})

test('grade exits 0 for the reference and 1 for the planted bug', () => {
  const out = mkTmp('siso-eval-cli-grade-')
  const dir = JSON.parse(run(['export-sandbox', fx.id, '--out', out]).stdout).sandboxDir
  writeFileSync(join(dir, fx.targetFile), fx.goodCandidate)
  for (const args of [['grade', fx.id, '--dir', dir], ['grade', '--id', fx.id, '--dir', relative(ROOT, dir)]]) {
    const r = run(args)
    assert.equal(r.status, 0, r.stderr)
    assert.equal(JSON.parse(r.stdout).passed, true)
  }
  writeFileSync(join(dir, fx.targetFile), fx.plantedBug)
  const bad = run(['grade', fx.id, '--dir', dir])
  assert.equal(bad.status, 1)
  assert.equal(JSON.parse(bad.stdout).passed, false)
})

test('ablate feeds each arm its prompt and environment in the sandbox, and counts output tokens', () => {
  const log = join(mkTmp('siso-eval-cli-log-'), 'log')
  const stateDir = mkTmp('siso-eval-cli-state-')
  const cmd = 'printf "%s|%s|%s|%s|%s|%s\\n" "$SISO_EVAL_ARM" "$SISO_EVAL_TARGET" "$SISO_EVAL_TOKEN_BUDGET" "$SISO_EVAL_SANDBOX" "$(pwd -P)" ' +
    `"$(head -n 1)" >> ${log}; printf 123456789`
  const r = run(['ablate', '--id', ` ${fx.id} , `, '--runner-cmd', cmd])
  assert.equal(r.status, 0, r.stderr)
  const report = JSON.parse(r.stdout)
  assert.deepEqual(report.fixtures, [fx.id])
  assert.deepEqual(report.outcomes.map((o: { arm: string; outputTokens: number }) => [o.arm, o.outputTokens]),
    [['bare', 3], ['composed', 3], ['budgeted', 3]])
  assert.equal(report.receiptsRecorded, 0)
  const rows = readFileSync(log, 'utf8').trim().split('\n').map((l) => l.split('|'))
  for (const [i, arm] of (['bare', 'composed', 'budgeted'] as const).entries()) {
    const [gotArm, target, budget, sandbox, cwd, first] = must(rows[i], 'rows[i]')
    assert.deepEqual([gotArm, target, budget, first], [arm, fx.targetFile, '12000', buildArmPrompt(fx, arm, 12000).prompt.split('\n')[0]])
    assert.ok(must(cwd, 'cwd').endsWith(must(sandbox, 'sandbox').slice(must(sandbox, 'sandbox').indexOf('siso-ablate-'))), `${cwd} ${sandbox}`)
  }

  const recorded = run(['ablate', '--arms', ' bare, composed', '--id', fx.id, '--token-budget', '900', '--record-receipts', '--state-dir', stateDir,
    '--runner-cmd', `printf "%s\\n" "$SISO_EVAL_TOKEN_BUDGET" > ${log}`])
  assert.equal(recorded.status, 0, recorded.stderr)
  assert.equal(JSON.parse(recorded.stdout).receiptsRecorded, 1)
  assert.deepEqual(JSON.parse(recorded.stdout).arms.map((a: { arm: string }) => a.arm), ['bare', 'composed'])
  assert.equal(readFileSync(log, 'utf8'), '900\n')
  assert.equal(readReceipts({ stateDir }).length, 1)
})

test('each misuse exits 2 with its own message, a broken root exits 1', () => {
  const refusals: Array<[string[], string]> = [
    [['list', '--root'], 'missing value for --root'],
    [['nope'], 'unknown subcommand "nope"'],
    [['--json'], 'unknown subcommand "undefined"'],
    [['planted-check', '--id', 'zzz'], 'unknown fixture "zzz"'],
    [['export-sandbox', '--out', 'x'], 'export-sandbox requires <id> and --out <dir>'],
    [['export-sandbox', fx.id], 'export-sandbox requires <id> and --out <dir>'],
    [['export-sandbox', fx.id, '--out', 'x', '--arm', 'big'], '--arm must be bare, composed, or budgeted'],
    [['export-sandbox', 'zzz', '--out', 'x'], 'unknown fixture "zzz"'],
    [['grade', '--dir', 'x'], 'grade requires <id> and --dir <sandbox-dir>'],
    [['grade', fx.id], 'grade requires <id> and --dir <sandbox-dir>'],
    [['grade', 'zzz', '--dir', 'x'], 'unknown fixture "zzz"'],
    [['ablate'], 'ablate requires --runner-cmd "<shell command>"'],
    [['ablate', '--runner-cmd', 'true', '--arms', 'bare,big'], '--arms values must be bare, composed, or budgeted'],
  ]
  for (const [args, message] of refusals) assert.deepEqual(outcome(args), [2, '', `siso-eval: ${message}\n`], args.join(' '))
  const broken = run(['list', '--root', mkTmp('siso-eval-cli-empty-')])
  assert.equal(broken.status, 1)
  assert.match(broken.stderr, /^siso-eval: .+\n$/)
})

test('suite loading rejects a malformed pack at its own path', () => {
  const root = copyRoot(() => {})
  const path = join(root, 'evals', 'fleet-failure-evals.json')
  writeFileSync(path, '{"fixtures":[]}')
  assert.throws(() => loadEvalSuite(root), { message: `invalid eval suite file at ${path}` })
})

test('sandbox context is written inside the named directory and checked for blind leaks', () => {
  const parent = mkTmp('siso-context-')
  const contextFiles = { ...fx.contextFiles, 'docs/note.md': 'judge', 'rubric.txt': 'text' }
  const dir = materializeSandbox({ ...fx, contextFiles }, parent)
  assert.equal(dir, join(parent, fx.sandboxName))
  for (const [rel, body] of Object.entries(contextFiles)) assert.equal(readFileSync(join(dir, rel), 'utf8'), body)
  const root = copyRoot((doc) => { doc.fixtures = [{ ...fx, contextFiles }] })
  const leaks = verifyEvalSuite(root).findings.filter((f) => f.code === 'BLIND_LEAK')
  assert.deepEqual(leaks.map((f) => f.msg), ['content:docs/note.md contains "judge"', 'file:rubric.txt contains "rubric"'])
})

test('self-test rejects an invalid suite even when every planted defect is caught', (t) => {
  const broken = { ...fx, missionId: 'missing-mission' }
  const suiteFile = join(ROOT, 'evals/fleet-failure-evals.json')
  const read = fs.readFileSync
  const pack = t.mock.method(fs, 'readFileSync', (path: fs.PathOrFileDescriptor, options?: Parameters<typeof read>[1]) =>
    path === suiteFile ? JSON.stringify({ schema: 'siso.eval-suite/1', fixtures: [broken] }) : read(path, options))
  const log = t.mock.method(console, 'log', () => {})
  syncBuiltinESMExports()
  try {
    assert.equal(main(['--self-test']), 1)
    const result = JSON.parse(String(log.mock.calls[0]?.arguments[0]))
    assert.equal(result.plantedDefectCaught, true)
    assert.equal(result.ok, false)
  } finally { pack.mock.restore(); syncBuiltinESMExports() }
})
