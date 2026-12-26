// diff-mutants: what node runs decides a mutant. A mutation type stripping erases is no mutant; a changed file in a dot
// directory is still measured against the tests that import it.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { git as gitAt, makeTmp, put } from '../../test-support/harness.ts'
import {
  formatReport, main, measure, mutationVerdict, parseArgs, parses, planMutants, runGroup, runtimeOf, type DiffLine, type Report,
} from './diff-mutants.ts'

const changed = (src: string, lines: readonly number[], file = 'src/m.ts'): DiffLine[] =>
  lines.map((line) => ({ file, line, text: src.split('\n')[line - 1] ?? '' }))

test('runtimeOf is the stripped program with each line\'s spacing collapsed; null when it does not parse', () => {
  assert.equal(runtimeOf('const a: number =  1\n  let  b'), 'const a = 1\nlet b')
  assert.equal(runtimeOf('interface R { a: number }\nx()'), '\nx()')
  assert.equal(runtimeOf('const a = ('), null)
  assert.equal(parses('x = 1'), true)
  assert.equal(parses('x = ('), false)
})

test('an interface member or a type the stripper erases is a type-only line, never a mutant', () => {
  const src = ['export interface Row {', '  readonly a: number', '  readonly b: string', '}', 'export const total = (r: Row): number => r.a + 1']
    .join('\n')
  const plan = planMutants(changed(src, [2, 3, 5]), () => src)
  assert.equal(plan.suppressed['type-only'], 2)
  assert.deepEqual(plan.mutants.map((m) => `${m.line} ${m.operator}`), ['5 plus-to-minus'])
  // Both list operators only touch the tuple type, so the first mutant that changes the program is the deletion.
  const tuple = ["const pick = (): ['a', 'b'] => ['a', 'b']", "export const t: ['a', 'b'] = pick()"].join('\n')
  const tp = planMutants(changed(tuple, [2]), () => tuple)
  assert.deepEqual(tp.mutants.map((m) => `${m.line} ${m.operator} ${m.mutated}`), ['2 delete-line '])
  assert.equal(tp.suppressed['type-only'], undefined)
})

test('a line no mutation changes and none erases stays a survivor; a line after a nested template is still read', () => {
  const src = ['export const xs = [', '`only text, and nothing in it to change`]'].join('\n')
  const plan = planMutants(changed(src, [2]), () => src)
  assert.deepEqual(plan.mutants.map((m) => `${m.line} ${m.operator}`), ['2 none'])
  assert.equal(plan.noOperator, 1)
  assert.equal(plan.suppressed['type-only'], undefined)
  const nested = ["const q = (s: string): string => `'${s.replace(/'/g, `'\\\\''`)}'`", 'export const ok = (a: number): boolean => a > 1']
    .join('\n')
  const np = planMutants(changed(nested, [2]), () => nested)
  assert.deepEqual(np.mutants.map((m) => `${m.line} ${m.operator}`), ['2 gt-to-ge'])
})

test('a changed file in a dot directory is measured against the test that imports it', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'diff-mutants-dot-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args: string[]): void => {
    const r = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', ...args], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  mkdirSync(join(repo, '.hooks')); mkdirSync(join(repo, 'test'))
  writeFileSync(join(repo, '.hooks', 'guard.ts'), 'export const allow = (n: number): boolean => n !== 0\n')
  writeFileSync(join(repo, 'test', 'guard.test.ts'), [
    "import assert from 'node:assert/strict'", "import { test } from 'node:test'", "import { allow } from '../.hooks/guard.ts'",
    "test('allow', () => { assert.equal(allow(0), false); assert.equal(allow(1), true) })", ''].join('\n'))
  git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-q', '-m', 'base')
  writeFileSync(join(repo, '.hooks', 'guard.ts'), 'export const allow = (n: number): boolean => n > 0\n')
  git('commit', '-q', '-am', 'change')
  const out: string[] = []
  const code = await main(['--repo', repo, '--base', 'HEAD~1', '--direct', '--no-node-modules', '--jobs', '1', '--no-cache', '--json'],
    { out: (s) => out.push(s), err: (s) => out.push(s) })
  const report = JSON.parse(out.join('\n')) as Report
  assert.deepEqual(report.mutants.map((m) => `${m.file}:${m.line} ${m.operator} ${m.status} ${m.tests.join(',')}`),
    ['.hooks/guard.ts:1 gt-to-ge killed test/guard.test.ts'])
  assert.equal(code, 0)
})

test('a working-copy receipt covers dynamic data and cannot be swapped between mutants', async t => {
  const repo = makeTmp(t, 'dm-copy'), cache = makeTmp(t, 'dm-kept'), diff = join(makeTmp(t, 'dm-plan'), 'change.diff')
  gitAt(repo, 'init', '-q')
  put(repo, { 'package.json': { type: 'module' }, 'src/m.ts': 'export {}\n', 'policy.txt': 'strict',
    'src/m.test.ts': "import {test} from 'node:test'\nimport assert from 'node:assert/strict'\nimport {readFileSync} from 'node:fs'\n" +
      "import {first, second} from './m.ts'\ntest('policy', () => { assert.ok(second(3)); " +
      "if (readFileSync('policy.txt', 'utf8') === 'strict') assert.ok(first(2)) })\n" })
  gitAt(repo, 'add', '.'); gitAt(repo, 'commit', '-qm', 'before')
  put(repo, { 'src/m.ts': 'export const first = (n: number) => n >= 2\nexport const second = (n: number) => n >= 2\n' })
  writeFileSync(diff, gitAt(repo, 'diff', '--unified=0', '--src-prefix=a/', '--dst-prefix=b/', '--no-ext-diff'))
  const opts = parseArgs(['--repo', repo, '--diff-file', diff, '--cache-dir', cache])
  const before = await measure(opts)
  assert.equal(before.counts.killed, 1)
  assert.equal(before.counts.survived, 1)
  assert.ok((await measure(opts)).mutants.every(m => m.ms === 0))
  const [a, b] = readdirSync(cache).map(f => join(cache, f))
  assert.ok(a && b)
  const receipt = readFileSync(a)
  writeFileSync(a, readFileSync(b)); writeFileSync(b, receipt)
  const repaired = await measure(opts)
  assert.deepEqual(repaired.counts, before.counts)
  assert.ok(repaired.mutants.every(m => m.ms > 0))
  put(repo, { 'policy.txt': 'relaxed' })
  const after = await measure(opts)
  assert.equal(after.counts.survived, 2)
  assert.ok(after.mutants.every(m => m.ms > 0))
})

test('V-08 timeouts, missing commands and signals are never assertion kills', async (t) => {
  for (const code of [null, 2, 126, 127, 128, 137]) assert.equal(mutationVerdict({ code, timedOut: false }), 'infra')
  assert.equal(mutationVerdict({ code: 124, timedOut: false }), 'timeout')
  assert.equal(mutationVerdict({ code: null, timedOut: true }), 'timeout')
  assert.equal(mutationVerdict({ code: 0, timedOut: false }), 'survived')
  assert.equal(mutationVerdict({ code: 1, timedOut: false }), 'killed')
  const root = makeTmp(t, 'infra'), tOut = join(makeTmp(t, 'timeout'), 'ms')
  gitAt(root, 'init', '-q')
  put(root, {
    'src/x.ts': 'export const value = false;',
    'src/x.test.ts': "import './x.ts';",
    'runner.cjs': "const e = process.env; if (e.SISO_DIFF_MUTANT !== 'baseline') "
      + "require('fs').writeFileSync(e.T_OUT, e.SISO_DIFF_MUTANT_TIMEOUT_MS), process.exit(Number(e.RESULT))",
  })
  gitAt(root, 'add', '.'); gitAt(root, 'commit', '-qm', 'before')
  put(root, { 'src/x.ts': 'export const value = true;' })
  gitAt(root, 'commit', '-qam', 'after')
  const opts = { ...parseArgs(['--repo', root, '--base', 'HEAD^', '--test-cmd', 'node runner.cjs', '--cache-dir', makeTmp(t, 'cache')]),
    group: runGroup } // no wall: the runner writes to T_OUT
  for (const RESULT of ['124', '127', '1']) {
    const r = await measure(opts, { ...process.env, RESULT, T_OUT: tOut })
    // a custom --test-cmd prints no TAP locations, so the mutant's tests count as the whole baseline: 4x plus 3 s, 5 s floor
    assert.equal(readFileSync(tOut, 'utf8'), String(Math.max(5_000, Math.ceil(4 * (r.baseline?.ms ?? NaN)) + 3_000)),
      'each mutant gets 4x its tests\' baseline plus 3 s (5 s floor), exported')
    const expected = RESULT === '124' ? 'timeout' : RESULT === '127' ? 'infra' : 'killed'
    assert.equal(r.mutants[0]?.status, expected)
    assert.equal(r.counts[expected], 1)
    assert.equal(r.score, RESULT === '1' ? 100 : 0)
    assert.equal(r.ok, RESULT === '1')
    if (RESULT === '1') {
      const warm = await measure(opts, { ...process.env, RESULT, T_OUT: tOut })
      assert.ok(warm.baseline)
      assert.ok((warm.mutants[0]?.ms ?? 0) > 0, 'an opaque command never supplies a deterministic receipt')
      assert.equal(warm.counts.killed, 1)
    }
    assert.deepEqual(readdirSync(opts.cacheDir ?? ''), [])
    assert.ok(formatReport(r).at(-1)?.includes(RESULT === '1' ? '1 of 1 killed' : '0 of 1 killed'))
  }
})
