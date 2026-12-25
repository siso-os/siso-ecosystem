import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { git, makeTmp, put } from '../../test-support/harness.ts'
import { measure, parseArgs, runGroup } from './diff-mutants.ts'
import { stickyKiller } from './sticky-killer.ts'

const tap = (name: string, code: number | null = 1, timedOut = false) =>
  ({ code, timedOut, ms: 2, tail: `   ${code ? 'not ' : ''}ok 3 - ${name}\n` })

test('anchored escaped probes cache isolated baselines, keep two names per pair and fall back on every non-kill', async () => {
  const checks: string[] = [], calls: string[][] = []
  const names = ['a+[x](.)', 'b', 'c']
  const sticky = stickyKiller(async ([arg = '']) => {
    checks.push(arg)
    return tap(names[checks.length - 1] ?? 'unexpected', 0)
  })
  const probe = (name: string, code: number | null = 0, timeout = false, file = 'x') => sticky(file, 't', async (args) => {
    calls.push([...args])
    return args.length === 1 ? tap(name) : tap(name, code, timeout)
  })
  assert.equal((await probe('a+[x](.)')).ms, 2)
  assert.equal((await probe('a+[x](.)', 1)).ms, 2)
  assert.deepEqual(calls, [['t'], [String.raw`--test-name-pattern=^a\+\[x\]\(\.\)$`, '--', 't']])
  assert.equal((await probe('b')).ms, 4)
  assert.equal((await probe('c', null)).ms, 6)
  assert.equal((await probe('c', 1, true)).ms, 6)
  assert.deepEqual(calls.slice(-3), [['--test-name-pattern=^c$', '--', 't'], ['--test-name-pattern=^b$', '--', 't'], ['t']])
  assert.equal((await probe('c', 1, false, 'y')).ms, 2)
  assert.deepEqual(calls.at(-1), ['t'])
  assert.equal((await probe('c', 1, false, 'y')).ms, 2)
  assert.equal(calls.at(-1)?.length, 3)
  assert.equal(checks.length, 3)
})

test('an isolated red or an empty match cannot establish a kill', async () => {
  for (const baseline of [tap('bad'), tap('other', 0), tap('bad', 0, true)]) {
    let checks = 0
    const sticky = stickyKiller(async () => { checks++; return baseline })
    await sticky('x', 't', async () => tap('bad'))
    const run = () => sticky('x', 't', async (args) => tap('bad', args.length === 1 ? 0 : 1))
    assert.equal((await run()).code, 0)
    assert.equal((await run()).code, 0)
    assert.equal(checks, 1)
  }
})

test('planted adjacent defects match the full runner while skipping unrelated setup on a sticky hit', async (t) => {
  const root = makeTmp(t, 'sticky'), log = join(makeTmp(t, 'counter'), 'events')
  git(root, 'init', '-q')
  put(root, {
    'x.ts': 'export const a = 0, b = 0, c = 0, d = 0',
    'test/x.test.ts': [
      "import { a, b, c } from '../x.ts'", "import { test } from 'node:test'", "import assert from 'node:assert/strict'",
      "import { appendFileSync } from 'node:fs'",
      "test('counter', () => appendFileSync(process.env.COUNT, 'x'))",
      "test('sum [a+b].', () => assert.equal(a + b, 4))",
      "test('other', () => assert.equal(c, 2))",
    ].join('\n'),
  })
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'before')
  put(root, { 'x.ts': ['a', 'b', 'c', 'd'].map((n) => `export const ${n} = 1 + 1`).join('\n') })
  git(root, 'commit', '-qam', 'after')
  const run = (...args: string[]) => measure( // no wall: the test counts in COUNT
    { ...parseArgs(['--repo', root, '--base', 'HEAD^', '--jobs', '1', '--direct', ...args]), group: runGroup },
    { ...process.env, COUNT: log })
  const first = await run()
  assert.equal(readFileSync(log, 'utf8'), 'xxxx')
  const full = await run('--test-cmd', 'node --test --test-reporter=tap')
  assert.equal(readFileSync(log, 'utf8'), 'xxxxxxxxx')
  assert.deepEqual(first.counts, full.counts)
  assert.deepEqual(first.mutants.map((r) => r.status), ['killed', 'killed', 'killed', 'survived'])
})
