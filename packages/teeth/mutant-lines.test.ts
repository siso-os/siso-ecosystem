// Catches: a line with behaviour that leaves the mutation score as structure, or that counts as missed because no operator reaches it;
// and a slow machine's timeout that counts as a caught mistake.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { git, makeTmp, put } from '../../test-support/harness.ts'
import { stripCode } from '../host/index.ts'
import { errorBlock, formatReport, main, measure, parseArgs, planMutants, secondLimit, secondTry, type Report, type RunResult } from './diff-mutants.ts'
import { openTemplates, REACH } from './mutant-lines.ts'

const FOR = 'for (const line of', T = '`', D = '$'
/** Each line in a file where it parses, and what the plan makes of it. */
const LINES: readonly (readonly [before: string, line: string, after: string, op: string, mutated?: string])[] = [
  // Structure: nothing on the line can be wrong by itself.
  ['', 'try {', '} catch {}', 'structure'],
  ['try {', '} catch (e) {', '}', 'structure'],
  ['try {', '} finally {', '}', 'structure'],
  ['const f = () => {', 'return [', '1] }', 'structure'],
  ['', 'const f = (a: string, ...more: readonly string[]): readonly string[] => {', 'return [a, ...more] }', 'structure'],
  ['', 'export const g = async (): Promise<void> => {', '}', 'structure'],
  ['', 'const receipt: Readonly<Record<string, number>> = {', 'a: 1 }', 'structure'],
  ['const o = {', 'moves: {', 'a: 1 } }', 'structure'],
  ['const xs = [1', '] as const;', '', 'structure'],
  ['', 'const lines = (n: number): readonly number[] => [', 'n]', 'structure'],
  // Behaviour that stands on a line much like those.
  ['', 'const f = (a = later()) => {', '}', 'drop-default', 'const f = (a) => {'],
  ['const o = {', "of: (seen, at = clock()) => {", '} }', 'drop-default', 'of: (seen, at) => {'],
  ['const f = () => {', 'return check(', '1) }', 'skip-statement', 'if (0) return check('],
  ['', 'const look = every(() => {', '})', 'void-value', 'const look = undefined && every(() => {'],
  ['const f = () => { try {', "} catch { return ''; }", '}', 'empty-block', '} catch {}'],
  ['const f = () => {', `${FOR} text.split('x')) {`, '} }', 'empty-loop', `${FOR} []) {`],
  ['const f = () => {', 'return rows.map((r) => {', 'return r }) }', 'empty-walk', 'return rows.slice(0, 0).map((r) => {'],
  ['const f = () => {', 'return { exit: r.status, ok: r.ok,', 'ms: 1 } }', 'drop-property', 'return { ok: r.ok,'],
  ['const f = () => ({', '...(mine ? { by: 1 } : {}), ...more })', '', 'fix-choice', '...(mine && false ? { by: 1 } : {}), ...more })'],
  ['const f = () => [', '...old.a, ...old.b]', '', 'drop-spread', '...old.b]'],
  // A template's expressions are code. Its text, and a string inside such an expression, are not.
  ['const s = [', `${T}${D}{ok ? 'PASS' : 'FAIL'} in all${T}]`, '', 'fix-choice', `${T}${D}{ok && false ? 'PASS' : 'FAIL'} in all${T}]`],
  ['const s = [', `${T}a ? b : ${D}{list(${T}in ${D}{x}${T})} of ${D}{n}${T}]`, '', 'empty-piece', `${T}a ? b :  of ${D}{n}${T}]`],
  ['fail(', "'say how to fix it')", '', 'empty-string', "'')"],
  ['const s = [', '`text and nothing in it`]', '', 'none', '`text and nothing in it`]'],
]
/** A repo with one committed file and a change of it, and what the measurement says of that change. */
async function measured(t: Parameters<typeof makeTmp>[0], before: string, after: string, tests: string): Promise<{ code: number; text: string }> {
  const repo = makeTmp(t, 'blind'), out: string[] = []
  const head = "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { f } from './a.ts'\n"
  put(repo, { 'package.json': { type: 'module' }, 'packages/a/a.ts': before, 'packages/a/a.test.ts': `${head}${tests}` })
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'one')
  put(repo, { 'packages/a/a.ts': after }); git(repo, 'commit', '-q', '-am', 'two')
  const io = { out: (s: string): void => { out.push(s) }, err: (s: string): void => { out.push(s) } }
  const code = await main(['--repo', repo, '--base', 'HEAD~1', '--direct', '--no-node-modules', '--no-cache'], io)
  return { code, text: out.join('\n').replaceAll(join(repo, '/'), '') }
}

describe('the lines no plain operator breaks', { concurrency: true }, () => {
  test('structure leaves the score, behaviour gets a mutation that changes what it does', () => {
    for (const [before, line, after, op, mutated] of LINES) {
      const src = [before, line, after].join('\n'), plan = planMutants([{ file: 'packages/a/a.ts', line: 2, text: line }], () => src), [m] = plan.mutants
      assert.deepEqual(plan.structure.length === 1 ? ['structure', undefined] : [m?.operator, m?.mutated], [op, mutated], line)
    }
  })
  test('each way to change a line has a line that needs it', () => {
    assert.deepEqual(new Set(LINES.map(([, , , op]) => op)), new Set(['structure', 'none', ...REACH.map((r) => r.id)]))
  })
  test('a way to change a line gives every change it knows, and none when the bracket or the value ends on a later line', () => {
    const ways = (id: string, line: string): readonly string[] | undefined => REACH.find((r) => r.id === id)?.make(line, line)
    assert.deepEqual(ways('fix-choice', 'ok ? a : b'), ['ok && false ? a : b', 'ok || true ? a : b'])
    assert.deepEqual(ways('empty-loop', '} for (const x of xs) go(x)'), ['} for (const x of []) go(x)'])
    assert.deepEqual(ways('empty-loop', 'for (const x of read('), [])
    assert.deepEqual(ways('drop-spread', '...first, ...rest'), ['...rest'])
    assert.deepEqual(ways('empty-piece', `${T}${D}{a}${D}{b}${T}`), [`${T}${D}{b}${T}`, `${T}${D}{a}${T}`])
  })
  test('only what stands in a template is opened: the template in it too, a string between two of them not', () => {
    const open = (src: string): string => openTemplates(src, stripCode(src)).replaceAll(/ +/g, ' ')
    assert.equal(open(`say(${T}b ${D}{f(${T}c ${D}{d}${T})} e${T})`), `say(${T} ${D}{f(${T} ${D}{d}${T})} ${T})`)
    assert.ok(!open(`${T}a${T} + '${D}{no}' + ${T}c${T}`).includes('no'))
  })
  test('red: the only untested behaviour of a change stands on such a line', async (t) => {
    const say = (piece: string): string => `export const f = (ok: boolean): string =>\n${piece}\n`
    const change = `${T}${D}{ok ? 'PASS' : 'FAIL'} guards${T}`, half = "test('red', () => { assert.equal(f(false), 'FAIL guards') })\n"
    const [weak, strong] = await Promise.all([measured(t, say("'x'"), say(change), half),
      measured(t, say("'x'"), say(change), `${half}test('green', () => { assert.equal(f(true), 'PASS guards') })\n`)])
    assert.deepEqual([weak.code, strong.code], [1, 0], weak.text + strong.text)
    assert.match(weak.text, /SURVIVED {2}packages\/a\/a\.ts:2 {2}fix-choice/)
  })
  test('green: a change of structure only has no score, and its lines are listed', async (t) => {
    const r = await measured(t, 'export const f = () => { return 1 }\n', 'export const f = () => {\n  try {\n    return 1\n  } finally {\n  }\n}\n',
      "test('f', () => { assert.equal(f(), 1) })\n")
    assert.equal(r.code, 0, r.text)
    assert.match(r.text, /STRUCTURE packages\/a\/a\.ts:2 {2}`try \{` {2}not scored/)
  })
})

describe('a hang', () => {
  const run = (ms: number) => (limit: number): Promise<RunResult> =>
    Promise.resolve({ code: ms > limit ? null : 0, timedOut: ms > limit, ms: Math.min(ms, limit), tail: '' })
  const red = (): Promise<RunResult> => Promise.resolve({ code: 1, timedOut: false, ms: 5, tail: '' })
  test('is caught when it comes back while the same tests finish without the mutant', async () => {
    assert.deepEqual(await secondTry(run(Infinity), run(10), 100), { status: 'hung', ms: 100 })
  })
  test('of a slow machine is never caught: a timeout there is a miss', async () => {
    assert.deepEqual(await secondTry(run(Infinity), run(400), 100), { status: 'timeout', ms: 100 })
  })
  test('is none when the mistake only makes the test slow: three times over the limit and then green has survived', async (t) => {
    const repo = makeTmp(t, 'slow')
    put(repo, { 'package.json': { type: 'module' }, 'README.md': 'x\n' })
    git(repo, 'init', '-q', '-b', 'main'); git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'one')
    put(repo, { 'packages/a/a.ts': 'export const f = (n: number): number => n * 2\n', 'packages/a/a.test.ts': "import { f } from './a.ts'\nvoid f\n" })
    git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'two')
    const first = 2 * 10 + 1000
    const judged = async (slower: number, words: readonly boolean[] = []): Promise<{
      report: Report; text: string; tries: readonly unknown[]; clean: unknown
    }> => {
      const tries: unknown[] = [], clean: unknown[] = []
      const report = await measure({ ...parseArgs(['--repo', repo, '--base', 'HEAD~1', '--direct', '--no-node-modules', '--no-cache']),
        group: (_argv, _cwd, env, limit, stop) => {
          if (env['SISO_DIFF_MUTANT'] === 'baseline') { clean.push(limit); return run(10)(limit) }
          tries.push([limit, stop])
          return words[tries.length - 1] === true 
            ? Promise.resolve({ code: null, timedOut: false, ms: 5, tail: '', over: 'bloated', byWords: true })
            : run(first * slower)(limit)
        } })
      return { report, text: formatReport(report).join('\n'), tries, clean: clean.at(-1) }
    }
    const [slow, stuck] = await Promise.all([judged(3), judged(Infinity)])
    assert.deepEqual([slow, stuck].map((r) => r.report.mutants.map((m) => m.status)), [['survived'], ['hung']])
    for (const r of [slow, stuck]) {
      assert.deepEqual(r.tries.slice(0, 2), [[first, true], [secondLimit(first), true]], 'both tries stop at the first red test')
      assert.equal(r.clean, secondLimit(first), 'the clean run beside it gets the same time')
      assert.match(r.text, /structure, not scored: 0; deleted: 0/)
    }
    // Its words alone say that memory ran out: the machine may have been full, so it is tried once more, beside the clean run.
    const [full, grows] = await Promise.all([judged(0, [true]), judged(0, [true, true])])
    assert.deepEqual([full, grows].map((r) => [r.report.mutants.map((m) => m.status), r.tries[1], r.clean]),
      ['survived', 'bloated'].map((said) => [[said], [secondLimit(first), true], secondLimit(first)]))
    assert.match(stuck.text,
      /HUNG .* hung twice while the same tests finished without it; tests: packages\/a\/a\.test\.ts .*\nscore: 100\.0% \(1 of 1 killed\) meets/)
    assert.match(slow.text, /SURVIVED .*` {2}tests: packages\/a\/a\.test\.ts .*\nscore: 0\.0% \(0 of 1 killed\) is below/)
  })
  test('that does not come back is judged by the second run', async () => {
    assert.deepEqual([(await secondTry(run(50), run(10), 100)).status, (await secondTry(red, run(10), 100)).status], ['survived', 'killed'])
  })
})

test('the error of a red test is told whole, with its empty lines, and nothing behind it', () => {
  assert.equal(errorBlock('error: |-\n  one\n\n  two\ncode: 1\n  three'), 'error: |-\n  one\n\n  two')
  assert.equal(errorBlock('ok 1 - fine'), '')
})
