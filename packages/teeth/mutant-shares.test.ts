// Shares of one change's mutants add up to the same score one runner would give, and anything less is refused. A change with more lines than a run
// measures is judged by what a draw from all its files proves (mutant-draw.test.ts has the arithmetic).
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { git, makeTmp, put } from '../../test-support/harness.ts'
import { changedLines, formatReport, LARGEST, main, measure, mergeMain, parseArgs, planChange, planMutants, scored, sharesFor, sharesMain,
  type Report } from './mutants.api.ts'

const SRC = ['export const isAdult = (age: number): boolean => age >= 18', 'export const twice = (n: number): number => n * 2',
  'export const isChild = (age: number): boolean => age < 13', 'export const half = (n: number): number => n / 2', ''].join('\n')
const TEST = ["import { test } from 'node:test'", "import assert from 'node:assert/strict'", "import { half, isAdult, isChild, twice } from './age.ts'",
  "test('ages', () => { assert.equal(isAdult(18), true); assert.equal(isAdult(17), false); assert.equal(isChild(13), false) })",
  "test('numbers', () => { assert.equal(twice(3), 6); assert.equal(typeof half(4), 'number') })", ''].join('\n')

type Io = { code: number; out: string; err: string }
const said = async (run: (io: { out: (s: string) => void; err: (s: string) => void }) => number | Promise<number>): Promise<Io> => {
  const io = { out: '', err: '' }
  return { code: await run({ out: (s) => { io.out += `${s}\n` }, err: (s) => { io.err += `${s}\n` } }), ...io }
}

const STRONG = TEST.replace("typeof half(4), 'number'", 'half(4), 2')
/** The lines and the plan of new files, each `[name, lines to break]`. */
const planned = (files: readonly (readonly [string, number])[], seed: string): Report['plan'] & Pick<ReturnType<typeof planMutants>, 'mutants'> => {
  const text = new Map(files.map(([f, n]) => [f, Array.from({ length: n }, (_, i) => `export const v${i} = ${i} + 1`).join('\n')]))
  const diff = [...text].map(([f, s]) => `--- /dev/null\n+++ b/${f}\n@@ -0,0 +1,${s.split('\n').length} @@\n${s.replace(/^/gm, '+')}\n`).join('')
  const plan = planMutants(changedLines(diff), (f) => text.get(f) ?? null, { seed })
  return { ...plan, stale: plan.stale.length }
}

test('a change whose last file nobody tests is red, however many good lines come before it', () => {
  for (const seed of ['one', 'two', 'three']) {
    const { mutants, ...plan } = planned([['src/a.ts', 200], ['src/b.ts', 160], ['src/z.ts', 200]], seed)
    assert.deepEqual([mutants.length, plan.capped, plan.files, plan.missed], [LARGEST, 160, 3, 0])
    const judge = (bad: (file: string) => boolean): Report => scored({
      schema: 'siso.diff-mutants/1', mode: 'base', base: null, head: seed, shard: null, threshold: 80, plan,
    }, mutants.map((m) => ({ ...m, status: bad(m.file) ? 'no-coverage' : 'killed', tests: [], ms: 1 })), null)
    const red = judge((f) => f === 'src/z.ts'), green = judge(() => false) // the first 400 in file order would score 90%
    assert.equal(red.ok, false); assert.ok((red.score ?? 0) < 75 && (red.bound ?? 100) < (red.score ?? 0), `${red.score} ${red.bound}`)
    const text = formatReport(red).join('\n')
    assert.match(text, /DRAWN: 400 of 560 lines to break, from 3 of 3 files\n/)
    assert.match(text, /the whole change at least [\d.]+%, which is below the 80%/)
    assert.equal(green.ok, true); assert.ok((green.bound ?? 0) > 98 && (green.bound ?? 100) < 100, 'what was not measured is not claimed')
  }
})

test('the change decides the draw: no commit message, no main that moved and no queue draws again, and a new test line does', async (t) => {
  const repo = makeTmp(t, 'dm-seed'), cacheDir = makeTmp(t, 'dm-seed-kept')
  const lines = Array.from({ length: 40 }, (_, i) => `export const v${i} = (n: number): number => n + ${i}`)
  const run = (...args: string[]): string => git(repo, ...args).trim(), commit = (what: string, files: Record<string, string>): void => {
    put(repo, files); run('add', '-A'); run('commit', '-qm', what)
  }
  const drawn = (): readonly string[] =>
    planChange({ repo, base: 'main', diffFile: null, mergeBase: true, maxMutants: 5 }).plan.mutants.map((m) => m.original)
  const old = "export const old = 'the line that stood here'\n", TESTS = ["import { test } from 'node:test'", "import assert from 'node:assert/strict'",
    "import * as all from './v.ts'", "const works = Object.values(all).filter((f) => typeof f === 'function' && f(1) > 0)",
    "test('v', () => { assert.equal(works.length, 40) })", ''].join('\n')
  run('init', '-q', '-b', 'main', '.')
  commit('base', { 'package.json': '{ "type": "module" }', 'src/v.ts': old })
  run('switch', '-qc', 'request'); commit('change', { 'src/v.ts': `${old}${lines.join('\n')}\n`, 'src/v.test.ts': TESTS })
  const first = drawn(), measured = (): Promise<Report> => measure(parseArgs(['--repo', repo, '--base', 'main', '--merge-base', '--jobs', '2',
    '--max-mutants', '5', '--cache-dir', cacheDir]))
  const request = await measured()
  assert.equal(first.length, 5); assert.notEqual(request.baseline, null)
  run('commit', '-q', '--amend', '-m', 'the same in other words'); assert.deepEqual(drawn(), first, 'another message')
  const before = run('rev-parse', 'main'), queued = run('commit-tree', 'HEAD^{tree}', '-p', before, '-m', 'as the queue lands it')
  run('switch', '-q', '--detach', queued)
  const queue = await measured()
  const verdicts = (r: Report): readonly string[] => r.mutants.map((m) => `${m.id} ${m.status}`)
  assert.deepEqual(queue.baseline?.tests, request.baseline?.tests)
  assert.deepEqual(verdicts(queue), verdicts(request))
  assert.equal(queue.mutants.filter(m => m.ms === 0).length, 5, 'fresh baseline, every verdict kept')
  run('switch', '-q', 'main'); commit('main moves', { 'src/v.ts': `// one line more\n${old}` })
  run('switch', '-q', 'request'); run('merge', '-q', '-m', 'main', 'main'); assert.deepEqual(drawn(), first, 'main moved the file by a line')
  commit('a test line more', { 'src/v.test.ts': `${TESTS}test('one more', () => { assert.equal(all.v0(1), 1) })\n` })
  const more = drawn()
  commit('a test line mended', { 'src/v.test.ts': TESTS.replace('f(1) > 0', 'f(2) > 0') })
  const mended = drawn()
  commit('the same line mended otherwise', { 'src/v.test.ts': TESTS.replace('f(1) > 0', 'f(3) > 0') })
  assert.equal(new Set([first, more, mended, drawn()].map(String)).size, 4, 'each mended test gets a new draw')
})

test('more files than lines a run measures: one has none drawn, so it is never green', () => {
  const { mutants, ...plan } = planned(Array.from({ length: LARGEST + 1 }, (_, i) => [`src/f${i}.ts`, 1] as const), 'wide')
  assert.deepEqual([mutants.length, plan.missed], [LARGEST, 1])
  const r = scored({ schema: 'siso.diff-mutants/1', mode: 'base', base: null, head: 'wide', shard: null, threshold: 80, plan },
    mutants.map((m) => ({ ...m, status: 'killed', tests: [], ms: 1 })), null)
  assert.deepEqual([r.ok, r.score], [false, 100])
  assert.match(formatReport(r).join('\n'), /NOT GREEN: 1 of 401 files have no line measured, for a run takes 400: split the change/)
})

test('a drawn change is judged by its bound: alone, in shares, and the shares of a run draw the same', async (t) => {
  const repo = makeTmp(t, 'dm-capped'), out = makeTmp(t, 'dm-capped-out'), commit = (files: Record<string, string>): void => {
    put(repo, files); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'change')
  }
  git(repo, 'init', '-q', '.')
  put(repo, { 'package.json': { name: 'age', type: 'module', private: true } })
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base')
  commit({ 'src/age.ts': SRC, 'src/age.test.ts': STRONG })
  const args = ['--repo', repo, '--base', 'HEAD~1', '--jobs', '2', '--max-mutants', '3'], files: string[] = []
  const share = (i: string): Promise<Io> => said((io) => main([...args, '--shard', i, '--json'], io))
  const [alone, low, ...shares] = await Promise.all([said((io) => main(args, io)), said((io) => main([...args, '--threshold', '75'], io)),
    share('1/2'), share('2/2')])
  // Three of four caught lines: the fourth may be a survivor, so 75% is all that is proved.
  const why = /score: 100\.0% \(3 of 3 killed\); the whole change at least 75\.0%, which is below the 80% threshold/
  assert.equal(alone.code, 1); assert.match(alone.out, why)
  assert.equal(low.code, 0, low.out)
  for (const [i, r] of shares.entries()) { files.push(join(out, `${i}.json`)); writeFileSync(files[i] ?? '', r.out) }
  const merged = await said((io) => mergeMain(['--merge', files.join(',')], io))
  const json = await said((io) => mergeMain(['--merge', files.join(','), '--json'], io)), { score, bound, ok }: Report = JSON.parse(json.out)
  assert.equal(merged.code, 1); assert.match(merged.out, why)
  assert.deepEqual([json.code, score, bound, ok], [1, 100, 75, false])
  const whole = await said((io) => main(args.slice(0, -2), io))
  assert.equal(whole.code, 0); assert.doesNotMatch(whole.out, /DRAWN|at least/, 'every line measured')

  const asked = (): Promise<Io> => said((io) => sharesMain(['--shares', '--repo', repo, '--base', 'HEAD~1'], io))
  const small = await asked()
  assert.deepEqual([small.code, small.out], [0, 'shares=["1/1"]\n'], small.err)
  commit(Object.fromEntries(Array.from({ length: 9 }, (_, f) => [`src/m${f}.ts`,
    Array.from({ length: 50 }, (_x, i) => `export const v${i} = ${i} + 1\n`).join('')])))
  const large = await asked()
  assert.deepEqual([large.code, large.out], [0, `shares=${JSON.stringify(sharesFor(LARGEST))}\n`], large.err)
  assert.match(large.err, /450 to break, 400 measured/)
  const again = (): readonly { readonly id: string }[] => planChange({ repo, base: 'HEAD~1', diffFile: null, mergeBase: false, maxMutants: 400 }).plan.mutants
  assert.deepEqual(again(), again(), 'each share draws for itself, and they must agree')
  commit(Object.fromEntries(Array.from({ length: LARGEST + 1 }, (_, f) => [`src/one${f}.ts`, 'export const v = 1 + 1\n'])))
  const wide = await asked()
  assert.deepEqual([wide.code, wide.out], [1, '']); assert.match(wide.err, /1 of 401 files have no line measured/)
  assert.equal((await said((io) => sharesMain(['--shares', '--repo', repo, '--base', 'nowhere'], io))).code, 2)
})

test('the shares follow the count: one for a small change, eight at most, each there once, and none over fifty mutants', () => {
  assert.deepEqual([0, 1, 15, 16, 46, 150, 151, 200, LARGEST].map((n) => sharesFor(n).length), [1, 1, 1, 3, 3, 3, 4, 4, 8])
  assert.deepEqual(sharesFor(110), ['1/3', '2/3', '3/3'])
  assert.ok(LARGEST / sharesFor(LARGEST).length <= 50)
})

test('two shares score the change as one run does; a lost, doubled, foreign or unreadable share is refused', async (t) => {
  const repo = makeTmp(t, 'dm-share'), out = makeTmp(t, 'dm-share-out')
  git(repo, 'init', '-q', '.')
  put(repo, { 'package.json': { name: 'age', type: 'module', private: true } })
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base')
  put(repo, { 'src/age.ts': SRC, 'src/age.test.ts': TEST })
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'age')
  const args = ['--repo', repo, '--base', 'HEAD~1', '--jobs', '2'], cli = (argv: readonly string[]): { code: number; out: string; err: string } => {
    const io = { out: '', err: '' }
    return { code: mergeMain(argv, { out: (s) => { io.out += `${s}\n` }, err: (s) => { io.err += `${s}\n` } }), ...io }
  }
  const whole = await measure(parseArgs(args))
  assert.deepEqual([whole.counts.killed, whole.counts.survived, whole.score, whole.ok], [3, 1, 75, false], 'half() is only checked for its type')
  const share = async (i: string): Promise<string> => {
    let text = ''
    const code = await main([...args, '--shard', i, '--json'], { out: (s) => { text += s }, err: (s) => { assert.fail(s) } })
    assert.equal(code, 0, 'a share is measured, never judged')
    const file = join(out, `${i.replace('/', '-')}.json`)
    writeFileSync(file, text)
    return file
  }
  const one = await share('1/2'), two = await share('2/2')
  const read = (f: string): Report => JSON.parse(readFileSync(f, 'utf8'))
  assert.deepEqual([read(one).mutants.length, read(two).mutants.length, read(one).shard], [2, 2, { index: 1, count: 2, mutants: 4 }])

  assert.ok(formatReport(read(one)).some((l) => /^share 1\/2: [012] of 2 killed \(4 in all\); --merge scores the shares together$/.test(l)))

  const merged = cli(['--merge', `${two},${one}`, '--json']), report: Report = JSON.parse(merged.out)
  assert.deepEqual([report.baseline?.wall, report.baseline?.tests], [whole.baseline?.wall, whole.baseline?.tests])
  assert.deepEqual([merged.code, report.score, report.counts, report.shard], [1, 75, whole.counts, null], 'below the bar together')
  assert.deepEqual(report.mutants.map((m) => m.id).toSorted(), whole.mutants.map((m) => m.id).toSorted())
  assert.equal(cli(['--merge', `${one},${two}`, '--threshold', '75']).code, 0)
  assert.match(cli(['--merge', `${one},${two}`]).out, /score: 75\.0% \(3 of 4 killed\) is below the 80% threshold/)

  const edited = (from: string, change: (r: Record<string, unknown>) => void, name = 'edited.json'): string => {
    const r: Record<string, unknown> = JSON.parse(readFileSync(from, 'utf8'))
    change(r)
    const file = join(out, name)
    writeFileSync(file, JSON.stringify(r))
    return file
  }
  const refused: readonly (readonly [string, readonly string[], RegExp])[] = [
    ['one share is missing', [one], /shares 1 of 2: every share must be there once/],
    ['one share came twice', [one, one], /shares 1, 1 of 2/],
    ['a share of another commit', [one, edited(two, (r) => { r['head'] = '0'.repeat(40) })], /measured another change or split/],
    ['no file at all', [], /no report to merge/],
    ['a file that is not there', [one, join(out, 'gone.json')], /ENOENT/],
  ]
  for (const [why, files, says] of refused) {
    const r = cli(['--merge', files.join(',')])
    assert.equal(r.code, 2, why)
    assert.match(r.err, says, why)
  }
  const short = cli(['--merge', `${one},${edited(two, (r) => { r['mutants'] = [] })}`])
  assert.deepEqual([short.code, short.err], [2, 'diff-mutants: 2 of 4 mutants measured, in 2 results\n'], 'a share that dropped its mutants')
  const whole2 = cli(['--merge', edited(two, (r) => { r['shard'] = null })])
  assert.match(whole2.err, /not the --json report of a --shard run/)
  // False-green hardening: negative plan.capped, missing plan.missed/seed, or stripped mutant file/place must be refused (exit 2).
  // Without this check, 3/4 killed (75% < 80%) with plan.capped = -1 falsely passed as 100% (exit 0).
  const neg1 = edited(one, (r) => { (r['plan'] as Record<string, unknown>)['capped'] = -1 }, 'neg1.json')
  const neg2 = edited(two, (r) => { (r['plan'] as Record<string, unknown>)['capped'] = -1 }, 'neg2.json')
  const negCap = cli(['--merge', `${neg1},${neg2}`])
  assert.equal(negCap.code, 2, `negative plan.capped must never inflate atLeast into a false green (got exit ${negCap.code}: ${negCap.out})`)
  assert.match(negCap.err, /not the --json report of a --shard run/)
  const missingMissed = cli(['--merge', edited(one, (r) => { delete (r['plan'] as Record<string, unknown>)['missed'] }, 'nomiss.json')])
  assert.equal(missingMissed.code, 2, 'missing plan.missed must be refused')
  const strippedMutant = cli(['--merge', edited(one, (r) => { delete ((r['mutants'] as Record<string, unknown>[])[0] ?? {})['place'] }, 'noplace.json')])
  assert.equal(strippedMutant.code, 2, 'mutant missing stratification place must be refused')
  assert.equal(cli(['--merge', one, '--threshold', 'high']).code, 2)
  assert.throws(() => parseArgs([...args, '--shard', '3/2']), /--shard takes i\/n/)
  assert.deepEqual(parseArgs([...args, '--shard', '2/3']).shard, { index: 2, count: 3 })
})
