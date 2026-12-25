// Shares of one change's mutants add up to the same score one runner would give, and anything less is refused: a lost share, and a line
// past the most a run measures.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { git, makeTmp, put } from '../../test-support/harness.ts'
import { formatReport, LARGEST, main, measure, mergeMain, parseArgs, sharesFor, sharesMain, type Report } from './mutants.api.ts'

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

test('a change with a line left out is never green: alone, in shares, and however well the rest scores', async (t) => {
  const repo = makeTmp(t, 'dm-capped'), out = makeTmp(t, 'dm-capped-out')
  git(repo, 'init', '-q', '.')
  put(repo, { 'package.json': { name: 'age', type: 'module', private: true } })
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base')
  put(repo, { 'src/age.ts': SRC, 'src/age.test.ts': TEST })
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'age')
  const args = ['--repo', repo, '--base', 'HEAD~1', '--jobs', '2'], three = [...args, '--max-mutants', '3']
  const why = new RegExp('score: 100\\.0% \\(3 of 3 killed\\) meets the 80% threshold\\nNOT GREEN: 1 of 4 changed lines would not be measured, '
    + 'for a run takes 3 at most: split the change into 2 or more')
  const files: string[] = []
  const share = (i: string): Promise<Io> => said((io) => main([...three, '--shard', i, '--json'], io))
  const [alone, ...shares] = await Promise.all([said((io) => main(three, io)), share('1/2'), share('2/2')])
  assert.equal(alone.code, 1); assert.match(alone.out, why)
  for (const [i, r] of shares.entries()) { files.push(join(out, `${i}.json`)); writeFileSync(files[i] ?? '', r.out) }
  const merged = await said((io) => mergeMain(['--merge', files.join(',')], io))
  const json = await said((io) => mergeMain(['--merge', files.join(','), '--json'], io))
  assert.equal(merged.code, 1); assert.match(merged.out, why)
  const { score, ok }: Report = JSON.parse(json.out)
  assert.deepEqual([json.code, score, ok], [1, 100, false])
  assert.equal((await said((io) => main([...args, '--max-mutants', '4', '--threshold', '75'], io))).code, 0, 'every line measured')
  assert.match((await said((io) => main(['--repo', repo, '--base', 'HEAD~1', '--threshold', '75'], io))).out, /4 mutant\(s\).*\n[^]*meets the 75% threshold\n$/, 'nothing said of a cap')

  const asked = await said((io) => sharesMain(['--shares', '--repo', repo, '--base', 'HEAD~1'], io))
  assert.deepEqual([asked.code, asked.out], [0, 'shares=["1/1"]\n'], asked.err)
  const many = (n: number): Record<string, string> => Object.fromEntries(Array.from({ length: Math.ceil(n / 50) }, (_, f) => [
    `src/m${f}.ts`,
    Array.from({ length: Math.min(50, n - f * 50) }, (_x, i) => `export const v${i} = ${i} + 1\n`).join('')]))
  put(repo, many(LARGEST)); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'the most')
  const most = await said((io) => sharesMain(['--shares', '--repo', repo, '--base', 'HEAD~1'], io))
  assert.deepEqual([most.code, most.out], [0, `shares=${JSON.stringify(sharesFor(LARGEST))}\n`], most.err)
  put(repo, { 'src/one-more.ts': 'export const more = 1 + 1\n' }); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'one more')
  const over = await said((io) => sharesMain(['--shares', '--repo', repo, '--base', 'HEAD~2'], io))
  assert.deepEqual([over.code, over.out], [1, ''])
  assert.match(over.err, /1 of 801 changed lines would not be measured.*split the change into 2 or more\. In the merge queue/)
  assert.equal((await said((io) => sharesMain(['--shares', '--repo', repo, '--base', 'nowhere'], io))).code, 2)
})

test('the shares follow the count: one for a small change, eight at most, each there once, and none over a hundred mutants', () => {
  assert.deepEqual([0, 1, 40, 41, 80, 200, 320, 321, LARGEST].map((n) => sharesFor(n).length), [1, 1, 1, 2, 2, 5, 8, 8, 8])
  assert.deepEqual(sharesFor(100), ['1/3', '2/3', '3/3'])
  assert.ok(LARGEST / sharesFor(LARGEST).length <= 100)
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
  assert.deepEqual([merged.code, report.score, report.counts, report.shard], [1, 75, whole.counts, null], 'below the bar together')
  assert.deepEqual(report.mutants.map((m) => m.id).toSorted(), whole.mutants.map((m) => m.id).toSorted())
  assert.equal(cli(['--merge', `${one},${two}`, '--threshold', '75']).code, 0)
  assert.match(cli(['--merge', `${one},${two}`]).out, /score: 75\.0% \(3 of 4 killed\) is below the 80% threshold/)

  const edited = (from: string, change: (r: Record<string, unknown>) => void): string => {
    const r: Record<string, unknown> = JSON.parse(readFileSync(from, 'utf8'))
    change(r)
    const file = join(out, 'edited.json')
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
  assert.equal(cli(['--merge', one, '--threshold', 'high']).code, 2)
  assert.throws(() => parseArgs([...args, '--shard', '3/2']), /--shard takes i\/n/)
  assert.deepEqual(parseArgs([...args, '--shard', '2/3']).shard, { index: 2, count: 3 })
})
