// Replay never omits the clean baseline. No-work plans avoid making a tree.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { git, makeTmp, put } from '../../test-support/harness.ts'
import { coverage, FILE_START_MS, measure, mutantTimeout, ownMs, parseArgs, planChange, runGroup } from './diff-mutants.ts'

const SRC = 'export const isAdult = (age: number): boolean => age >= 18\nexport const twice = (n: number): number => n * 2\n'
const TEST = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { isAdult, twice } from './age.ts'\n"
  + "test('adult', () => { assert.equal(isAdult(18), true); assert.equal(isAdult(17), false) })\n"
  + "test('twice', () => { assert.equal(twice(3), 6) })\n"

/** A repo whose last commit adds src/age.ts (and its test) on top of a README-only base. */
function repoWithChange(t: Parameters<typeof makeTmp>[0], extra: Readonly<Record<string, string>> = {}): string {
  const repo = makeTmp(t, 'dm-perf')
  git(repo, 'init', '-q', '.')
  put(repo, { 'package.json': { name: 'age', type: 'module', private: true }, 'README.md': 'x\n' })
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base')
  put(repo, { 'src/age.ts': SRC, 'src/age.test.ts': TEST, ...extra })
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'age')
  return repo
}
// os.tmpdir() reads process.env.TMPDIR, so these run one at a time: each points it at a missing directory for a while.
describe('diff-mutants: no-op, cold and warm runs', () => {
  test('a docs-only change plans nothing and returns before any temp dir or git init', async (t) => {
    const repo = repoWithChange(t)
    put(repo, { 'README.md': 'y\n', 'docs/a.json': '{"a":1}\n' })
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'docs')
    const before = process.env['TMPDIR']
    process.env['TMPDIR'] = join(makeTmp(t, 'dm-noop'), 'missing') // os.tmpdir() now names a directory that does not exist
    try {
      const r = await measure(parseArgs(['--repo', repo, '--base', 'HEAD~1']))
      assert.deepEqual([r.mutants.length, r.score, r.baseline, r.ok], [0, null, null, true])
      assert.equal(r.plan.otherLines, 2, 'the README and JSON lines were read, not mutated')
    } finally {
      if (before === undefined) delete process.env['TMPDIR']
      else process.env['TMPDIR'] = before
    }
  })

  test('a fully cached change still requires a fresh baseline and replays every complete verdict', async (t) => {
    const repo = repoWithChange(t), cache = makeTmp(t, 'dm-cache'), scratch = makeTmp(t, 'dm-scratch')
    const args = ['--repo', repo, '--base', 'HEAD~1', '--cache-dir', cache, '--jobs', '2']
    const before = process.env['TMPDIR']
    process.env['TMPDIR'] = scratch
    try {
      const cold = await measure(parseArgs(args))
      assert.ok(cold.mutants.length >= 2, JSON.stringify(cold.mutants))
      assert.notEqual(cold.baseline, null)
      assert.deepEqual(readdirSync(scratch), [], 'every tree is removed')
      const warm = await measure(parseArgs(args))
      assert.deepEqual(warm.baseline?.tests, cold.baseline?.tests)
      assert.ok(warm.baseline && warm.baseline.ms > 0)
      assert.ok(cold.mutants.every(m => m.ms > 0))
      assert.deepEqual(warm.counts, cold.counts)
      assert.deepEqual([warm.score, warm.bound, warm.ok], [cold.score, cold.bound, cold.ok])
      t.diagnostic(JSON.stringify({ coldMs: cold.baseline?.ms, warmMs: warm.baseline.ms,
        coldMutants: cold.mutants.length, warmHits: warm.mutants.filter(m => m.ms === 0).length }))
      assert.deepEqual(warm.mutants.map((m) => [m.id, m.status, m.ms]), cold.mutants.map((m) => [m.id, m.status, 0]))
      // Partial cache: corrupting one verdict runs only the uncached mutant while settledResult replays the cached one at 0 ms.
      const cachedFiles = readdirSync(cache).toSorted()
      assert.ok(cachedFiles.length >= 2, `expected cached verdict files, got ${JSON.stringify(cachedFiles)}`)
      writeFileSync(join(cache, cachedFiles[0] ?? ''), 'survived\n')
      const partial = await measure(parseArgs(args))
      assert.equal(partial.mutants.filter((m) => m.ms === 0).length, cachedFiles.length - 1)
      assert.ok(partial.mutants.every((m) => typeof m.ms === 'number' && m.ms >= 0))
      process.env['TMPDIR'] = join(scratch, 'missing')
      await assert.rejects(measure(parseArgs(args)), /ENOENT/, 'even a warm run needs a clean baseline')
      await assert.rejects(measure(parseArgs([...args, '--no-cache'])), /ENOENT/)
    } finally {
      if (before === undefined) delete process.env['TMPDIR']
      else process.env['TMPDIR'] = before
    }
  })

  test('a red baseline says why its first failed test failed, though many green ones ran after it', async (t) => {
    const many = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { twice } from './age.ts'\n"
      + "test('first', () => { assert.equal(twice(3), 7, 'three doubled is not seven\\nsecond line') })\n"
      + "for (let i = 0; i < 60; i++) test(`green ${i}`, () => {})\n"
    const repo = repoWithChange(t, { 'src/many.test.ts': many })
    await assert.rejects(measure(parseArgs(['--repo', repo, '--base', 'HEAD~1'])),
      /baseline is red \(exit 1\)[^\n]*\nfirst\n\s+error: [\s\S]*three doubled is not seven[\s\S]*second line/)
  })

  test('a test that reads git sees a clean one-commit repo, and kills still count', async (t) => {
    const gitTest = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { execFileSync } from 'node:child_process'\n"
      + "import { isAdult } from './age.ts'\n"
      + "test('git is clean', () => {\n"
      + "  if (process.env['SISO_DIFF_MUTANT'] === 'baseline') {\n"
      + "    assert.equal(execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }), '')\n"
      + "    assert.equal(execFileSync('git', ['rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim(), '1')\n"
      + '  }\n'
      + '  assert.equal(isAdult(18), true)\n'
      + '})\n'
    const repo = repoWithChange(t, { 'src/git.test.ts': gitTest })
    const r = await measure(parseArgs(['--repo', repo, '--base', 'HEAD~1', '--jobs', '2', '--no-cache']))
    assert.notEqual(r.baseline, null)
    assert.ok(r.baseline?.tests.includes('src/git.test.ts'), 'the git-reading test was in the green baseline')
    assert.ok(r.counts.killed >= 1, JSON.stringify(r.counts))
    assert.ok(r.mutants.every((m) => typeof m.ms === 'number' && Number.isFinite(m.ms)), 'disk-fallback records numeric ms')
  })
})

describe('diff-mutants: per-test timeouts', () => {
  test('a mutant\'s limit is 4x its own tests\' baseline plus 3 s (5 s floor); --timeout-ms replaces the constant', () => {
    assert.equal(mutantTimeout(null, 100), 5_000)
    assert.equal(mutantTimeout(null, 2_000), 11_000)
    assert.equal(mutantTimeout(3_000, 1_000), 7_000)
    assert.equal(mutantTimeout(null, 37_000), 151_000, 'only a mutant that runs the 37 s file gets its budget')
  })

  test('own milliseconds sum the TAP durations of the mutant\'s files; an unknown file falls back to the whole baseline', () => {
    const fileMs = new Map([['/w/src/a.test.ts', 300], ['/w/test/slow.test.ts', 37_000]])
    assert.equal(ownMs(['src/a.test.ts'], fileMs, '/w', 40_000), 300 + FILE_START_MS)
    assert.equal(ownMs(['src/a.test.ts', 'test/slow.test.ts'], fileMs, '/w', 40_000), 37_300 + 2 * FILE_START_MS)
    assert.equal(ownMs(['src/b.test.ts'], fileMs, '/w', 40_000), 40_000)
    assert.ok(mutantTimeout(null, ownMs(['src/a.test.ts'], fileMs, '/w', 40_000)) < 15_000, 'a fast file\'s looping mutant dies in seconds')
    const twin = new Map([['/a/x/t.test.ts', 10], ['/b/x/t.test.ts', 20]])
    assert.equal(ownMs(['x/t.test.ts'], twin, '/w', 999), 999, 'an ambiguous suffix match is no match')
  })

  test('runGroup sums top-level TAP durations per the file their location names', async (t) => {
    const tap = ['TAP version 13', '# Subtest: a', '    ok 1 - inner', '      ---', '      duration_ms: 999', '      ...',
      'ok 1 - a', '  ---', '  duration_ms: 12.5', "  location: '/w/src/a.test.ts:3:1'", '  ...',
      'not ok 2 - b', '  ---', '  duration_ms: 7.5', "  location: '/w/src/a.test.ts:9:1'", '  ...',
      'ok 3 - c', '  ---', '  duration_ms: 40', "  location: '/w/test/c.test.ts:1:1'", '  ...', '1..3'].join('\n')
    const durations = new Map<string, number>()
    const r = await runGroup([process.execPath, '-e', `process.stdout.write(${JSON.stringify(`${tap}\n`)})`], makeTmp(t, 'dm-tap'),
      process.env, 30_000, false, durations)
    assert.equal(r.code, 0)
    assert.deepEqual([...durations].toSorted((a, b) => a[0].localeCompare(b[0])), [['/w/src/a.test.ts', 20], ['/w/test/c.test.ts', 40]])
    // Split mid-line across chunks + stray trailing duration_ms after block close (tests partial buffer and block reset).
    const chunked = new Map<string, number>()
    const script = [
      `process.stdout.write(${JSON.stringify('ok 1 - a\n  ---\n  dura')});`,
      `setTimeout(() => { process.stdout.write(${JSON.stringify("tion_ms: 15\n  location: '/w/s.test.ts:1:1'\n  ...\n  duration_ms: 999\n  ...\n")}); }, 20);`,
    ].join('\n')
    const r2 = await runGroup([process.execPath, '-e', script], makeTmp(t, 'dm-tap2'), process.env, 30_000, false, chunked)
    assert.equal(r2.code, 0)
    assert.deepEqual([...chunked], [['/w/s.test.ts', 15]])
    // Default stopOnFail is false: emitting `not ok` does not SIGKILL the process early.
    const r3 = await runGroup([process.execPath, '-e', "console.log('not ok 1 - x'); setTimeout(() => { console.log('after'); process.exit(0); }, 150)"],
      makeTmp(t, 'dm-tap3'), process.env, 30_000)
    assert.equal(r3.code, 0)
    assert.match(r3.tail, /after/)
  })

  test('coverage matches unique source basenames only, skips duplicate basenames and test files', () => {
    const files = ['src/unique.ts', 'a/dup.ts', 'b/dup.ts', 'src/other.test.ts', 'src/t.test.ts']
    const texts = new Map([['src/t.test.ts', "const x = ['unique.ts', 'dup.ts', 'other.test.ts'];"]])
    const closures = new Map<string, ReadonlySet<string>>([['src/t.test.ts', new Set()], ['src/unique.ts', new Set(['src/unique.ts'])]])
    const hit = coverage('src/t.test.ts', files, texts, closures)
    assert.equal(hit.has('src/unique.ts'), true)
    assert.equal(hit.has('a/dup.ts'), false)
    assert.equal(hit.has('b/dup.ts'), false)
    assert.equal(hit.has('src/other.test.ts'), false)
  })

  test('diff-file mode measures working tree, catches stale diffs, and sticky fail-fast aborts slow trailing tests', async (t) => {
    const tailRan = join(makeTmp(t, 'dm-tail'), 'ran')
    const slowTest = "import { writeFileSync } from 'node:fs'\nimport { test } from 'node:test'\n"
      + "import assert from 'node:assert/strict'\nimport { isAdult } from './age.ts'\n"
      + "test('fast', () => { assert.equal(isAdult(21), true); assert.equal(isAdult(20), false) })\n"
      + "test('slow', async () => { if (process.env['SISO_DIFF_MUTANT'] === 'baseline') return\n"
      + `  await new Promise((r) => setTimeout(r, 4000)); writeFileSync(${JSON.stringify(tailRan)}, '') })\n`
    const repo = repoWithChange(t, { 'src/age.test.ts': slowTest })
    writeFileSync(join(repo, 'src/age.ts'), 'export const isAdult = (age: number): boolean => age >= 21\n')
    const diffPath = join(makeTmp(t, 'dm-diff'), 'work.diff')
    writeFileSync(diffPath, git(repo, 'diff', '--unified=0', '--src-prefix=a/', '--dst-prefix=b/', '--no-ext-diff'))
    const r = await measure(parseArgs(['--repo', repo, '--diff-file', diffPath, '--no-cache']))
    assert.equal(r.mode, 'diff-file')
    assert.equal(r.counts.killed, 1)
    assert.equal(existsSync(tailRan), false, 'the first failure ends the run, so the slow test after it never finishes')
    // Stale working tree line rejects cleanly with UsageError.
    writeFileSync(join(repo, 'src/age.ts'), 'export const isAdult = (age: number): boolean => age >= 99\n')
    await assert.rejects(measure(parseArgs(['--repo', repo, '--diff-file', diffPath, '--no-cache'])), /does not describe this tree/)
  })
})

test('a survivor stays a survivor, and a policy, environment or dynamically read file edit forces a fresh run', async t => {
  const weak = TEST.replace('isAdult(18)', 'isAdult(20)').replace('isAdult(17)', 'isAdult(16)')
  const repo = repoWithChange(t, { 'src/age.test.ts': weak + "import {readFileSync} from 'node:fs'\n" +
    "test('extra', () => { if (readFileSync('policy.ts', 'utf8').includes(process.env.PIN)) assert.ok(isAdult(18)) })\n",
    'policy.ts': '// loose' })
  const opts = parseArgs(['--repo', repo, '--base', 'HEAD^', '--cache-dir', join(makeTmp(t, 'verdicts'), 'entries')])
  const run = (pin: string, timeoutMs: number | null = null) => measure({ ...opts, timeoutMs }, { ...process.env, PIN: pin })
  const cold = await run('tight'), warm = await run('tight')
  assert.equal(cold.counts.survived, 1)
  assert.equal(cold.ok, false)
  assert.deepEqual(warm.counts, cold.counts)
  assert.ok(warm.mutants.every(m => m.ms === 0))
  assert.equal((await run('loose')).counts.killed, 2)
  assert.ok((await run('tight', 10_000)).mutants.every(m => m.ms > 0))
  assert.ok((await measure(opts, { ...process.env, PIN: 'tight', SISO_TIME_SCALE: '42' })).mutants.every(m => m.ms > 0))
  put(repo, { 'policy.ts': '// tight' })
  git(repo, 'commit', '-qam', 'new fixture')
  const fresh = await measure({ ...opts, base: 'HEAD~2' }, { ...process.env, PIN: 'tight' })
  assert.equal(fresh.counts.killed, 2)
  assert.equal(fresh.ok, true)
})

test('a file outside the measured tree cannot pin yesterday’s kill over a survivor', async t => {
  const repo = repoWithChange(t, { 'src/age.test.ts': "import {test} from 'node:test'\nimport assert from 'node:assert/strict'\n" +
    "import {readFileSync} from 'node:fs'\nimport {isAdult} from './age.ts'\n" +
    "test('external', () => { if (readFileSync(process.env.RULE, 'utf8') === 'strict') assert.ok(isAdult(18)) })\n" })
  const cache = makeTmp(t, 'dm-outside'), rule = join(repo, 'untracked-rule')
  const opts = parseArgs(['--repo', repo, '--base', 'HEAD^', '--cache-dir', cache])
  const run = () => measure(opts, { ...process.env, RULE: rule })
  writeFileSync(rule, 'strict')
  assert.equal((await run()).counts.killed, 1)
  writeFileSync(rule, 'relaxed')
  assert.equal((await run()).counts.killed, 0)
  assert.deepEqual(readdirSync(cache), [])
})

test('a test that reads its own mutant time limit never leaves a receipt', async t => {
  const repo = repoWithChange(t, { 'src/age.test.ts': TEST
    + "test('limit', () => { assert.ok(Number(process.env.SISO_DIFF_MUTANT_TIMEOUT_MS ?? '1') > 0) })\n" })
  const cache = makeTmp(t, 'dm-limit')
  const r = await measure(parseArgs(['--repo', repo, '--base', 'HEAD^', '--cache-dir', cache]))
  assert.equal(r.counts.killed, 2)
  assert.deepEqual(readdirSync(cache), [])
})

test('a tool error inside a real TAP failure is never a reusable kill', async t => {
  const repo = repoWithChange(t, { 'src/age.test.ts': "import {test} from 'node:test'\nimport {isAdult} from './age.ts'\n" +
    "test('tool', () => { if (!isAdult(18)) throw Object.assign(new Error('tool unavailable'), {code:'ENOENT'}) })\n" })
  const cache = makeTmp(t, 'dm-tool'), opts = parseArgs(['--repo', repo, '--base', 'HEAD^', '--cache-dir', cache])
  const first = await measure(opts)
  const failed = first.mutants.find(m => m.line === 1)
  assert.ok(failed && failed.ms > 0)
  const second = await measure(opts)
  assert.ok(second.mutants.some(m => m.id === failed.id && m.ms > 0))
  assert.equal(readdirSync(cache).length, 1, 'only the other, complete survivor can replay')
})

test('a failed attempt never leaves a verdict, even when a second attempt kills the mutant', async t => {
  const repo = repoWithChange(t), cache = makeTmp(t, 'never-keep')
  const opts = parseArgs(['--repo', repo, '--base', 'HEAD^', '--cache-dir', cache, '--jobs', '1', '--max-mutants', '1'])
  const pass = { code: 0, timedOut: false, tail: 'ok 1 - age', ms: 11 }
  const kill = { ...pass, code: 1, failure: 'age', tail: 'not ok 1 - age' }
  for (const error of [{ code: 127 }, { code: null }, { code: 2 }, { code: 1, tail: 'tool failed' },
    { code: 124 }, { code: null, timedOut: true }, { code: 0, tail: '' }, { ...kill, tail: 'tool failed' },
    { ...pass, tail: 'ok 1 - age # SKIP' }, { ...pass, tail: 'ok 1 - age\n# skipped 1' }, { ...pass, tail: 'ok 1 - age\n# todo 1' }]) {
    let attempts = 0
    const group: typeof runGroup = async (_argv, _dir, e) =>
      e['SISO_DIFF_MUTANT'] === 'baseline' ? pass : ++attempts === 1 ? { ...pass, ...error } : kill
    for (let i = 0; i < 2; i++) {
      attempts = 0
      const r = await measure({ ...opts, group })
      assert.ok(attempts > 0 && (r.mutants[0]?.ms ?? 0) > 0)
      assert.deepEqual(readdirSync(cache), [], JSON.stringify(error))
    }
  }
  const group: typeof runGroup = async (_argv, _dir, e) => e['SISO_DIFF_MUTANT'] === 'baseline' ? pass : kill
  await measure({ ...opts, group })
  assert.equal(readdirSync(cache).length, 1)
  const partial = await measure({ ...opts, group: async (_argv, _dir, e) => e['SISO_DIFF_MUTANT'] === 'baseline'
    ? { ...pass, tail: 'ok 1 - age\n# skipped 1' } : kill })
  assert.equal(partial.mutants[0]?.ms, kill.ms)
  await assert.rejects(measure({ ...opts, group: async () => kill }), /baseline is red/)
})

test('slowest baseline first within a fixed share, returning every verdict in plan order', async t => {
  const repo = repoWithChange(t, { 'src/z.ts': SRC, 'src/z.test.ts': TEST.replace('./age.ts', './z.ts') })
  const order: string[] = []
  const group: typeof runGroup = async (argv, _cwd, env, _timeout, _stop, costs) => {
    if (costs) { costs.set('src/age.test.ts', 10); costs.set('src/z.test.ts', 3000) }
    if (env['SISO_DIFF_MUTANT'] !== 'baseline') order.push(argv.at(-1) ?? '')
    return { code: 0, timedOut: false, tail: 'ok 1 - age', ms: 13 }
  }
  for (const shard of ['1/2', '2/2']) {
    order.length = 0
    const opts = parseArgs(['--repo', repo, '--base', 'HEAD^', '--shard', shard, '--jobs', '1', '--test-cmd', 'node --test'])
    const report = await measure({ ...opts, group })
    assert.deepEqual(order, ['src/z.test.ts', 'src/age.test.ts'])
    assert.deepEqual(report.mutants.map(m => m.file), ['src/age.ts', 'src/z.ts'])
    assert.equal(report.counts.survived, 2)
    assert.equal(report.baseline?.ms, 13)
    assert.ok(report.mutants.every(m => m.ms === 13))
  }
})

const noPreloads = { ...process.env, NODE_OPTIONS: '' }
const mixedSource = SRC + [
  'export const older = (n: number) => n > 5',
  'export const bump = (n: number) => n + 1',
  'export const half = (n: number) => n / 2',
  'export const smaller = (n: number) => n < 7',
  'export const guarded = (n: number) => { if (n === 0) throw n; return n }',
].join('\n')
const mixedTest = TEST.replace('isAdult, twice', 'isAdult, twice, older, bump, half, smaller, guarded') +
  "test('values', () => { assert.ok(older(8)); assert.equal(bump(3), 4); assert.equal(half(6), 3); assert.ok(smaller(4)); assert.equal(guarded(3), 3) })\n"

test('multiplexing agrees with individual Node processes and only replays the throw in isolation', async t => {
  const repo = repoWithChange(t, { 'src/age.ts': mixedSource, 'src/age.test.ts': mixedTest })
  const opts = parseArgs(['--repo', repo, '--base', 'HEAD^', '--jobs', '1', '--no-cache'])
  const timed = async (multiplex: boolean) => {
    const isolated = new Set<string>()
    let batches = 0
    const group: typeof runGroup = (argv, cwd, env, ...rest) => {
      const id = env['SISO_DIFF_MUTANT']
      if (id && id !== 'baseline') isolated.add(id)
      if (argv.includes('--eval')) batches++
      return runGroup(argv, cwd, env, ...rest)
    }
    const start = performance.now()
    const report = await measure({ ...opts, multiplex, group }, noPreloads)
    return { ms: performance.now() - start, batches, isolated, verdicts: report.mutants.map(m => [m.id, m.status]), report }
  }
  const cold = await timed(false), warm = await timed(true)
  assert.deepEqual(warm.verdicts, cold.verdicts)
  assert.deepEqual(cold.report.mutants.map(m => m.status), ['killed', 'killed', 'survived', 'killed', 'killed', 'survived', 'killed'])
  assert.deepEqual([cold.batches, cold.isolated.size, warm.batches], [0, 7, 1])
  assert.deepEqual([...warm.isolated], [cold.report.mutants.at(-1)?.id])
  t.diagnostic(JSON.stringify({ cold_per_mutant_ms: cold.ms, warm_multiplex_ms: warm.ms, speedup_x: cold.ms / warm.ms, verdict_diffs: 0 }))
})

test('stateful and I/O closures stay in individual processes', async t => {
  for (const prefix of ['let visits = 0\nvisits++\n', "import { existsSync } from 'node:fs'\nassert.ok(existsSync('src/age.ts'))\n",
    "globalThis['visits'] = 1\n"]) {
    const repo = repoWithChange(t, { 'src/age.test.ts': TEST + prefix })
    const group: typeof runGroup = (argv, ...rest) => {
      assert.ok(argv.includes('--test'))
      return runGroup(argv, ...rest)
    }
    const opts = parseArgs(['--repo', repo, '--base', 'HEAD^', '--jobs', '1'])
    const r = await measure({ ...opts, group, multiplex: true }, noPreloads)
    assert.equal(r.counts.killed, 2)
  }
})

test('a looping batch is discarded and both cold timeouts are confirmed beside a green control', async t => {
  const repo = repoWithChange(t, {
    // A survivor first leaves no sticky killer probes that could race the loop's short test budget.
    'src/age.ts': 'export const older = (n: number) => n > 5\nexport const wait = (n: number) => { while (n === 0) {} return n }\n',
    'src/age.test.ts': "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { older, wait } from './age.ts'\n" +
      "test('wait', () => { assert.ok(older(8)); assert.equal(wait(1), 1) })\n",
  })
  const opts = parseArgs(['--repo', repo, '--base', 'HEAD^', '--jobs', '1'])
  const looping = planChange(opts).plan.mutants.find(m => m.original.includes('while'))?.id
  assert.ok(looping)
  const trial = async (multiplex: boolean) => {
    const expired: string[] = []
    const group: typeof runGroup = async (argv, cwd, env, limit, ...rest) => {
      const id = env['SISO_DIFF_MUTANT']
      const bounded = id === looping || argv.includes('--eval')
      const r = await runGroup(argv, cwd, env, bounded ? Math.min(limit, 1500) : limit, ...rest)
      if (r.timedOut) expired.push(id ?? 'batch')
      return r
    }
    // As on main, where this file is part of the baseline of a mutant run.
    const report = await measure({ ...opts, group, multiplex }, { ...noPreloads, SISO_DIFF_MUTANT: 'baseline' })
    const stuck = report.mutants.at(-1)
    assert.equal(stuck?.status, 'hung')
    assert.deepEqual(expired, [...(multiplex ? ['batch'] : []), stuck?.id, stuck?.id])
    return report.mutants.map(m => [m.id, m.status])
  }
  assert.deepEqual(await trial(true), await trial(false))
})

test('a crash, a partial batch or an inconclusive timeout cannot mint cached verdicts', async t => {
  const repo = repoWithChange(t), cache = makeTmp(t, 'dm-batch-cache')
  const opts = parseArgs(['--repo', repo, '--base', 'HEAD^', '--jobs', '1', '--cache-dir', cache])
  for (const failure of ['crash', 'partial', 'timeout', 'leak']) {
    const trial = async (multiplex: boolean) => {
      let workers = 0
      const isolated = new Set<string>()
      const group: typeof runGroup = async (argv, cwd, env, limit, stop, durations) => {
        const id = env['SISO_DIFF_MUTANT']
        if (durations) return runGroup(argv, cwd, env, limit, stop, durations)
        if (argv.includes('--eval')) {
          workers++
          const patch = env['SISO_SCHEMATA_PATCH']
          assert.ok(patch)
          if (failure === 'leak') {
            // Simulate a state write missed by admission. Even otherwise valid results must be discarded.
            const file = join(cwd, 'src/age.test.ts')
            writeFileSync(file, TEST + "globalThis['visits'] = 1\n")
            try { return await runGroup(argv, cwd, env, limit) } finally { writeFileSync(file, TEST) }
          }
          writeFileSync(join(dirname(patch), 'hit'), failure === 'partial' ? 'S' : 'SS')
          return { code: failure === 'crash' ? null : 0, timedOut: failure === 'timeout', tail: '', ms: 1 }
        }
        if (id && id !== 'baseline') isolated.add(id)
        // Model a slow machine where even the clean control times out on the second attempt.
        if (failure === 'timeout') return { code: null, timedOut: true, tail: '', ms: limit }
        return runGroup(argv, cwd, env, limit, stop)
      }
      const report = await measure({ ...opts, group, multiplex, cacheDir: multiplex ? cache : null }, noPreloads)
      assert.deepEqual([workers, isolated.size], [Number(multiplex), 2])
      assert.equal(report.counts[failure === 'timeout' ? 'timeout' : 'killed'], 2)
      return report.mutants.map(m => [m.id, m.status])
    }
    assert.deepEqual(await trial(true), await trial(false))
    assert.deepEqual(readdirSync(cache), [])
  }
})
