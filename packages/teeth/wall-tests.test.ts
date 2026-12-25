// A test that writes to the home folder is named as the wall's: by the check of a change's own test files, and by a measurement it makes red.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { git, makeTmp, put } from '../../test-support/harness.ts'
import { judge } from './mutants.api.ts'

const CLI = resolve(import.meta.dirname, '../../bin/siso-diff-mutants.ts')

test('a test the wall breaks is named; one that is red anyway is not the wall\'s', (t) => {
  const repo = makeTmp(t, 'wall-tests'), home = makeTmp(t, 'wall-home'), env = { ...process.env, HOME_OF_IT: home, XDG_RUNTIME_DIR: home }
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, '--repo', repo, ...args], { encoding: 'utf8', env })
  const file = (body: string): string => `import { mkdtempSync } from 'node:fs'\nimport { a } from './a.ts'\n${body}\n`
  git(repo, 'init', '-q', '.')
  put(repo, { 'package.json': { name: 'w', type: 'module', private: true }, 'packages/w/old.test.ts': "throw new Error('old')\n" })
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'one')
  put(repo, { 'packages/w/a.ts': 'export const a = (n: number): number => n + 1\n',
    'packages/w/home.test.ts': file("mkdtempSync(process.env.HOME_OF_IT + '/x')\nif (a(1) !== 2) throw new Error('a')"),
    'packages/w/own.test.ts': file(`const { TMPDIR: tmp, XDG_CACHE_HOME: cache, XDG_RUNTIME_DIR: run = tmp } = process.env
      for (const d of [tmp, cache, run]) mkdtempSync(d + '/x')\nif (a(1) !== 2) throw new Error('a')`) })
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'two')

  const both = run('--behind-wall', '--base', 'HEAD~1')
  assert.equal(both.status, 1, both.stdout + both.stderr)
  assert.match(both.stdout, /^behind-wall: 2 test file\(s\), .*; the wall breaks 1; their cache holds \d+\.\d MB, a copy of it takes \d+ ms\n/)
  assert.match(both.stdout, /\n {2}the wall breaks it: packages\/w\/home\.test\.ts /)
  assert.doesNotMatch(both.stdout, /own\.test|old\.test/)
  const all = run('--behind-wall', '--all')
  assert.match(all.stdout, /; the wall breaks 1;.*\n(?:.*\n)* {2}red without the wall too: packages\/w\/old\.test\.ts /)

  const measured = run('--base', 'HEAD~1')
  assert.equal(measured.status, 2, measured.stdout)
  assert.match(measured.stderr, /^diff-mutants: the wall breaks packages\/w\/home\.test\.ts: green without it, red behind it\. Behind the /)
  assert.equal(run('--behind-wall').status, 2)
})

test('red behind the wall is the wall\'s only when it is green without it and red behind it again', async () => {
  const says = async (...codes: readonly number[]): Promise<string> => {
    const left = [...codes], next = () => Promise.resolve({ code: left.shift() ?? 9, timedOut: false, tail: '' })
    return (await judge(join('a', 'b.test.ts'), next, next)).said
  }
  assert.deepEqual([await says(0), await says(1, 1), await says(1, 0, 0), await says(1, 0, 1)],
    ['green', 'red without the wall too', 'green the second time', 'the wall breaks it'])
})
