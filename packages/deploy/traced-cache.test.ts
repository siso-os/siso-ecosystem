import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { makeTmp } from '../../test-support/support.ts'
import { inputsKey, inputState, lookup, parseTrace, runTraced, tracedCacheAvailable } from './traced-cache.ts'

test('parseTrace keeps only paths under the workspace, normalised, de-duplicated and sorted (pure)', () => {
  const trace = ['O /ws/src/a.ts', 'O /ws/./src/a.ts', 'S /ws/flag.txt', 'D /ws/src', 'O /usr/lib/libc.so', 'X /ws/../etc/passwd', 'garbage', 'O /ws'].join('\n')
  assert.deepEqual(parseTrace(trace, '/ws'), [
    { path: '.', kind: 'O' }, { path: 'flag.txt', kind: 'S' }, { path: 'src', kind: 'D' }, { path: 'src/a.ts', kind: 'O' },
  ])
})

test('the inputs key moves with a read file, a listed directory and a probed missing path; never with an unread file', (t) => {
  const ws = makeTmp(t, 'tc-key')
  writeFileSync(join(ws, 'in.txt'), 'one'); writeFileSync(join(ws, 'other.txt'), 'x'); mkdirSync(join(ws, 'd'))
  const inputs = [{ path: 'in.txt', kind: 'O' as const }, { path: 'flag.txt', kind: 'S' as const }, { path: 'd', kind: 'D' as const }]
  const k0 = inputsKey(ws, 'salt', inputs)
  writeFileSync(join(ws, 'other.txt'), 'changed but never read')
  assert.equal(inputsKey(ws, 'salt', inputs), k0, 'an unread file is not an input')
  assert.notEqual(inputsKey(ws, 'other-salt', inputs), k0, 'the salt (node, tracer, command, TZ) is part of the key')
  writeFileSync(join(ws, 'in.txt'), 'two')
  const k1 = inputsKey(ws, 'salt', inputs)
  assert.notEqual(k1, k0, 'a changed byte in a read file invalidates')
  writeFileSync(join(ws, 'flag.txt'), '')
  const k2 = inputsKey(ws, 'salt', inputs)
  assert.notEqual(k2, k1, 'a path that was absent and now exists invalidates')
  writeFileSync(join(ws, 'd', 'new.ts'), '')
  assert.notEqual(inputsKey(ws, 'salt', inputs), k2, 'a new entry in a listed directory invalidates')
  assert.equal(inputState(ws, { path: 'd', kind: 'S' }), 'dir', 'a stat of a directory depends on its type only')
  assert.equal(inputState(ws, { path: 'gone', kind: 'O' }), 'missing')
})

test('LIVE bwrap+ftrace: an unchanged input is served from the store, a mutated input re-runs, a red is never stored', async (t) => {
  assert.ok(tracedCacheAvailable(), 'bwrap and gcc are required hosts for the traced cache (a missing one fails, never skips)')
  const ws = makeTmp(t, 'tc-ws')
  const store = makeTmp(t, 'tc-store')
  writeFileSync(join(ws, 'in.txt'), 'good')
  writeFileSync(join(ws, 'unread.txt'), 'never read')
  // A deterministic "test": reads in.txt, probes flag.txt, fails when the input says bad, and reports its TZ.
  writeFileSync(join(ws, 'check.ts'), [
    "import { existsSync, readFileSync } from 'node:fs'",
    "const v = readFileSync('in.txt', 'utf8').trim()",
    "const flag = existsSync('flag.txt')",
    "process.stdout.write(`ran ${v} flag=${flag} tz=${process.env.TZ}\\n`)",
    "if (v === 'bad') process.exit(1)",
  ].join('\n'))
  const cmd = ['node', 'check.ts']
  const opts = { root: ws, store }
  const t0 = performance.now()
  const first = await runTraced(cmd, opts)
  const coldMs = performance.now() - t0
  assert.equal(first.cached, false); assert.equal(first.ok, true, first.stderr)
  assert.match(first.stdout, /ran good flag=false tz=UTC/, 'the sandbox pins TZ=UTC')
  assert.ok(first.inputs >= 3, `traced ${first.inputs} inputs (check.ts, in.txt, flag.txt at least)`)

  const t1 = performance.now()
  const second = await runTraced(cmd, opts)
  const warmMs = performance.now() - t1
  assert.equal(second.cached, true, 'nothing it read changed: the stored pass is served')
  assert.equal(second.stdout, '', 'a served pass runs nothing')
  assert.equal(second.key, first.key)

  writeFileSync(join(ws, 'unread.txt'), 'edited, still never read')
  assert.notEqual(lookup(cmd, opts), null, 'editing a file the test never read keeps the pass')

  writeFileSync(join(ws, 'in.txt'), 'good again')
  assert.equal(lookup(cmd, opts), null, 'a mutated input file invalidates the cache')
  const third = await runTraced(cmd, opts)
  assert.equal(third.cached, false); assert.match(third.stdout, /ran good again/)

  writeFileSync(join(ws, 'flag.txt'), '')
  const fourth = await runTraced(cmd, opts)
  assert.equal(fourth.cached, false, 'the probed missing path now exists: re-run')
  assert.match(fourth.stdout, /flag=true/)
  rmSync(join(ws, 'flag.txt'))

  writeFileSync(join(ws, 'in.txt'), 'bad')
  const red = await runTraced(cmd, opts)
  assert.equal(red.ok, false); assert.equal(red.cached, false)
  const redAgain = await runTraced(cmd, opts)
  assert.equal(redAgain.cached, false, 'a red verdict is never stored or replayed')
  assert.equal(redAgain.ok, false)
  console.log(`# traced-cache: cold traced run ${coldMs.toFixed(1)} ms, served pass ${warmMs.toFixed(1)} ms over ${first.inputs} inputs`)
})
