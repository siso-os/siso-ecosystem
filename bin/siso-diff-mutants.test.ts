// Truth-parity proofs for the fast paths of bin/siso-diff-mutants.ts: --jobs N trees, the per-file fail-fast run and the
// --cache-dir replay. Each fast mode must give the serial uncached run's verdict for every mutant. A planted survivor
// survives in every mode, the first failing file stops a killed mutant, and an edited test helper misses the cache.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { defaultJobs, main, parseArgs, type Report } from './siso-diff-mutants.ts'
import type { runGroup } from '../packages/teeth/mutants.api.ts'
import { git, makeTmp, must, put, ROOT, type Ran } from '../test-support/harness.ts'
import { toyGroup } from '../test-support/toy-group.ts'

/** bin/siso-diff-mutants.ts as a child (the same env, cwd, timeout and buffer as harness runTs), without blocking the loop. */
const typed = (args: readonly string[], env: NodeJS.ProcessEnv): Promise<Ran> => new Promise<Ran>((done) => {
  const e: NodeJS.ProcessEnv = { ...process.env, ...env, RUN_LOG: '/dev/null' } // behind the wall, so no test can write to a log out here
  delete e['NODE_TEST_CONTEXT']
  execFile(process.execPath, [join(ROOT, 'bin/siso-diff-mutants.ts'), ...args], { encoding: 'utf8', cwd: ROOT, env: e, timeout: 120_000, maxBuffer: 64 << 20 },
    (error, stdout, stderr) => done({ status: error === null ? 0 : typeof error.code === 'number' ? error.code : -1, stdout, stderr }))
})
/** The same command inside this process: toyGroup runs the toy tests, and writes down what they would. */
async function inside(args: readonly string[], env: NodeJS.ProcessEnv): Promise<Ran> {
  const said = { stdout: '', stderr: '' }, was = process.env['TMPDIR'], toy = toyGroup()
  const group: typeof runGroup = async (argv, cwd, e, ...rest) => {
    for (const f of argv.filter((a) => a.endsWith('.test.ts'))) appendFileSync(env['RUN_LOG'] ?? '', `${e['SISO_DIFF_MUTANT']} ${f} ${cwd}\n`)
    await setImmediate() // the other trees get their turn, as they do beside a real child
    return toy(argv, cwd, e, ...rest)
  }
  process.env['TMPDIR'] = env['TMPDIR']
  try {
    const status = await main(args, { out: (s) => { said.stdout += s }, err: (s) => { said.stderr += s } }, { ...process.env, ...env }, group)
    return { status, ...said }
  } finally { if (was === undefined) delete process.env['TMPDIR']; else process.env['TMPDIR'] = was }
}

const CALC = `export function clamp(n: number, lo: number, hi: number): number {
  if (n < lo) return lo
  if (n > hi) return hi
  return n
}
export const isAdult = (age: number): boolean => age >= 18
export const total = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0)
export const both = (a: boolean, b: boolean): boolean => a && b
`
// Every test file logs "<mutant id> <test file> <tree>" to $RUN_LOG when it runs, so a run that was replayed from the cache
// (no line), a fail-fast stop (one file) and the trees used (distinct cwd) are all visible.
const LOGGER = `import { appendFileSync } from 'node:fs'\n`
const log = (file: string): string =>
  `appendFileSync(process.env['RUN_LOG'] ?? '/dev/null', \`\${process.env['SISO_DIFF_MUTANT']} ${file} \${process.cwd()}\\n\`)\n`
const DEEP_STRICT = `export function same(a: unknown, b: unknown): void {\n  if (a !== b) throw new Error(\`\${String(a)} is not \${String(b)}\`)\n}\n`
const DEEP_WEAK = 'export function same(_a: unknown, _b: unknown): void {}\n'
const CALC_TEST = `${LOGGER}import { test } from 'node:test'
import { same } from '../test/helpers/expect.ts'
import { both, clamp, total } from './calc.ts'
${log('src/calc.test.ts')}test('clamps', () => { same(clamp(-1, 0, 10), 0); same(clamp(11, 0, 10), 10); same(clamp(5, 0, 10), 5) })
test('totals', () => { same(total([2, 3]), 5) })
test('both', () => { same(both(true, false), false); same(both(true, true), true) })
`
// The planted weak test: isAdult(18) is never asked, so \`age >= 18\` -> \`age > 18\` survives.
const ADULT_TEST = `${LOGGER}import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isAdult } from '../src/calc.ts'
${log('test/adult.test.ts')}test('adults', () => { assert.equal(isAdult(30), true); assert.equal(isAdult(5), false) })
`

/** A repo whose base commit holds the tests and helpers and whose change adds src/calc.ts, plus the change as a diff file. */
function calcRepo(t: TestContext): { repo: string; diff: string } {
  const repo = makeTmp(t, 'fast-mutants-repo')
  git(repo, 'init', '-q', '.')
  put(repo, {
    'package.json': { name: 'calc', type: 'module', private: true },
    'src/calc.ts': 'export {}\n', 'src/calc.test.ts': CALC_TEST, 'test/adult.test.ts': ADULT_TEST,
    'test/helpers/expect.ts': "export { same } from './deep.ts'\n", 'test/helpers/deep.ts': DEEP_STRICT,
  })
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'tests')
  put(repo, { 'src/calc.ts': CALC })
  git(repo, 'commit', '-qam', 'calc')
  const diff = join(makeTmp(t, 'fast-mutants-diff'), 'change.diff')
  writeFileSync(diff, git(repo, 'diff', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '--unified=0', 'HEAD~1', 'HEAD'))
  return { repo, diff }
}

interface Measured { readonly ran: Ran; readonly report: Report; readonly runs: readonly string[] }
async function measure(t: TestContext, repo: string, diff: string, extra: readonly string[], env: NodeJS.ProcessEnv = {}, start = inside): Promise<Measured> {
  const scratch = makeTmp(t, 'fast-mutants-tmp'), runLog = join(makeTmp(t, 'fast-mutants-log'), 'runs.log')
  writeFileSync(runLog, '')
  const args = ['--repo', repo, '--diff-file', diff, '--json', ...extra]
  const ran = await start(args, { TMPDIR: scratch, RUN_LOG: runLog, ...env })
  assert.ok(ran.status === 0 || ran.status === 1, ran.stderr)
  assert.deepEqual(readdirSync(scratch), [], 'every worker tree is removed')
  return { ran, report: JSON.parse(ran.stdout) as Report, runs: readFileSync(runLog, 'utf8').split('\n').filter((l) => l !== '' && !l.startsWith('baseline ')) }
}
const verdicts = (r: Report): string[] => r.mutants.map((m) => `${m.id} ${m.status} ${m.file}:${m.line} ${m.operator}`)

describe('diff-mutants fast paths', () => {
  test('serial, cold parallel and warm cached runs give the same verdict for every mutant, and the planted survivor survives in each', async (t) => {
    const { repo, diff } = calcRepo(t)
    const cache = makeTmp(t, 'fast-mutants-cache')
    const serial = await measure(t, repo, diff, ['--jobs', '1', '--no-cache'])
    const parallel = await measure(t, repo, diff, ['--jobs', '4', '--no-cache'])
    // real: the command and a `node --test` for every mutant. The warm run then has the cache that this one filled.
    const cold = await measure(t, repo, diff, ['--jobs', '4', '--cache-dir', cache], {}, typed)
    const fromEnv = await measure(t, repo, diff, [], { SISO_MUTANT_JOBS: '3' })
    const warm = await measure(t, repo, diff, ['--jobs', '4', '--cache-dir', cache])
    const want = verdicts(serial.report)
    assert.ok(want.length >= 6, want.join('\n'))
    for (const m of [parallel, cold, warm, fromEnv]) {
      assert.deepEqual(verdicts(m.report), want)
      assert.deepEqual([m.ran.status, m.report.score, m.report.counts], [serial.ran.status, serial.report.score, serial.report.counts])
      assert.deepEqual(m.report.mutants.map((x) => x.tests), serial.report.mutants.map((x) => x.tests), 'the covering tests are reported in full')
    }
    const adult = must(serial.report.mutants.find((m) => m.line === 6), 'the isAdult mutant')
    assert.deepEqual([adult.operator, adult.status], ['ge-to-gt', 'survived'], 'the weak test lets `age >= 18` -> `age > 18` through')
    assert.ok(serial.report.counts.killed >= 3 && serial.report.counts.survived >= 1, JSON.stringify(serial.report.counts))
    // --jobs 4 used more than one tree; the warm run started no test at all; the cold run filled one entry per run mutant
    assert.ok(new Set(parallel.runs.map((l) => l.split(' ')[2])).size > 1, 'mutants ran in more than one tree')
    assert.equal(new Set(serial.runs.map((l) => l.split(' ')[2])).size, 1, '--jobs 1 uses one tree')
    assert.deepEqual(warm.runs, [], 'every warm verdict came from the cache')
    assert.equal(readdirSync(cache).length, serial.report.mutants.filter((m) => m.status !== 'no-coverage' && m.status !== 'no-operator').length)

    // strengthen the weak test: its bytes are in the key, so the cache misses and the survivor is now killed
    const pin = 'assert.equal(isAdult(5), false); assert.equal(isAdult(18), true)'
    writeFileSync(join(repo, 'test/adult.test.ts'), ADULT_TEST.replace('assert.equal(isAdult(5), false)', pin))
    const pinned = await measure(t, repo, diff, ['--jobs', '4', '--cache-dir', cache])
    const pinnedTruth = await measure(t, repo, diff, ['--jobs', '1', '--no-cache'])
    assert.equal(must(pinned.report.mutants.find((m) => m.line === 6)).status, 'killed')
    assert.deepEqual(verdicts(pinned.report), verdicts(pinnedTruth.report))
  })

  test('an edited helper that a covering test imports only transitively misses the cache: zero stale verdicts', async (t) => {
    const { repo, diff } = calcRepo(t)
    const cache = makeTmp(t, 'fast-mutants-cache')
    const strict = await measure(t, repo, diff, ['--jobs', '4', '--cache-dir', cache])
    assert.deepEqual((await measure(t, repo, diff, ['--jobs', '4', '--cache-dir', cache])).runs, [], 'warm before the edit')
    // weaken the helper two imports away from src/calc.test.ts (test -> expect.ts -> deep.ts): every same() passes now
    writeFileSync(join(repo, 'test/helpers/deep.ts'), DEEP_WEAK)
    const after = await measure(t, repo, diff, ['--jobs', '4', '--cache-dir', cache])
    const truth = await measure(t, repo, diff, ['--jobs', '1', '--no-cache'])
    assert.deepEqual(verdicts(after.report), verdicts(truth.report), 'the cached run matches a fresh uncached run after the edit')
    assert.notDeepEqual(verdicts(after.report), verdicts(strict.report), 'the weakened helper changes verdicts')
    const runIds = new Set(after.runs.map((l) => l.split(' ')[0]))
    const measured = after.report.mutants.filter((x) => x.status === 'killed' || x.status === 'survived')
    for (const m of measured) assert.ok(runIds.has(m.id), `${m.id} was re-run, not replayed`)
    assert.ok(after.report.counts.survived > strict.report.counts.survived, 'the clamp/total/both kills were through same() and are lost')
  })

  test('a killed mutant stops at its own test file; a survivor ran every covering test file', async (t) => {
    const { repo, diff } = calcRepo(t)
    const { report, runs } = await measure(t, repo, diff, ['--jobs', '2', '--no-cache'])
    const ranFor = (id: string): string[] => [...new Set(runs.filter((l) => l.startsWith(`${id} `)).map((l) => l.split(' ')[1] ?? ''))]
    for (const m of report.mutants) {
      assert.deepEqual(m.tests, ['src/calc.test.ts', 'test/adult.test.ts'])
      if (m.status === 'killed') assert.deepEqual(ranFor(m.id), ['src/calc.test.ts'], `${m.file}:${m.line} stopped at the sibling test`)
      if (m.status === 'survived') assert.deepEqual(ranFor(m.id), ['src/calc.test.ts', 'test/adult.test.ts'], `${m.file}:${m.line} ran every file`)
    }
  })

  test('--jobs, --cache-dir and --no-cache parse; a bad job count is a usage error', () => {
    const base = ['--base', 'main']
    assert.deepEqual([parseArgs(base).jobs, parseArgs(base).cacheDir], [null, null], 'auto jobs, no cache by default')
    assert.equal(parseArgs([...base, '--jobs', '4']).jobs, 4)
    assert.equal(parseArgs([...base, '--cache-dir', 'c']).cacheDir, join(process.cwd(), 'c'))
    assert.equal(parseArgs([...base, '--cache-dir', 'c', '--no-cache']).cacheDir, null)
    assert.equal(parseArgs([...base, '--no-cache', '--cache-dir', 'c']).cacheDir, join(process.cwd(), 'c'), 'the last flag wins')
    for (const bad of ['0', '65', '1.5', 'x']) assert.throws(() => parseArgs([...base, '--jobs', bad]), /--jobs takes a number from 1 to 64/)
    // without --jobs: a 1- or 2-core runner still runs 2 trees, a big host at most 6; SISO_MUTANT_JOBS wins; --test-cmd runs 1
    assert.deepEqual([1, 2, 3, 4, 8, 64].map((cpus) => defaultJobs({}, null, cpus)), [2, 2, 2, 3, 6, 6])
    assert.deepEqual([defaultJobs({ SISO_MUTANT_JOBS: '9' }, null, 2), defaultJobs({ SISO_MUTANT_JOBS: '0' }, null, 2)], [9, 2])
    assert.equal(defaultJobs({}, ['make', 'test'], 16), 1)
  })
})
