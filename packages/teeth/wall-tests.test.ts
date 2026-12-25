// A test that writes to the home folder is named as the wall's: by the check of a change's own test files, and by a measurement it makes red.
import assert from 'node:assert/strict'
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { git, makeTmp, put } from '../../test-support/harness.ts'
import { copyOfHead } from './diff-mutants.ts'
import { judge, type Report } from './mutants.api.ts'

const CLI = resolve(import.meta.dirname, '../../bin/siso-diff-mutants.ts')
const A = "import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'\nimport { a } from './a.ts'\n"
const RIGHT = "if (a(1) !== 2) throw new Error('a')\n"

/** A repo whose newest commit adds `files`, and the command run in it with a temp folder of its own. */
function change(t: TestContext, files: Readonly<Record<string, string>>): { repo: string; tmp: string; run: (...args: string[]) => SpawnSyncReturns<string> } {
  const repo = makeTmp(t, 'wall-tests'), tmp = makeTmp(t, 'wall-tmp')
  git(repo, 'init', '-q', '.')
  put(repo, { 'package.json': { name: 'w', type: 'module', private: true }, 'packages/w/old.test.ts': "throw new Error('old')\n" })
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'one')
  put(repo, { 'packages/w/a.ts': 'export const a = (n: number): number => n + 1\nexport const b = (n: number): number => n + 1\n', ...files })
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'two')
  const env = { ...process.env, TMPDIR: tmp, HOME_OF_IT: makeTmp(t, 'wall-home') }
  return { repo, tmp, run: (...args) => spawnSync(process.execPath, [CLI, '--repo', repo, ...args], { encoding: 'utf8', env }) }
}

test('a test the wall breaks is named; one that is red anyway is not the wall\'s', (t) => {
  const { tmp, run } = change(t, {
    'packages/w/home.test.ts': `${A}mkdtempSync(process.env.HOME_OF_IT + '/x')\n${RIGHT}`,
    'packages/w/own.test.ts': `${A}const { TMPDIR: tmp, XDG_CACHE_HOME: cache, XDG_CONFIG_HOME: config } = process.env
      for (const d of [tmp, config]) mkdtempSync(d + '/x')
      mkdirSync(cache + '/deep', { recursive: true }); writeFileSync(cache + '/deep/file', 'x'.repeat(300_000))\n${RIGHT}`,
  })
  const both = run('--behind-wall', '--base', 'HEAD~1')
  assert.equal(both.status, 1, both.stdout + both.stderr)
  assert.match(both.stdout, /^behind-wall: 2 test file\(s\), .*; the wall breaks 1; their cache holds 0\.3 MB, a copy of it takes \d+ ms\n/)
  assert.match(both.stdout, /\n {2}the wall breaks it: packages\/w\/home\.test\.ts [^]*\nBehind the wall a test writes only to its own copy/)
  assert.doesNotMatch(both.stdout, /own\.test|old\.test/)
  const all = run('--behind-wall', '--all')
  assert.match(all.stdout, /; the wall breaks 1;[^]*\n {2}red without the wall too: packages\/w\/old\.test\.ts /)
  const second = run('--behind-wall', '--base', 'HEAD~1', '--shard', '2/2')
  assert.deepEqual([second.status, second.stdout.replace(/, \S+, \d+ s;.*/, '')], [0, 'behind-wall: 1 test file(s)\n'], second.stdout)

  const measured = run('--base', 'HEAD~1')
  assert.equal(measured.status, 2, measured.stdout)
  assert.match(measured.stderr, /^diff-mutants: the wall breaks packages\/w\/home\.test\.ts: green without it, red behind it\. Behind the wall .*\npackages\/w\/home\.test\.ts\n/)
  const said = [run('--behind-wall'), run('--behind-wall', '--all', '--odd')].map((r) => [r.status, r.stderr.replace(/'--odd'.*\n/, '')])
  assert.deepEqual(said, [[2, 'behind-wall: give --base REF or --all, and --shard as I/N\n'], [2, 'behind-wall: Unknown option ']])
  assert.deepEqual(readdirSync(tmp).filter((f) => f.startsWith('siso-d')), [], 'nothing it made is left')
})

test('a measurement: the baseline fills the cache, and no mistake reads what the one before it left there', (t) => {
  const { run } = change(t, { 'packages/w/a.test.ts': `${A}const f = process.env.XDG_CACHE_HOME + '/f', was = existsSync(f) ? readFileSync(f, 'utf8') : ''
    if (was !== (process.env.SISO_DIFF_MUTANT === 'baseline' ? '' : 'x')) throw new Error('read ' + was)
    appendFileSync(f, 'x')\n${RIGHT}` })
  const r = run('--base', 'HEAD~1', '--jobs', '1', '--json'), report: Report = JSON.parse(r.stdout)
  assert.deepEqual(report.mutants.map((m) => [m.line, m.status]), [[1, 'killed'], [2, 'survived']], r.stdout)
})

test('the copy of HEAD is its committed tree with a history of its own, and a folder without a commit has none', (t) => {
  const { repo } = change(t, {}), dir = makeTmp(t, 'wall-copy')
  put(repo, { 'packages/w/a.ts': 'not committed\n' })
  copyOfHead(repo, dir)
  assert.match(readFileSync(join(dir, 'packages/w/a.ts'), 'utf8'), /^export const a/)
  assert.equal(git(dir, 'status', '--porcelain'), ''); assert.equal(git(dir, 'rev-list', '--count', 'HEAD').trim(), '1')
  const empty = makeTmp(t, 'wall-empty'), into = makeTmp(t, 'wall-into'); git(empty, 'init', '-q', '.')
  assert.throws(() => { copyOfHead(empty, into) }, /could not read the tree of HEAD/)
  assert.ok(!existsSync(join(into, '.git')))
})

test('red behind the wall is the wall\'s only when it is green without it and red behind it twice', async () => {
  const says = async (...codes: readonly number[]): Promise<string> => {
    const left = [...codes], next = () => Promise.resolve({ code: left.shift() ?? 9, timedOut: false, tail: '' })
    return (await judge(join('a', 'b.test.ts'), next, next)).said
  }
  assert.deepEqual([await says(0), await says(1, 1, 1), await says(1, 0), await says(1, 1, 0)],
    ['green', 'red without the wall too', 'green the second time', 'the wall breaks it'])
})
