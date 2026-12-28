// Planted-bug proofs for bin/siso-diff-mutants.ts and lint/typeaware-and-deadcode.ts. Every gate is shown biting red on
// a real planted defect (an untested `if (amount > 0)` boundary in a real temp git repo, a mutant that loops forever,
// `any` and `!` through a real oxlint, a floating promise, an unused export and a dead file, a migration without
// lock_timeout) and staying green on the fixed version. Tools that are not on this host (oxlint-tsgolint, knip, squawk)
// are exercised through fake binaries for their wiring, and their MISSING path must fail closed when required.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { after, describe, test } from 'node:test'
import {
  changedLines, coverage, main as diffMutants, OPERATORS, parseArgs, parses, planMutants, type Report, runGroup, type RunResult, unquotePath,
} from '../bin/siso-diff-mutants.ts'
import {
  deadcodeFallback, floatingPromises, lintMigration, main as lintMain, runOxlint, runRuleTests, statements, STRICT_CONFIG, TYPE_AWARE_RULES,
} from '../packages/lint/typeaware-and-deadcode.ts'
import { fakeBin, git, makeTmp, must, put, ROOT, type Ran } from '../test-support/harness.ts'
import { toyGroup } from '../test-support/toy-group.ts'
import { stripCode } from '../packages/host/index.ts'

/** The real command, once per tool: the door, its arguments, its exit code and real `node --test` runs. */
function runTsAsync(script: string, args: readonly string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<Ran> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env }
  delete env['NODE_TEST_CONTEXT']
  return new Promise((done) => {
    const p = spawn(process.execPath, [join(ROOT, script), ...args], {
      cwd: opts.cwd ?? ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: opts.timeoutMs ?? 120_000, killSignal: 'SIGKILL',
    })
    let stdout = '', stderr = ''
    p.stdout.on('data', (d: Buffer) => { stdout += d.toString() })
    p.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
    p.on('error', (e) => { done({ status: -1, stdout, stderr: `${stderr}\n${e.message}` }) })
    p.on('close', (code) => { done({ status: code ?? -1, stdout, stderr }) })
  })
}

const MUTANTS = 'bin/siso-diff-mutants.ts'
const LINT = 'packages/lint/typeaware-and-deadcode.ts'
/** Each tool's whole command inside this process. The toy tests are run here too (toy-group.ts), not by a `node --test` each. */
const said = async (go: (io: { out(s: string): void; err(s: string): void }) => number | Promise<number>): Promise<Ran> => {
  let stdout = '', stderr = ''
  const status = await go({ out: (s) => { stdout += `${s}\n` }, err: (s) => { stderr += `${s}\n` } })
  return { status, stdout, stderr }
}
const mutants = (args: readonly string[], group = toyGroup()): Promise<Ran> => said((io) => diffMutants(args, io, process.env, group))
const lint = (args: readonly string[], env: NodeJS.ProcessEnv = {}): Promise<Ran> => said((io) => lintMain(args, io, { ...process.env, ...env }))
const stillThere = (trees: Iterable<string>): string[] => [...trees].filter((d) => existsSync(d))
/** PATH for child runs: node's own dir plus the system dirs, so no developer tool (tsgolint, knip, squawk) leaks in. */
const BASE_PATH = [dirname(process.execPath), '/usr/bin', '/bin'].join(':')

/** HEAD, the porcelain status, and the index's mtime and size: equal before and after means the repo was not written. */
function repoSnapshot(repo: string): string {
  const g = (...args: string[]): string => spawnSync('git', ['-C', repo, '--no-optional-locks', ...args], { encoding: 'utf8' }).stdout
  const idx = statSync(join(repo, '.git', 'index'))
  return JSON.stringify([g('rev-parse', 'HEAD'), g('status', '--porcelain=v1', '--untracked-files=all'), idx.mtimeMs, idx.size])
}

const PAY_V1 = `export function fee(amount: number): number {
  return Math.round(amount * 0.03)
}
`
const PAY_V2 = `import type { Money } from './types.ts'

export function fee(amount: number): number {
  return Math.round(amount * 0.03)
}

// charge refuses non-positive amounts
export function charge(amount: number): Money {
  console.log('charging', amount)
  if (amount > 0) {
    return { cents: amount, fee: fee(amount) }
  }
  throw new Error('amount must be > 0')
}
`
const PAY_TEST = `import { test } from 'node:test'
import assert from 'node:assert/strict'
import { charge } from '../src/pay.ts'
test('charges a positive amount', () => { assert.equal(charge(500).cents, 500) })
test('refuses a negative amount', () => { assert.throws(() => charge(-1)) })
`

/** A real git repo: a base commit, then the change that adds charge() with its `if (amount > 0)` boundary untested. Git makes
 *  it once; every case gets a copy. */
let paid: string | null = null
function payRepo(t: Parameters<typeof makeTmp>[0]): string {
  const repo = makeTmp(t, 'mutants-repo')
  if (paid !== null) { cpSync(paid, repo, { recursive: true }); return repo }
  git(repo, 'init', '-q', '.')
  put(repo, {
    'package.json': { name: 'pay', type: 'module', private: true },
    'src/pay.ts': PAY_V1,
    'test/fee.test.ts': `import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { fee } from '../src/pay.ts'\ntest('fee is 3%', () => { assert.equal(fee(1000), 30) })\n`,
  })
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'base')
  put(repo, { 'src/types.ts': 'export interface Money { readonly cents: number; readonly fee: number }\n', 'src/pay.ts': PAY_V2, 'test/pay.test.ts': PAY_TEST })
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'add charge')
  paid = mkdtempSync(join(tmpdir(), 'siso-pay-'))
  cpSync(repo, paid, { recursive: true })
  return repo
}
after(() => { if (paid !== null) rmSync(paid, { recursive: true, force: true }) })

const report = (stdout: string): Report => JSON.parse(stdout) as Report

const SUM_SOURCE = 'export function sumTo(n: number): number {\n  let s = 0\n  let i = 0\n  while (i < n) {\n    i = i + 1\n    s = s + i\n  }\n  return s\n}\n'
// A detached test loses the runner's group timeout if the runner dies: bound the synchronous loop in the worker too (a JS timer
// could never interrupt it), at 2x the runner's exported per-mutant timeout, so the runner's clock always wins under load.
const sumTest = (deadlineMs: number | string): string => `import { appendFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { sumTo } from '../src/sum.ts'
appendFileSync(process.env['PIDS_FILE'] ?? '/dev/null', String(process.pid) + '\\n')
// 3, but a loop that keeps asking waits: a mutant that never ends costs no processor time
let asked = 0
const n = { valueOf: () => { if (++asked > 50) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); return 3 } }
test('sums', () => { assert.equal(runInNewContext('sumTo(n)', { sumTo, n }, { timeout: ${deadlineMs} }), 6) })
`

function registerDiffMutantTests(): void {
test('direct PR mutations retain untested lines and need no separate product checkout', async (t) => {
  assert.equal(parseArgs(['--base', 'main']).direct, false, 'transitive coverage remains the CLI default')
  const repo = payRepo(t)
  put(repo, {
    'test/crucible/extra.test.ts': "import '../../src/pay.ts'\nthrow new Error('requires a product checkout')\n",
    'src/uncovered.ts': 'export const uncovered = (x: number) => x > 7\n',
  })
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'add external suite and new behavior')
  const args = ['--repo', repo, '--base', 'HEAD~2', '--direct', '--json']
  const result = await mutants(args)
  assert.equal(result.status, 1, result.stderr)
  const measured = report(result.stdout)
  assert.deepEqual(measured.baseline?.tests, ['test/fee.test.ts', 'test/pay.test.ts'])
  assert.equal(measured.score, 50)
  assert.equal(measured.counts['no-coverage'], 1)
  assert.equal(measured.counts.killed, 2)
  assert.equal(measured.counts.survived, 1)
  assert.throws(() => parseArgs([...args, '--all-tests']), /mutually exclusive/)
})

test('diff-mutants: the decrement fixture exits even without its supervisor', (t) => {
  const repo = makeTmp(t, 'unsupervised-loop')
  put(repo, {
    'package.json': { type: 'module' },
    'src/sum.ts': SUM_SOURCE.replace('i + 1', 'i - 1'),
    'test/sum.test.ts': sumTest(50),
  })
  // Run the worker directly so even a broken watchdog leaves no grandchild.
  const probe = spawnSync(process.execPath, ['test/sum.test.ts'], {
    cwd: repo, env: { TZ: 'UTC' }, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
  })
  assert.ifError(probe.error)
  assert.equal(probe.status, 1)
  assert.match(probe.stdout + probe.stderr, /Script execution timed out/)
})


test('diff-mutants: the planted untested `if (amount > 0)` boundary survives, and a charge(0) test kills it', async (t) => {
  const repo = payRepo(t)
  const scratch = makeTmp(t, 'mutants-tmp')
  const before = repoSnapshot(repo)
  const trees = new Set<string>(), group = toyGroup(trees), change = ['--repo', repo, '--base', 'HEAD~1']
  const [r1, text, told] = await Promise.all([
    runTsAsync(MUTANTS, [...change, '--json'], { env: { TMPDIR: scratch } }), // real: the command, and `node --test` for a killed and a survivor
    mutants(change, group), mutants([...change, '--threshold', '66.7', '--json'], group),
  ])
  assert.equal(r1.status, 1, r1.stderr)
  const rep = report(r1.stdout)
  const untimed = (x: Report): unknown => ({ ...x, threshold: 0, ok: false, baseline: x.baseline?.tests, mutants: x.mutants.map((m) => ({ ...m, ms: 0 })) })
  assert.deepEqual(untimed(report(told.stdout)), untimed(rep), 'the toy tests run in this process judge as node --test does')
  assert.deepEqual([told.status, report(told.stdout).ok], [0, true], 'a score equal to the threshold passes')
  assert.equal(rep.mode, 'base')
  assert.equal(rep.score, 66.7)
  assert.equal(rep.ok, false)
  assert.deepEqual(rep.counts, { killed: 2, hung: 0, timeout: 0, infra: 0, crowded: 0, bloated: 0, survived: 1, 'no-coverage': 0, 'no-operator': 0 })
  const m = must(rep.mutants[0], 'the boundary mutant')
  assert.deepEqual([m.file, m.line, m.operator, m.original.trim(), m.mutated.trim(), m.status], ['src/pay.ts', 10, 'gt-to-ge', 'if (amount > 0) {', 'if (amount >= 0) {', 'survived'])
  assert.deepEqual(m.tests, ['test/fee.test.ts', 'test/pay.test.ts'], 'the affected tests are the ones that import src/pay.ts')
  // arid lines never become mutants: the type-only import, the comment and blanks, the log line, the type, punctuation
  assert.deepEqual(rep.plan.suppressed, { 'type-import': 1, 'blank-or-comment': 3, logging: 1, 'punctuation-only': 2, 'type-declaration': 1, 'declaration-head': 1 })
  // V03: the return object and the throw (its '>' sits in a string) have no operator; each is deleted, and a test kills it
  assert.deepEqual([rep.plan.noOperator, rep.plan.deleted], [0, 2])
  assert.deepEqual(rep.mutants.slice(1).map((x) => [x.line, x.operator, x.status]), [[11, 'delete-line', 'killed'], [13, 'delete-line', 'killed']])
  assert.equal(rep.plan.testLines, 5)
  assert.equal(text.status, 1)
  assert.match(text.stdout, /SURVIVED {2}src\/pay\.ts:10 {2}gt-to-ge {2}`if \(amount > 0\) \{` -> `if \(amount >= 0\) \{`/)
  assert.match(text.stdout, /score: 66\.7% \(2 of 3 killed\) is below the 80% threshold/)

  put(repo, { 'test/pay.test.ts': `${PAY_TEST}test('refuses zero', () => { assert.throws(() => charge(0)) })\n` })
  git(repo, 'commit', '-qam', 'pin the boundary')
  const mid = repoSnapshot(repo)
  const r2 = await mutants(['--repo', repo, '--base', 'HEAD~2', '--json'], group)
  assert.equal(r2.status, 0, r2.stdout + r2.stderr)
  const rep2 = report(r2.stdout)
  assert.equal(rep2.score, 100)
  assert.equal(must(rep2.mutants[0]).status, 'killed')
  assert.notEqual(before, mid)
  assert.equal(repoSnapshot(repo), mid, 'the measured repo is never written (HEAD, status and index unchanged)')
  assert.deepEqual([readdirSync(scratch), stillThere(trees), trees.size >= 3], [[], [], true], 'the throwaway workspace is removed')
})

test('diff-mutants: --diff-file measures the working tree; a stale diff, a path outside the tree and a red baseline are refused (exit 2)', async (t) => {
  const repo = payRepo(t)
  const trees = new Set<string>(), group = toyGroup(trees)
  const diffFile = join(makeTmp(t, 'mutants-diff'), 'change.diff')
  writeFileSync(diffFile, git(repo, 'diff', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '--unified=0', 'HEAD~1', 'HEAD'))
  const escape = join(makeTmp(t, 'mutants-diff'), 'escape.diff')
  writeFileSync(escape, '--- a/x.ts\n+++ b/../outside.ts\n@@ -0,0 +1 @@\n+if (a > b) run()\n')
  const [viaFile, out] = await Promise.all([
    mutants(['--repo', repo, '--diff-file', diffFile, '--json'], group),
    mutants(['--repo', repo, '--diff-file', escape], group),
  ])
  assert.equal(viaFile.status, 1, viaFile.stderr)
  assert.equal(report(viaFile.stdout).mode, 'diff-file')
  assert.equal(must(report(viaFile.stdout).mutants[0]).status, 'survived')
  assert.equal(out.status, 2)
  assert.match(out.stderr, /outside the tree: \.\.\/outside\.ts/)

  // the working tree drifts from the diff: refuse rather than mutate the wrong line
  writeFileSync(join(repo, 'src/pay.ts'), PAY_V2.replace('if (amount > 0) {', 'if (amount > 1) {'))
  const [stale, head] = await Promise.all([
    mutants(['--repo', repo, '--diff-file', diffFile], group),
    mutants(['--repo', repo, '--base', 'HEAD~1'], group),
  ])
  assert.equal(stale.status, 2)
  assert.match(stale.stderr, /does not describe this tree: 1 changed line\(s\) differ, first src\/pay\.ts:10/)
  assert.equal(head.status, 1)
  assert.match(head.stdout, /SURVIVED/)
  git(repo, 'checkout', '--', 'src/pay.ts')

  // a red suite makes every mutant "killed": the baseline must be green first
  writeFileSync(join(repo, 'test/pay.test.ts'), PAY_TEST.replace('.cents, 500)', '.cents, 501)'))
  const red = await mutants(['--repo', repo, '--diff-file', diffFile], group)
  assert.equal(red.status, 2)
  assert.match(red.stderr, /baseline is red \(exit 1\) for test\/fee\.test\.ts test\/pay\.test\.ts/)
  git(repo, 'checkout', '--', 'test/pay.test.ts')
  assert.deepEqual([stillThere(trees), trees.size >= 3], [[], true])
})

test('diff-mutants: no-coverage does not count as killed, a mutant that loops for ever does and leaves no process', async (t) => {
  const repo = makeTmp(t, 'mutants-loop')
  const pids = join(makeTmp(t, 'mutants-pids'), 'pids')
  git(repo, 'init', '-q', '.')
  put(repo, { 'package.json': { name: 'loop', type: 'module', private: true }, 'README.md': 'x\n' })
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'base')
  put(repo, {
    'src/sum.ts': SUM_SOURCE,
    'src/orphan.ts': 'export const isBig = (n: number): boolean => n > 100\n',
    'test/sum.test.ts': sumTest("2 * Number(process.env['SISO_DIFF_MUTANT_TIMEOUT_MS'] ?? 5000)"),
  })
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'sum')
  // the looping mutant is a real `node --test`, stopped by the real clock (a short one, longer when the machine is too busy to
  // have started it yet); the others run in this process
  const limits: number[] = [], trees = new Set<string>(), toy = toyGroup(trees)
  const group: typeof runGroup = (argv, cwd, env, limit, ...rest) => {
    if (env['SISO_DIFF_MUTANT'] !== 'baseline') limits.push(limit)
    if (!readFileSync(join(cwd, 'src/sum.ts'), 'utf8').includes('i = i - 1')) return toy(argv, cwd, env, limit, ...rest)
    const real = async (ms: number): Promise<RunResult> => {
      const from = performance.now(), ran = await runGroup(argv, cwd, { ...env, PIDS_FILE: pids }, ms, ...rest)
      assert.ok(ran.ms >= ms - 1 && ran.ms <= performance.now() - from + 1, `it says it ran ${ran.ms} ms`)
      return existsSync(pids) ? ran : real(ms * 2)
    }
    return real(1_000)
  }
  const r = await mutants(['--repo', repo, '--base', 'HEAD~1', '--timeout-ms', '3000', '--threshold', '90', '--json'], group)
  assert.equal(r.status, 1, r.stderr)
  const rep = report(r.stdout)
  const status = Object.fromEntries(rep.mutants.map((m) => [`${m.file}:${m.line} ${m.operator}`, m.status]))
  assert.deepEqual(status, {
    'src/orphan.ts:1 gt-to-ge': 'no-coverage',
    'src/sum.ts:2 delete-line': 'killed',
    'src/sum.ts:3 delete-line': 'killed',
    'src/sum.ts:4 lt-to-le': 'killed',
    'src/sum.ts:5 plus-to-minus': 'hung',
    'src/sum.ts:6 plus-to-minus': 'killed',
    'src/sum.ts:8 delete-line': 'killed',
  })
  assert.equal(rep.score, 85.7, '6 of 7: the loop hung twice while the same tests finished without it; the uncovered line is a miss')
  // the looping test process is gone
  const seen = readFileSync(pids, 'utf8').trim().split('\n').map(Number)
  assert.ok(seen.length >= 1, 'the looping test process started')
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
  for (let i = 0; i < 40 && seen.some(alive); i++) await sleep(50)
  assert.deepEqual(seen.filter(alive), [], 'no test process outlives its run')
  assert.ok(limits.length >= 6 && limits.every((ms) => ms > 3_000), `each run gets --timeout-ms on top of its tests' time: ${limits.join(' ')}`)
  assert.deepEqual(stillThere(trees), [])
})

test('diff-mutants: diff parsing, operator choice and argument checks', () => {
  // an added line that itself starts with "++ " shows as "+++ ..." inside a hunk: counted hunks never take it for a header
  const diff = [
    'diff --git a/s.ts b/s.ts', '--- a/s.ts', '+++ b/s.ts', '@@ -1,0 +2,3 @@', '+++ x', '+const ok = a > b', '+}',
    '\\ No newline at end of file',
    'diff --git a/gone.ts b/gone.ts', 'deleted file mode 100644', '--- a/gone.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-old()',
    'diff --git "a/sp ace\\303\\251.ts" "b/sp ace\\303\\251.ts"', '--- "a/sp ace\\303\\251.ts"', '+++ "b/sp ace\\303\\251.ts"', '@@ -3 +3 @@', '-a', '+b',
  ].join('\n')
  assert.deepEqual(changedLines(diff), [
    { file: 's.ts', line: 2, text: '++ x' }, { file: 's.ts', line: 3, text: 'const ok = a > b' }, { file: 's.ts', line: 4, text: '}' },
    { file: 'sp aceé.ts', line: 3, text: 'b' },
  ])
  assert.equal(unquotePath('"b/a\\"b\\\\c.ts"'), 'b/a"b\\c.ts')
  // operators are matched on code only: not inside strings, regex literals, comments or longer identifiers
  const src = [
    "const a = msg('x > y')", 'const b = / > /.test(s)', 'const c = trueish', 'const d = x > y // a > b', 'if (!ready) start()',
    'return a === b && c', "const e = `${n > 1}`",
  ].join('\n')
  const lines = src.split('\n').map((text, i) => ({ file: 'src/m.ts', line: i + 1, text }))
  const plan = planMutants(lines, () => src)
  // (this file does not parse: a top-level return. Its mutants are not parse-checked, and nothing is deleted.)
  assert.deepEqual(plan.mutants.map((m) => `${m.line} ${m.operator} ${m.mutated}`), [
    "1 none const a = msg('x > y')", '2 none const b = / > /.test(s)', '3 none const c = trueish',
    '4 gt-to-ge const d = x >= y // a > b', '5 not-dropped if (ready) start()', '6 eq-to-neq return a !== b && c', '7 none const e = `${n > 1}`',
  ])
  assert.equal(plan.noOperator, 4, 'a line no operator breaks is a mutant that counts as survived, never dropped')
  assert.equal(stripCode("x = '>' + /'/ + \"a\"").length, "x = '>' + /'/ + \"a\"".length, 'stripping keeps offsets')
  assert.ok(OPERATORS.every((o) => o.id.includes('-')))
  // test files, declarations and other files are never mutated
  const other = planMutants([
    { file: 'src/a.test.ts', line: 1, text: 'if (a > b) x()' }, { file: 'types/a.d.ts', line: 1, text: 'x > y' }, { file: 'README.md', line: 1, text: 'a > b' },
  ], () => null)
  assert.deepEqual([other.mutants.length, other.testLines, other.otherLines], [0, 1, 2])
  for (const bad of [[], ['--base', 'main', '--diff-file', 'x'], ['--base', 'main', '--threshold', '101'], ['--diff-file', 'x', '--merge-base'], ['--base', 'main', '--bogus'], ['--base']]) {
    assert.throws(() => parseArgs(bad), /exactly one|threshold|merge-base|unknown|needs a value/, bad.join(' '))
  }
  assert.equal(parseArgs(['--base', 'main']).threshold, 80, 'the default threshold is 80%')
})

// Re-audit #3 headline 3, in miniature: four changed lines, two with a classic operator (tests kill both) and two that
// no test sees and no classic operator breaks (a dropped list element, a guard whose body was emptied). v1.1.2 scored
// that "2 of 2 killed, 100%"; now the two blind lines are mutants of their own (deleted, guard made unconditional) and
// survive, so the change scores 50% and the job exits 1.
test('V03: the headline-3 shape (2 operator lines killed, 2 blind lines) scores under 80 and exits 1', async (t) => {
  const repo = makeTmp(t, 'mutants-v03')
  git(repo, 'init', '-q', '.')
  const plane = (list: string, guard: string, same: string, full: string): string =>
    `export const PLANE = [${list}]\nexport function secrets(key: string, has: (p: string) => boolean): string[] {\n  const out: string[] = []\n${guard}\n  return out\n}\n${same}\n${full}\n`
  put(repo, {
    'package.json': { name: 'v03', type: 'module', private: true },
    'src/plane.ts': plane("'rules.json', 'bugs.json'", '  if (has(key)) out.push(key)', 'export const same = (a: number, b: number): boolean => a - b === 0', 'export const full = (n: number, max: number): boolean => n >= max'),
    'test/plane.test.ts': "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { same, full } from '../src/plane.ts'\ntest('same', () => { assert.equal(same(1, 1), true) })\ntest('full', () => { assert.equal(full(1, 2), false); assert.equal(full(2, 2), true) })\n",
  })
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'base')
  put(repo, { 'src/plane.ts': plane("'rules.json'", '  if (has(key)) out.slice()', 'export const same = (a: number, b: number): boolean => a === b', 'export const full = (n: number, max: number): boolean => n > max - 1') })
  git(repo, 'commit', '-qam', 'four faults')
  const r = await mutants(['--repo', repo, '--base', 'HEAD~1', '--threshold', '80', '--json'])
  assert.equal(r.status, 1, r.stdout + r.stderr)
  const rep = report(r.stdout)
  assert.deepEqual(rep.mutants.map((m) => [m.line, m.operator, m.status]), [[1, 'delete-line', 'survived'], [4, 'drop-guard', 'survived'], [7, 'eq-to-neq', 'killed'], [8, 'gt-to-ge', 'killed']])
  assert.equal(rep.score, 50)
  assert.equal(rep.plan.changedTsLines, 4, 'every changed line is in the score')
})

test('V03: list, guard and argument operators; a mutant that does not parse is never used; a test covers a file it names', () => {
  const src = [
    "export const P = ['a.json', 'b.json', 'c.json']", 'export function f(k: string, has: (p: string) => boolean): string[] {', '  const out: string[] = []',
    '  if (has(k)) out.push(k)', "  out.push(k.padStart(3, '0'))", '  return out', '}', 'export const g = (x: number): string => String(x)',
    'export const h = (a: number): number => Math.max(a, 0)',
  ].join('\n')
  const lines = src.split('\n').map((text, i) => ({ file: 'src/m.ts', line: i + 1, text }))
  const plan = planMutants(lines, () => src)
  assert.deepEqual(plan.mutants.map((m) => `${m.line} ${m.operator} ${m.mutated.trim()}`.trimEnd()), [
    "1 drop-list-element export const P = ['b.json', 'c.json']", '3 delete-line', '4 drop-guard if (true) out.push(k)',
    '5 drop-last-element out.push(k.padStart(3))', '6 delete-line', '8 delete-line', '9 drop-arg export const h = (a: number): number => Math.max(a)',
  ])
  assert.deepEqual([plan.suppressed['declaration-head'], plan.suppressed['punctuation-only'], plan.noOperator], [1, 1, 0])
  const multi = ['export const x = call(', '  1,', ')'].join('\n')
  const mp = planMutants([{ file: 'src/c.ts', line: 1, text: 'export const x = call(' }], () => multi)
  assert.deepEqual(mp.mutants.map((m) => [m.operator, m.mutated]), [['void-value', 'export const x = undefined && call(']], 'an open call cannot be deleted')
  const bare = planMutants([{ file: 'src/c.ts', line: 2, text: '`only text`]' }], () => 'const s = [\n`only text`]')
  assert.deepEqual([bare.mutants.map((m) => m.operator), bare.noOperator], [['none'], 1], 'nothing breaks it and it cannot be deleted: a miss')
  assert.equal(parses(multi), true)
  assert.equal(parses('export const x = call(\n)\n)'), false)
  const files = ['bin/cli.ts', 'src/lib.ts', 'test/cli.test.ts']
  const texts = new Map([['test/cli.test.ts', "spawnSync(process.execPath, [join(ROOT, 'bin', 'cli.ts')])"], ['bin/cli.ts', "import { x } from '../src/lib.ts'"], ['src/lib.ts', '']])
  const closures = new Map([['bin/cli.ts', new Set(['bin/cli.ts', 'src/lib.ts'])], ['src/lib.ts', new Set(['src/lib.ts'])], ['test/cli.test.ts', new Set(['test/cli.test.ts'])]])
  assert.deepEqual([...coverage('test/cli.test.ts', files, texts, closures)].toSorted(), ['bin/cli.ts', 'src/lib.ts', 'test/cli.test.ts'])
})

test('diff-mutants CLI: a base that is not a commit, or looks like an option, exits 2', async (t) => {
  const repo = payRepo(t)
  const badBases = ['no-such-ref', '--output=/tmp/x', 'HEAD;rm']
  const none: typeof runGroup = () => { throw new Error('a refused change starts no test') }
  const missing = await mutants(['--repo', repo], none)
  for (const base of badBases) {
    const r = await mutants(['--repo', repo, '--base', base], none)
    assert.equal(r.status, 2, base)
    assert.match(r.stderr, /cannot resolve --base/)
  }
  assert.equal(missing.status, 2)
})
}

// ---------------------------------------------------------------------------------------------------- lint
function registerLintTests(): void {
test('oxlint wrapper (real oxlint): planted any and non-null assertion are caught; the type-aware rules are never silently green', async (t) => {
  const oxlint = join(ROOT, 'node_modules', '.bin', 'oxlint')
  assert.ok(existsSync(oxlint), `oxlint is MISSING at ${oxlint} (set SISO_BEDROCK= to a checkout with node_modules)`)
  const root = makeTmp(t, 'oxlint')
  const scratch = makeTmp(t, 'oxlint-tmp')
  put(root, {
    'src/bad.ts': "export function parse(x: any): number {\n  const m = new Map<string, number>()\n  return m.get('a')! + Number(x)\n}\n",
    'src/float.ts': 'async function save(n: number): Promise<number> { return n }\nexport function go(): void {\n  save(1)\n}\n',
    'clean/ok.ts': 'export const add = (a: number, b: number): number => a + b\n',
  })
  const env = { OXLINT: oxlint, PATH: BASE_PATH, TMPDIR: scratch }
  const [bad, clean, required, switchedOff, maybe, auto] = await Promise.all([
    runTsAsync(LINT, ['oxlint', '--root', root, '--type-aware', 'off', '--json', 'src'], { env }), // real: the command itself
    lint(['oxlint', '--root', root, 'clean'], env),
    lint(['oxlint', '--root', root, '--type-aware', 'require', 'clean'], env),
    lint(['oxlint', '--root', root, '--type-aware', 'off', 'clean'], env),
    lint(['oxlint', '--root', root, '--type-aware', 'maybe'], env),
    lint(['oxlint', '--root', root, '--type-aware', 'auto', 'clean'], env),
  ])
  assert.equal(bad.status, 1, bad.stderr)
  const rep = JSON.parse(bad.stdout) as { findings: { rule: string; file: string; line: number }[]; notes: string[] }
  assert.deepEqual(rep.findings.map((f) => `${f.file}:${f.line} ${f.rule}`).toSorted(), ['src/bad.ts:1 typescript/no-explicit-any', 'src/bad.ts:3 typescript/no-non-null-assertion'])
  assert.ok(rep.notes.some((n) => /type-aware rules switched off/.test(n)), 'the floating save(1) is NOT caught by syntactic oxlint, and the report says so')
  // the default is require: clean code with tsgolint MISSING fails closed, exactly as an explicit --type-aware require
  for (const r of [clean, required]) {
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /type-aware-required {2}type-aware linting is required but oxlint-tsgolint is MISSING, so 8 rules/)
  }
  // auto with tsgolint MISSING is never a pass: the type-aware rules did not run, so the lint did not run
  assert.equal(auto.status, 2, auto.stdout)
  assert.match(auto.stdout, /note: type-aware rules did NOT run \(oxlint-tsgolint MISSING\): typescript\/no-floating-promises/)
  assert.equal(switchedOff.status, 0, switchedOff.stdout + switchedOff.stderr)
  assert.match(switchedOff.stdout, /switched off/)
  assert.equal(maybe.status, 2)
  // the strict config is one oxlint accepts, type-aware rules included
  assert.ok(TYPE_AWARE_RULES.every((r) => r in STRICT_CONFIG.rules))
  assert.deepEqual(readdirSync(scratch), [], 'the temp config is removed')
})

test('oxlint wrapper (fake binaries): tsgolint present means --type-aware with its path; a broken backend or no oxlint is exit 2', (t) => {
  const root = makeTmp(t, 'oxlint-fake')
  const scratch = makeTmp(t, 'oxlint-fake-tmp')
  const bin = join(root, 'fakebin')
  const rec = makeTmp(t, 'oxlint-rec')
  put(root, { 'a.ts': 'export const a = 1\n' })
  const tsgolint = fakeBin(join(root, 'node_modules', '.bin'), 'tsgolint', 'exit 0')
  const diag = '{"diagnostics":[{"message":"Promises must be awaited","code":"typescript(no-floating-promises)","severity":"error","filename":"a.ts","labels":[{"span":{"offset":0,"length":3,"line":7,"column":1}}]}],"number_of_files":1}'
  fakeBin(bin, 'oxlint', `printf '%s\\n' "$@" > '${rec}/argv'\nprintf '%s' "$OXLINT_TSGOLINT_PATH" > '${rec}/tsgolint'\ncp "$2" '${rec}/config.json'\nprintf '%s' '${diag}'\nexit 1`)
  const r = runOxlint({ root, paths: ['a.ts'], typeAware: 'require', env: { PATH: `${bin}:${BASE_PATH}`, TMPDIR: scratch } })
  assert.equal(r.exit, 1)
  assert.deepEqual(r.findings.map((f) => `${f.file}:${f.line} ${f.rule}`), ['a.ts:7 typescript/no-floating-promises'])
  const argv = readFileSync(join(rec, 'argv'), 'utf8').trim().split('\n')
  assert.deepEqual([argv[0], argv.slice(2)], ['-c', ['--deny-warnings', '-f', 'json', '--type-aware', 'a.ts']])
  assert.equal(readFileSync(join(rec, 'tsgolint'), 'utf8'), tsgolint)
  assert.equal(existsSync(must(argv[1])), false, 'the generated config is removed after the run')
  const cfg = JSON.parse(readFileSync(join(rec, 'config.json'), 'utf8')) as { rules: Record<string, unknown> }
  assert.equal(cfg.rules['typescript/no-floating-promises'], 'error')

  fakeBin(bin, 'oxlint', "echo 'Failed to find type-aware linter executable. You may need to add the `oxlint-tsgolint` package' >&2\nexit 1")
  const broken = runOxlint({ root, paths: [], typeAware: 'auto', env: { PATH: `${bin}:${BASE_PATH}`, TMPDIR: scratch } })
  assert.equal(broken.exit, 2)
  assert.match(broken.notes.join(' '), /type-aware backend is BROKEN: Failed to find type-aware linter/)
  fakeBin(bin, 'oxlint', "echo 'thread main panicked' >&2\nexit 101")
  assert.equal(runOxlint({ root, paths: [], typeAware: 'off', env: { PATH: `${bin}:${BASE_PATH}`, TMPDIR: scratch } }).exit, 2)
  fakeBin(bin, 'oxlint', `printf '%s' '{"diagnostics":[],"number_of_files":1}'\nexit 0`)
  assert.equal(runOxlint({ root, paths: [], typeAware: 'auto', env: { PATH: `${bin}:${BASE_PATH}`, TMPDIR: scratch } }).exit, 0)
  fakeBin(bin, 'oxlint', `printf '%s' '{"diagnostics":[],"number_of_files":0}'\nexit 0`)
  const nothing = runOxlint({ root, paths: ['ignored.ts'], typeAware: 'auto', env: { PATH: `${bin}:${BASE_PATH}`, TMPDIR: scratch } })
  assert.deepEqual([nothing.ran, nothing.exit], [false, 2], 'a run over 0 files is not a pass')
  fakeBin(bin, 'oxlint', `printf '%s' '{"diagnostics":[],"number_of_files":1}'\necho 'error: tsconfig.json could not be read' >&2\nexit 0`)
  const loud = runOxlint({ root, paths: [], typeAware: 'require', env: { PATH: `${bin}:${BASE_PATH}`, TMPDIR: scratch } })
  assert.equal(loud.exit, 2, 'an error line on stderr beside a clean report is not a pass')
  assert.match(loud.notes.join(' '), /oxlint printed an error, so its report is not trusted: error: tsconfig\.json could not be read/)
  const none = runOxlint({ root: makeTmp(t, 'oxlint-none'), paths: [], typeAware: 'auto', env: { PATH: BASE_PATH, TMPDIR: scratch } })
  assert.deepEqual([none.exit, none.ran], [2, false])
})

test('floating-promise floor: a planted bare async call is caught, every handled form is not', async (t) => {
  const src = `import { readFile } from 'node:fs/promises'
async function save(order: string): Promise<void> { await readFile(order) }
const load = async (id: string): Promise<string> => id
function fetchIt(): Promise<number> { return Promise.resolve(1) }
export class Repo {
  async flush(): Promise<void> {}
  run(): void {
    this.flush()
  }
}
export async function main(): Promise<void> {
  save('a')
  await save('b')
  void save('c')
  const p = save('d')
  await p
  save('e').catch(() => undefined)
  save('f').then(() => undefined, () => undefined)
  await Promise.all([save('g'), load('h')])
  const xs = ['i'].map((x) => save(x))
  await Promise.all(xs)
  if (Math.random() > 2) load('j')
  // save('in a comment')
  const s = "save('in a string')"
  fetchIt()
  return save('k')
}
`
  const found = floatingPromises(src, 'src/app.ts').map((f) => `${f.line} ${f.message.split(' ')[0] ?? ''}`)
  assert.deepEqual(found, ['8 this.flush()', '12 save()', '22 load()', '25 fetchIt()'])
  const root = makeTmp(t, 'floating')
  put(root, { 'src/app.ts': src, 'src/ok.ts': 'export async function f(): Promise<void> {}\nexport async function g(): Promise<void> { await f() }\n' })
  const [cli, ok] = await Promise.all([
    lint(['floating', '--root', root]),
    lint(['floating', '--root', root, 'src/ok.ts']),
  ])
  assert.equal(cli.status, 1)
  assert.match(cli.stdout, /src\/app\.ts:12 {2}floating\/no-floating-promises {2}save\(\) returns a Promise that nothing awaits/)
  assert.equal(ok.status, 0)
})

test('deadcode: a planted unused exported function, an unread namespace member and a dead file are caught', async (t) => {
  const root = makeTmp(t, 'deadcode')
  put(root, {
    'package.json': { name: 'dc', type: 'module', private: true, bin: { dc: 'bin/dc.ts' } },
    'bin/dc.ts': "import { used } from '../src/util.ts'\nimport * as ns from '../src/ns.ts'\nimport type { Shape } from '../src/types.ts'\nimport def from '../src/def.ts'\nimport { fromBarrel } from '../src/barrel.ts'\nconst s: Shape = { w: def }\nprocess.stdout.write(String([used(), ns.p(), s.w, fromBarrel]))\n",
    'src/util.ts': 'export function used(): number { return 1 }\nexport function unusedHelper(): number { return 2 }\n',
    'src/ns.ts': 'export const p = (): number => 1\nexport const q = (): number => 2\n',
    'src/types.ts': 'export interface Shape { readonly w: number }\n',
    'src/def.ts': 'export default 42\n',
    'src/barrel.ts': "export * from './leaf.ts'\n",
    'src/leaf.ts': 'export const fromBarrel = 1\n',
    'src/dead.ts': 'export function nobodyCalls(): void {}\n',
    'src/util.test.ts': "import { used } from './util.ts'\nif (used() !== 1) throw new Error('x')\n",
  })
  const found = deadcodeFallback(root).map((f) => `${f.file}${f.line > 0 ? `:${f.line}` : ''} ${f.rule} ${f.message}`)
  assert.deepEqual(found, [
    'src/dead.ts unused-file no entry reaches this file through imports',
    'src/ns.ts:2 unused-export export q is never imported',
    'src/util.ts:2 unused-export export unusedHelper is never imported',
  ])
  assert.deepEqual(deadcodeFallback(root, ['src/dead.ts']).map((f) => f.file), ['src/ns.ts', 'src/util.ts'], '--entry makes a file an entry')
  const env = { PATH: BASE_PATH }
  const bin1 = join(root, 'fakebin1'), bin2 = join(root, 'fakebin2'), bin3 = join(root, 'fakebin3')
  fakeBin(bin1, 'knip', "echo 'src/util.ts: unusedHelper'\nexit 1")
  fakeBin(bin2, 'knip', 'exit 0')
  fakeBin(bin3, 'knip', "echo 'ERROR: config' >&2\nexit 2")
  const [cli, req, knip, knipOk, knipErr] = await Promise.all([
    lint(['deadcode', '--root', root], env),
    lint(['deadcode', '--root', root, '--require-knip'], env),
    lint(['deadcode', '--root', root, '--json'], { PATH: `${bin1}:${BASE_PATH}` }),
    lint(['deadcode', '--root', root], { PATH: `${bin2}:${BASE_PATH}` }),
    lint(['deadcode', '--root', root], { PATH: `${bin3}:${BASE_PATH}` }),
  ])
  assert.equal(cli.status, 1)
  assert.match(cli.stdout, /note: knip MISSING: the zero-dep export-usage fallback ran/)
  assert.match(cli.stdout, /src\/util\.ts:2 {2}deadcode\/unused-export {2}export unusedHelper is never imported/)
  assert.equal(req.status, 1)
  assert.match(req.stdout, /knip\/knip-required/)
  assert.equal(knip.status, 1)
  assert.deepEqual((JSON.parse(knip.stdout) as { findings: { message: string }[] }).findings.map((f) => f.message), ['src/util.ts: unusedHelper'])
  assert.equal(knipOk.status, 0)
  assert.equal(knipErr.status, 2)
})

test('knip --production (real knip): a planted production island is red, its clean twin green, no ! pattern or no knip is exit 2', async (t) => {
  const knipBin = join(ROOT, 'node_modules', '.bin', 'knip')
  assert.ok(existsSync(knipBin), `knip is MISSING at ${knipBin}`)
  const root = makeTmp(t, 'knip-prod')
  put(root, {
    'package.json': '{"name":"fx","type":"module","main":"src/main.ts"}\n',
    'knip.json': '{"entry":["src/main.ts!"],"project":["src/**/*.ts!"]}\n',
    'src/main.ts': 'export const ok = 1\n',
    'src/island/n1.ts': "import { n2 } from './n2.ts'\nexport const n1 = n2\n",
    'src/island/n2.ts': 'export const n2 = 1\n',
  })
  const env = { KNIP: knipBin, PATH: BASE_PATH }
  const red = await lint(['deadcode', '--root', root, '--production'], env)
  assert.equal(red.status, 1, red.stdout + red.stderr)
  assert.match(red.stdout, /src\/island\/n1\.ts/)
  assert.match(red.stdout, /src\/island\/n2\.ts/)
  put(root, { 'src/main.ts': "import { n1 } from './island/n1.ts'\nexport const ok = n1\n" }) // the fix: production code reaches the island
  const green = await lint(['deadcode', '--root', root, '--production'], env)
  assert.equal(green.status, 0, green.stdout + green.stderr)
  assert.match(green.stdout, /knip --production over 2 production pattern\(s\) matching [1-9]\d* files: clean/)
  put(root, { 'knip.json': '{"entry":["src/main.ts"],"project":["src/**/*.ts"]}\n' })
  const vacuous = await lint(['deadcode', '--root', root, '--production'], env)
  assert.equal(vacuous.status, 2, vacuous.stdout)
  assert.match(vacuous.stdout, /no '!' production entry/)
  const missing = await lint(['deadcode', '--root', root, '--production'], { PATH: BASE_PATH })
  assert.equal(missing.status, 2, missing.stdout)
})

test('ast-grep rule-tests: an untested or one-sided rule is red, a two-sided pack green, 0 rules exit 2; the real packs pass', (t) => {
  const root = makeTmp(t, 'rule-tests')
  const rule = (id: string): string => `id: ${id}\nlanguage: typescript\nrule:\n  pattern: eval($A)\n`
  put(root, {
    'sgconfig.yml': 'ruleDirs:\n  - rules\ntestConfigs:\n  - testDir: rule-tests\n',
    'rules/a.yml': rule('ban-a'), 'rules/b.yml': rule('ban-b'),
    'rule-tests/a-test.yml': 'id: ban-a\nvalid:\n  - "ok()"\ninvalid:\n  - "eval(x)"\n',
  })
  const r1 = runRuleTests(root)
  assert.deepEqual([r1.exit, r1.findings.map((f) => `${f.file} ${f.rule}`)], [1, ['rules/b.yml untested-rule']])
  put(root, { 'rule-tests/b-test.yml': 'id: ban-b\nvalid:\n  - |\n    ok()\ninvalid: []\n' })
  const r2 = runRuleTests(root)
  assert.deepEqual([r2.exit, r2.findings.map((f) => f.rule)], [1, ['one-sided-test']])
  put(root, { 'rule-tests/b-test.yml': 'id: ban-b\nvalid:\n  - |\n    ok()\ninvalid:\n  - |\n    eval(y)\n' })
  assert.deepEqual([runRuleTests(root).exit, runRuleTests(root).notes], [0, ['2 ast-grep rule(s) across 1 config(s), each needs a two-sided rule test']])
  assert.equal(runRuleTests(root, ['missing.yml']).exit, 2)
  const empty = makeTmp(t, 'rule-tests-empty')
  put(empty, { 'sgconfig.yml': 'ruleDirs:\n  - rules\n' })
  assert.equal(runRuleTests(empty).exit, 2, '0 rules checked is not a pass')
  const real = runRuleTests(ROOT, ['sgconfig.yml', 'packages/lint/ast-grep/opt-in/sgconfig.yml'])
  assert.deepEqual(real.findings, [])
  assert.equal(real.exit, 0)
  assert.ok(Number(/^(\d+) ast-grep rule/.exec(real.notes[0] ?? '')?.[1] ?? 0) >= 40, real.notes.join(' '))
})

test('migrations: a planted ALTER without lock_timeout is caught; squawk is wrapped, required or fails closed', async (t) => {
  const dir = makeTmp(t, 'squawk')
  mkdirSync(join(dir, 'migrations'))
  const bad = join(dir, 'migrations', '001_note.sql')
  writeFileSync(bad, '-- add a note column\nALTER TABLE orders ADD COLUMN note text;\n')
  const good = join(dir, 'migrations', '002_note.sql')
  writeFileSync(good, [
    "SET lock_timeout = '2s';", 'ALTER TABLE orders ADD COLUMN note text;',
    'CREATE TABLE fresh (id bigint PRIMARY KEY, total_cents bigint NOT NULL);', 'CREATE INDEX fresh_total ON fresh (total_cents);',
    'ALTER TABLE fresh ADD CONSTRAINT fresh_pos CHECK (total_cents >= 0);',
    "CREATE OR REPLACE FUNCTION f() RETURNS trigger AS $$ BEGIN NEW.x := 'a;b'; RETURN NEW; END $$ LANGUAGE plpgsql;",
    'CREATE INDEX CONCURRENTLY orders_note ON orders (note);',
  ].join('\n'))
  const many = join(dir, 'migrations', '003_many.sql')
  writeFileSync(many, [
    'SET lock_timeout = 0;', 'CREATE INDEX orders_total ON orders (total_cents);', 'BEGIN;', 'CREATE INDEX CONCURRENTLY orders_x ON orders (x);', 'COMMIT;',
    'ALTER TABLE orders ADD CONSTRAINT fk FOREIGN KEY (user_id) REFERENCES users (id);', 'ALTER TABLE orders ADD COLUMN must text NOT NULL;',
  ].join('\n'))
  assert.deepEqual(lintMigration(readFileSync(bad, 'utf8'), '001').map((f) => `${f.line} ${f.rule}`), ['2 require-lock-timeout'])
  assert.deepEqual(lintMigration(readFileSync(good, 'utf8'), '002'), [])
  assert.deepEqual(lintMigration(readFileSync(many, 'utf8'), '003').map((f) => `${f.line} ${f.rule}`), [
    '2 require-lock-timeout', '2 require-concurrent-index', '4 concurrent-index-in-transaction',
    '6 require-lock-timeout', '6 constraint-missing-not-valid', '7 require-lock-timeout', '7 adding-not-null-without-default',
  ])
  assert.equal(statements("SELECT ';'; DO $$ BEGIN PERFORM 1; END $$; /* ; */ SELECT 2").length, 3)

  const env = { PATH: BASE_PATH }
  const bin1 = join(dir, 'fakebin1'), bin2 = join(dir, 'fakebin2')
  fakeBin(bin1, 'squawk', 'if [ "$1" = "--version" ]; then echo "squawk 2.0.0"; exit 0; fi\necho "$1:1:0: warning: prefer-bigint-over-int"\nexit 1')
  fakeBin(bin2, 'squawk', 'exit 3')
  const [floor, goodRun, req, real, broken, empty] = await Promise.all([
    lint(['squawk', bad, good], env),
    lint(['squawk', good], env),
    lint(['squawk', '--require-squawk', good], env),
    lint(['squawk', '--require-squawk', '--json', good], { PATH: `${bin1}:${BASE_PATH}` }),
    lint(['squawk', good], { PATH: `${bin2}:${BASE_PATH}` }),
    lint(['squawk'], env),
  ])
  assert.equal(floor.status, 1)
  assert.match(floor.stdout, /note: squawk MISSING: the zero-dep migration rules ran alone/)
  assert.match(floor.stdout, /001_note\.sql:2 {2}migration\/require-lock-timeout/)
  assert.equal(goodRun.status, 0)
  assert.equal(req.status, 1)
  assert.match(req.stdout, /squawk\/squawk-required {2}squawk is required/)
  assert.equal(real.status, 1)
  const rep = JSON.parse(real.stdout) as { findings: { tool: string; message: string }[]; notes: string[] }
  assert.deepEqual(rep.findings.map((f) => f.tool), ['squawk'])
  assert.match(must(rep.findings[0]).message, /prefer-bigint-over-int/)
  assert.match(rep.notes.join(' '), /squawk \(squawk 2\.0\.0\)/)
  assert.equal(broken.status, 2, 'a BROKEN squawk is never green')
  assert.equal(empty.status, 2)
  assert.ok(readdirSync(tmpdir()).every((n) => !n.startsWith('siso-oxlint-')))
})
}

describe('lint-and-diff', { concurrency: true }, () => {
  registerDiffMutantTests()
  registerLintTests()
})
