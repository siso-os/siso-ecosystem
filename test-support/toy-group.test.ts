// The stand-in for `node --test` that lint-and-diff uses: it must answer as the real one does, or that test proves nothing.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { makeTmp, put } from './support.ts'
import { toyGroup } from './toy-group.ts'

const HEAD = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\n"
const TWO = `${HEAD}import { one } from './one.ts'
test('is one', () => { assert.equal(one, 1) })
test('is a number', () => { assert.equal(typeof one, 'number') })
`
const toy = (t: TestContext, files: Readonly<Record<string, string>> = {}): string => {
  const dir = makeTmp(t, 'toy')
  put(dir, { 'one.ts': 'export const one: number = 1\n', 'one.test.ts': TWO, ...files })
  return dir
}

test('it says what each test did, and which one failed first', async (t) => {
  const trees = new Set<string>(), dir = toy(t), start = toyGroup(trees)
  assert.deepEqual(await start(['node', '--test', 'one.test.ts'], dir, {}, 1000),
    { code: 0, timedOut: false, ms: 1, tail: 'ok 1 - is one\nok 2 - is a number' })
  put(dir, { 'one.ts': 'export const one: number = 2\n' })
  assert.deepEqual(await start(['one.test.ts'], dir, {}, 1000),
    { code: 1, timedOut: false, ms: 1, tail: 'not ok 1 - is one\nok 2 - is a number', failure: 'is one' })
  assert.deepEqual([...trees], [dir])
})

test('it runs only the tests whose name was asked for', async (t) => {
  const { tail } = await toyGroup()(['--test-name-pattern=number', 'one.test.ts'], toy(t), {}, 1000)
  assert.equal(tail, 'ok 1 - is a number')
})

test('a file that a file imports is read as well', async (t) => {
  const dir = toy(t, { 'one.ts': "export { one } from './deep/one.ts'\n", 'deep/one.ts': 'export const one: number = 1\n' })
  assert.equal((await toyGroup()(['one.test.ts'], dir, {}, 1000)).code, 0)
  put(dir, { 'deep/one.ts': 'export const one: number = 2\n' })
  assert.equal((await toyGroup()(['one.test.ts'], dir, {}, 1000)).failure, 'is one')
})

test('a file that does not load is red under its own name', async (t) => {
  const dir = toy(t, { 'bad.test.ts': `${HEAD}import { gone } from './one.ts'\ntest('x', () => { gone })\n` })
  const { code, tail, failure } = await toyGroup()(['one.test.ts', 'bad.test.ts'], dir, {}, 1000)
  assert.deepEqual([code, failure], [1, 'bad.test.ts'])
  assert.match(tail, /\nnot ok 3 - bad\.test\.ts\nSyntaxError: /)
})

test('the text that the tool holds in memory takes the place of that file, and of no other, and is marked as read', async (t) => {
  const dir = toy(t), hitFile = join(dir, 'hit'), patch = join(dir, 'patch.json'), run = toyGroup()
  const held = (file: string): void => {
    put(dir, { 'patch.json': { targetUrl: pathToFileURL(join(dir, file)).href, source: 'export const one = 5', hitFile } })
  }
  held('two.ts')
  assert.equal((await run(['one.test.ts'], dir, { SISO_SCHEMATA_PATCH: patch }, 1000)).code, 0)
  assert.equal(existsSync(hitFile), false)
  held('one.ts')
  assert.equal((await run(['one.test.ts'], dir, { SISO_SCHEMATA_PATCH: patch }, 1000)).failure, 'is one')
  assert.equal(existsSync(hitFile), true)
})
