// T0 entrypoints: validation, containment and execution.
import assert from 'node:assert/strict'
import { symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { assertEntrypoint, executeEntrypoint, resolveSafeEntrypoint, validateEntrypoint, type SpellEntrypoint } from '../src/spell-entrypoint.ts'
import { mkTmp } from './helpers.ts'

test('entrypoint validation names every fault', () => {
  const ep = { bin: 'a/b.mjs', kind: 't0-cantrip' }
  const msgs = (over: unknown) => validateEntrypoint(over).map((f) => { assert.equal(f.code, 'entrypoint'); return f.msg })
  assert.deepEqual(msgs({ ...ep, timeoutMs: 60_000, abi: 'x', defaultArgs: ['--a'] }), [])
  assert.deepEqual(msgs({ ...ep, timeoutMs: 1 }), [])
  for (const v of [null, [], 'x']) assert.deepEqual(msgs(v), ['entrypoint must be a JSON object'])
  assert.deepEqual(msgs({ ...ep, extra: 1 }), ['unknown entrypoint key "extra"'])
  assert.deepEqual(msgs({ ...ep, kind: 'x' }), ['entrypoint.kind must be "t0-cantrip"'])
  for (const bin of [undefined, '', 3]) assert.deepEqual(msgs({ ...ep, bin }), ['entrypoint.bin must be a non-empty repo-relative path'])
  for (const bin of ['/abs/bin', join('~', 'home', 'bin'), '~a', 'a\\b', 'a/../b', 'a;b', 'a b', 'a//b', 'a/']) {
    assert.deepEqual(msgs({ ...ep, bin }), [`entrypoint.bin "${bin}" must be a safe repo-relative path without "..", leading "/", or shell metacharacters`],
      bin)
  }
  for (const timeoutMs of [0, 60_001, 1.5, '5']) assert.deepEqual(msgs({ ...ep, timeoutMs }), ['entrypoint.timeoutMs must be an integer in 1..60000'])
  for (const abi of ['', 2]) assert.deepEqual(msgs({ ...ep, abi }), ['entrypoint.abi must be a non-empty string'])
  for (const defaultArgs of ['x', [1], ['a;b']]) assert.deepEqual(msgs({ ...ep, defaultArgs }), ['entrypoint.defaultArgs must be an array of safe strings'])
  assert.throws(() => assertEntrypoint({ ...ep, kind: 'x', abi: '' }),
    { message: 'entrypoint.kind must be "t0-cantrip"; entrypoint.abi must be a non-empty string' })
  assert.doesNotThrow(() => assertEntrypoint(ep))
})

test('an entrypoint runs inside its root with the argv built from its args', () => {
  const root = mkTmp('siso-ep-')
  writeFileSync(join(root, 'echo.mjs'), `const a = process.argv.slice(2)
if (a.includes('--deopt')) { console.error(' why '); console.log('{"d":1}'); process.exit(75) }
if (a.includes('--fail')) { console.log('plain text'); process.exit(3) }
if (a.includes('--hang')) { setInterval(() => {}, 1000) }
else console.log(JSON.stringify({
  a, cwd: process.cwd(), ctx: process.env.NODE_TEST_CONTEXT ?? null, path: Boolean(process.env.PATH), x: process.env.X ?? null }))
`)
  const ep: SpellEntrypoint = { bin: 'echo.mjs', kind: 't0-cantrip' }
  const invoke = (args: Record<string, unknown>, e: SpellEntrypoint = ep, opts = {}) => executeEntrypoint(root, 'id', e, args, opts)
  const argv = (args: Record<string, unknown>, e: SpellEntrypoint = ep) => (invoke(args, e).result as { a: string[] }).a
  assert.deepEqual(argv({}), ['--json'])
  assert.deepEqual(argv({ argv: ['x', 'y'], path: 'ignored' }), ['x', 'y', '--json'])
  assert.deepEqual(argv({ argv: ['--json'] }), ['--json'])
  for (const meta of ['--schema', '--self-test', '--help']) assert.deepEqual(argv({ argv: [meta] }), [meta])
  assert.deepEqual(argv({ argv: ['--', '--json'] }), ['--json', '--', '--json'])
  assert.deepEqual(argv({ paths: ['p', 1, 'q'], path: 'no' }, { ...ep, defaultArgs: ['d'] }), ['d', 'p', 'q', '--json'])
  assert.deepEqual(argv({ path: 'only', cwd: root, proseOnly: true, timeoutMs: 5000 }), ['only', '--json'])
  assert.deepEqual(argv({ t: true, f: false, n: null, u: undefined, list: [1, 'b'], obj: { k: 1 }, num: 2, s: 'v', '--pre': 'p' }),
    ['--t', '--list', '1', '--list', 'b', '--obj', '{"k":1}', '--num', '2', '--s', 'v', '--pre', 'p', '--json'])
  assert.deepEqual(argv({ cmd: ['a', 2], v: 'w' }), ['--v', 'w', '--json', '--', 'a', '2'])
  assert.deepEqual(argv({ cmd: [] }), ['--json'])
  assert.throws(() => invoke({ argv: [1] }), { message: 'args.argv must contain clean strings' })
  assert.throws(() => invoke({ argv: ['a\0'] }), { message: 'args.argv must contain clean strings' })

  const other = mkTmp('siso-cwd-')
  const full = invoke({ cwd: other }, ep, { env: { NODE_TEST_CONTEXT: 'child', X: '1' } })
  const seen = full.result as Record<string, unknown>
  assert.equal(String(seen['cwd']).endsWith(other.split('/').at(-1) as string), true)
  assert.deepEqual([seen['ctx'], seen['path'], seen['x']], [null, true, '1'])
  const { wallMs: _w2, result: _r2, ...rest } = full
  assert.deepEqual(rest, { id: 'id', root, executed: true, kind: 't0-cantrip', bin: 'echo.mjs', ok: true, exitCode: 0, tokens: 0, costUsd: 0 })
  assert.equal((invoke({ cwd: '' }).result as { cwd: string }).cwd.endsWith(root.split('/').at(-1) as string), true)

  const { wallMs: _w1, ...deopt } = invoke({ argv: ['--deopt'] }, ep, { fallbackSpellMd: 'fb' })
  assert.deepEqual(deopt, { id: 'id', root, executed: true, kind: 't0-cantrip', bin: 'echo.mjs', ok: false, exitCode: 75, deopt: true,
    deoptPacket: { d: 1 }, fallbackSpell: 'fb', stderr: 'why', tokens: 0, costUsd: 0 })
  assert.equal('fallbackSpell' in invoke({ argv: ['--deopt'] }), false)
  const failed = invoke({ argv: ['--fail'] })
  assert.deepEqual([failed.ok, failed.exitCode, failed.result, 'stderr' in failed], [false, 3, 'plain text', false])
  assert.throws(() => invoke({ argv: ['--hang'], timeoutMs: 100 }), /^Error: entrypoint execution failed: .*ETIMEDOUT/)
  assert.throws(() => invoke({ argv: ['--hang'] }, { ...ep, timeoutMs: 100 }), /ETIMEDOUT/)
  assert.throws(() => invoke({ argv: ['--hang'], timeoutMs: -1 }, { ...ep, timeoutMs: 100 }), /ETIMEDOUT/)

  assert.throws(() => resolveSafeEntrypoint(root, { ...ep, bin: 'gone.mjs' }), { message: 'entrypoint.bin not found: gone.mjs' })
  writeFileSync(join(other, 'out.mjs'), '')
  symlinkSync(join(other, 'out.mjs'), join(root, 'out.mjs'))
  assert.throws(() => resolveSafeEntrypoint(root, { ...ep, bin: 'out.mjs' }), { message: 'entrypoint.bin symlink escapes spell root: out.mjs' })
  assert.throws(() => resolveSafeEntrypoint(root, { ...ep, bin: '.' }), { message: 'entrypoint.bin escapes spell root: .' })
})
