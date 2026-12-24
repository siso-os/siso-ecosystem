// Catches: a line with behaviour that leaves the mutation score as structure, or that counts as missed because no operator reaches it;
// and a slow machine's timeout that counts as a caught mistake.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { git, makeTmp, put } from '../../test-support/harness.ts'
import { main, measure, parseArgs, planMutants, secondLimit, secondTry, type RunResult } from './diff-mutants.ts'
import { REACH } from './mutant-lines.ts'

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
    const limits: number[] = []
    const judged = async (slower: number): Promise<readonly string[]> => (await measure({
      ...parseArgs(['--repo', repo, '--base', 'HEAD~1', '--direct', '--no-node-modules', '--no-cache']),
      group: (_argv, _cwd, env, limit) => {
        if (env['SISO_DIFF_MUTANT'] === 'baseline') return run(10)(limit)
        limits.push(limit)
        return run((limits[0] ?? 0) * slower)(limit)
      } })).mutants.map((m) => m.status)
    assert.deepEqual(await judged(3), ['survived'])
    assert.deepEqual(limits.slice(0, 2), [limits[0], secondLimit(limits[0] ?? 0)])
    assert.deepEqual(await judged(Infinity), ['hung'])
  })
  test('that does not come back is judged by the second run', async () => {
    assert.deepEqual([(await secondTry(run(50), run(10), 100)).status, (await secondTry(red, run(10), 100)).status], ['survived', 'killed'])
  })
})
