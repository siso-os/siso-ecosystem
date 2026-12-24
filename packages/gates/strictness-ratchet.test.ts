import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { KIT_ROOT, makeTmp, put } from '../../test-support/support.ts'
import { compare, countErrors, main, tighten } from './strictness-ratchet.ts'
import { NATIVE_TSC } from '../contract/contract.api.ts'

const OUT = ['src/a.ts(3,7): error TS2322: Type \'number | undefined\' is not assignable to type \'number\'.',
  'src/a.ts(4,7): error TS2532: Object is possibly \'undefined\'.', 'src/b.ts(1,1): error TS2322: x',
  'warning: not a diagnostic'].join('\n')
const F = 'noUncheckedIndexedAccess'

test('countErrors reads per-file counts from tsc --pretty false output', () => {
  assert.deepEqual(countErrors(OUT), { 'src/a.ts': 2, 'src/b.ts': 1 })
})

test('a rise in any file is red, a drop is a tighten hint, and tighten never raises', () => {
  const base = { schema: 'siso.strictness/1' as const, flags: { [F]: { 'src/a.ts': 2, 'src/c.ts': 1 } } }
  const r = compare(base, { [F]: { 'src/a.ts': 2, 'src/b.ts': 1 } })
  assert.deepEqual(r.rises, [`src/b.ts: 1 ${F} error(s), baseline 0 (+1); fix the new ones`])
  assert.deepEqual(r.drops, [`src/c.ts: 0 ${F} error(s), baseline 1; tighten it with --write`])
  assert.deepEqual(compare(base, { [F]: { 'src/a.ts': 3 } }).rises.length, 1, 'one more error in a held file is a rise')
  assert.deepEqual(compare(base, { [F]: { 'src/a.ts': 1 } }).rises, [])
  const lowered = tighten(base, { [F]: { 'src/a.ts': 1, 'src/b.ts': 4 } }).flags[F]
  assert.deepEqual(lowered, { 'src/a.ts': 1 }, 'a new file never enters a held flag')
  assert.deepEqual(tighten(base, { [F]: { 'src/a.ts': 5 } }).flags[F], { 'src/a.ts': 2 }, 'a count is never raised')
  const fresh = tighten({ schema: 'siso.strictness/1', flags: {} }, { x: { 'a.ts': 3 } }).flags['x']
  assert.deepEqual(fresh, { 'a.ts': 3 }, 'a new flag starts at its measure')
})

test('LIVE TypeScript 7: the ratchet holds a real project at its baseline and goes red on one new unchecked index', (t) => {
  const repo = makeTmp(t, 'ratchet')
  const tsc = join(KIT_ROOT, NATIVE_TSC)
  put(repo, {
    'tsconfig.json': { include: ['src'],
      compilerOptions: { strict: true, noEmit: true, types: [], lib: ['es2023'], target: 'es2023', module: 'nodenext' },
    },
    'src/a.ts': 'const xs: number[] = []\nexport const first: number = xs[0]\n',
    'strictness-baseline.json': { schema: 'siso.strictness/1', flags: { [F]: {} } },
  })
  assert.equal(main(['--repo', repo, '--tsc', tsc]), 1, 'an unbaselined error is a rise')
  assert.equal(main(['--repo', repo, '--tsc', tsc, '--write']), 0)
  assert.equal(main(['--repo', repo, '--tsc', tsc]), 1, 'write never admits a file the flag already holds')
  put(repo, { 'strictness-baseline.json': { schema: 'siso.strictness/1', flags: { [F]: { 'src/a.ts': 1 } } } })
  assert.equal(main(['--repo', repo, '--tsc', tsc]), 0, 'at the baseline')
  put(repo, { 'src/b.ts': 'const ys: string[] = []\nexport const y: string = ys[1]\n' })
  assert.equal(main(['--repo', repo, '--tsc', tsc]), 1, 'one new unchecked index is red')
  put(repo, { 'src/a.ts': 'export const first = 1\n', 'src/b.ts': 'export const y = 1\n' })
  assert.equal(main(['--repo', repo, '--tsc', tsc]), 0)
  assert.equal(main(['--repo', repo, '--tsc', tsc, '--write']), 0)
  const tightened = JSON.parse(readFileSync(join(repo, 'strictness-baseline.json'), 'utf8')).flags[F]
  assert.deepEqual(tightened, {}, 'tightened to zero')
  assert.equal(main(['--repo', repo, '--tsc', join(repo, 'no-such-tsc')]), 2, 'a checker that cannot run is no green')
})

test('with no TypeScript 7 in the repo the ratchet measures with its tsc', (t) => {
  const repo = makeTmp(t, 'ratchet-tsc')
  put(repo, {
    'tsconfig.json': { include: ['src'], compilerOptions: { strict: true, noEmit: true, types: [], lib: ['es2023'], target: 'es2023' } },
    'src/a.ts': 'export const one = 1\n',
    'strictness-baseline.json': { schema: 'siso.strictness/1', flags: { [F]: {} } },
  })
  mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true })
  symlinkSync(join(KIT_ROOT, NATIVE_TSC), join(repo, 'node_modules/.bin/tsc'))
  assert.equal(main(['--repo', repo]), 0)
})
