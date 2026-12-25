// The forge registry index, cast telemetry and the siso-cast menu and dispatcher.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { buildCastMenu, castScript, splitDispatcherArgs } from '../src/forge/cast-dispatch.ts'
import {
  appendCastTelemetry, atomicWriteFile, estimateTokens, loadBuiltinT0Entries, loadRegistryIndex, readCastTelemetry, rebuildRegistryIndex, sha256,
} from '../src/forge/registry.ts'
import { untimed } from './forge-capture.ts'
import { mkTmp } from './helpers.ts'

function registry(): string {
  const reg = mkTmp('siso-reg-')
  const add = (id: string, spell: unknown, forge?: unknown, run = 'console.log(1)\n') => {
    const d = join(reg, 'spells', id)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'spell.json'), typeof spell === 'string' ? spell : JSON.stringify(spell))
    writeFileSync(join(d, 'run.ts'), run)
    if (forge) writeFileSync(join(d, 'forge.json'), JSON.stringify(forge))
  }
  add('zed', {})
  add('abc', { title: 'Abc title', mana: { targetCastMs: 7 }, invocation: { triggers: ['abc go', 4] } },
    { description: 'does abc', inputs: { a: { required: true }, b: {} }, savedTokensEst: 11, savedWallMsEst: 12 })
  add('broken', '{nope')
  add('Bad_Id', {})
  mkdirSync(join(reg, 'spells', 'norun'))
  writeFileSync(join(reg, 'spells', 'norun', 'spell.json'), '{}')
  mkdirSync(join(reg, 'spells', 'nojson'))
  writeFileSync(join(reg, 'spells', 'nojson', 'run.ts'), '')
  writeFileSync(join(reg, 'spells', 'file'), '')
  return reg
}

test('the registry index holds one exact entry per complete spell', () => {
  const reg = registry(), index = rebuildRegistryIndex(reg)
  const hash = sha256('console.log(1)\n').slice(0, 16)
  assert.deepEqual(index.scripts, [
    { id: 'abc', title: 'Abc title', description: 'does abc', tier: 'T0-cantrip', triggers: ['abc go'], inputs: ['a*', 'b?'], targetCastMs: 7,
      savedTokensEst: 11, savedWallMsEst: 12, runRelPath: 'spells/abc/run.ts', sha256: hash },
    { id: 'zed', title: 'zed', description: 'zed', tier: 'T0-cantrip', triggers: [], inputs: [], targetCastMs: 50, savedTokensEst: 800,
      savedWallMsEst: 2500, runRelPath: 'spells/zed/run.ts', sha256: hash }])
  assert.equal(index.count, 2)
  assert.equal(index.schema, 'siso.cast.index/1')
  assert.equal(readFileSync(join(reg, 'index.json'), 'utf8'), `${JSON.stringify(index, null, 2)}\n`)
  assert.deepEqual(readdirSync(reg).toSorted(), ['index.json', 'spells'])
  assert.deepEqual(rebuildRegistryIndex(join(mkTmp('siso-reg-'), 'new')).scripts, [])
  const titled = mkTmp('siso-reg-')
  mkdirSync(join(titled, 'spells', 't'), { recursive: true })
  writeFileSync(join(titled, 'spells', 't', 'spell.json'), '{"title":"T title"}')
  writeFileSync(join(titled, 'spells', 't', 'run.ts'), '')
  assert.equal(rebuildRegistryIndex(titled).scripts[0]?.description, 'T title')
})

test('a stored index is reused only when it is a real index', () => {
  const reg = mkTmp('siso-reg-'), path = join(reg, 'index.json')
  const stored = { schema: 'siso.cast.index/1', generatedAt: 'then', count: 9, scripts: [] }
  writeFileSync(path, JSON.stringify(stored))
  assert.deepEqual(loadRegistryIndex(reg), stored)
  for (const bad of ['{x', JSON.stringify({ ...stored, schema: 'x' }), JSON.stringify({ ...stored, scripts: 1 })]) {
    writeFileSync(path, bad)
    assert.equal(loadRegistryIndex(reg).count, 0, bad)
    assert.notEqual(JSON.parse(readFileSync(path, 'utf8')).generatedAt, 'then')
  }
  const file = join(reg, 'a', 'b', 'c.txt')
  atomicWriteFile(file, 'hi')
  assert.equal(readFileSync(file, 'utf8'), 'hi')
  assert.deepEqual(readdirSync(join(reg, 'a', 'b')), ['c.txt'])
  assert.equal(estimateTokens('12345'), 2)
})

test('built-in entries come from sealed spells with a T0 entrypoint', () => {
  const root = mkTmp('siso-builtin-')
  assert.deepEqual(loadBuiltinT0Entries(root), [])
  const add = (id: string, body: unknown) => {
    mkdirSync(join(root, 'spells', id), { recursive: true })
    writeFileSync(join(root, 'spells', id, 'spell.json'), typeof body === 'string' ? body : JSON.stringify(body))
  }
  writeFileSync(join(root, 'run.mjs'), 'x')
  const ep = { bin: 'run.mjs', kind: 't0-cantrip' }
  add('b', { entrypoint: ep })
  add('a', { title: 'A', entrypoint: ep, mana: { targetCastMs: 3 }, invocation: { triggers: ['go', 1] } })
  add('plain', { title: 'none' })
  add('other', { entrypoint: { bin: 'run.mjs', kind: 'x' } })
  add('gone', { entrypoint: { bin: 'no.mjs', kind: 't0-cantrip' } })
  add('junk', '{x')
  mkdirSync(join(root, 'spells', 'empty'))
  const out = loadBuiltinT0Entries(root)
  const common = { tier: 'T0-cantrip', inputs: [], savedTokensEst: 1200, savedWallMsEst: 3000, runRelPath: 'run.mjs', sha256: sha256('x').slice(0, 16) }
  assert.deepEqual(out.map(({ runAbsPath, ...e }) => { assert.equal(runAbsPath?.endsWith('run.mjs'), true); return e }), [
    { id: 'a', title: 'A', description: 'A', triggers: ['go'], targetCastMs: 3, ...common },
    { id: 'b', title: 'b', description: 'b', triggers: [], targetCastMs: 50, ...common }])
})

test('cast telemetry appends rows and reads back only real ones', () => {
  const reg = join(mkTmp('siso-tel-'), 'r')
  assert.deepEqual(readCastTelemetry(reg), [])
  const row = { ts: 't', id: 'a', exitCode: 0, wallMs: 1, deopt: false, ok: true }
  appendCastTelemetry(reg, row)
  writeFileSync(join(reg, 'casts.jsonl'), `${readFileSync(join(reg, 'casts.jsonl'), 'utf8')}\n{torn\n{"id":"b"}\n{"exitCode":1}\n  \n`)
  assert.deepEqual(readCastTelemetry(reg), [row])
})

test('the menu trims descriptions until it fits the budget', () => {
  const reg = mkTmp('siso-menu-')
  const entry = (i: number, description: string, inputs: string[] = []) => ({ id: `s${String(i).padStart(2, '0')}`, title: 't', description,
    tier: 'T0-cantrip', triggers: [], inputs, targetCastMs: 5, savedTokensEst: 1, savedWallMsEst: 1, runRelPath: 'x', sha256: 'y' })
  const write = (scripts: unknown[]) => writeFileSync(join(reg, 'index.json'), JSON.stringify({ schema: 'siso.cast.index/1', generatedAt: '', count: 0,
    scripts }))
  write([entry(1, 'd'.repeat(72), ['a*', 'b?']), entry(2, 'e'.repeat(73))])
  const menu = buildCastMenu(reg)
  assert.deepEqual(menu.menuLines, [`s01 [a*,b?] <5ms $0 | ${'d'.repeat(72)}`, `s02 [none] <5ms $0 | ${'e'.repeat(71)}…`])
  assert.deepEqual(menu.scripts, [{ id: 's01', inputs: ['a*', 'b?'], targetCastMs: 5, description: 'd'.repeat(72), tier: 'T0-cantrip' },
    { id: 's02', inputs: [], targetCastMs: 5, description: 'e'.repeat(72), tier: 'T0-cantrip' }])
  const est = Math.ceil(menu.menuLines.join('\n').length / 4)
  const { wallMs: _w, menuLines: _m, scripts: _s, ...rest } = menu
  assert.deepEqual(rest, { schema: 'siso.cast.index/1', ok: true, registry: reg, count: 2, estimatedTokens: est, withinTokenBudget: true, tokens: 0,
    costUsd: 0 })
  const shape = (n: number) => {
    write(Array.from({ length: n }, (_, i) => entry(i, 'z'.repeat(200))))
    const m = buildCastMenu(reg)
    return [m.scripts[0]?.description.length, m.estimatedTokens < 500, m.withinTokenBudget]
  }
  assert.deepEqual(shape(20), [72, true, true])
  assert.deepEqual(shape(22), [60, true, true])
  assert.deepEqual(shape(30), [36, true, true])
  assert.deepEqual(shape(100), [12, false, false])
  // exactly at the budget still trims: 1996 characters are 499 tokens, 2000 are 500
  const sized = (len: number) => { write([{ ...entry(1, 'd'), id: 'x'.repeat(len) }]); return buildCastMenu(reg) }
  const overhead = ' [none] <5ms $0 | d'.length
  assert.deepEqual([sized(1996 - overhead).estimatedTokens, sized(1996 - overhead).withinTokenBudget], [499, true])
  assert.equal(sized(2000 - overhead).withinTokenBudget, false)

  write([entry(1, 'mine'), { ...entry(2, 'also'), id: 'repo-xray' }])
  const all = buildCastMenu(reg, { includeBuiltins: true })
  assert.equal(all.scripts.filter((s) => s.id === 'repo-xray').length, 1)
  assert.equal(all.scripts.find((s) => s.id === 'repo-xray')?.description, 'also')
  assert.ok(all.count > 2)
  assert.deepEqual(all.scripts.map((s) => s.id), all.scripts.map((s) => s.id).toSorted((a, b) => a.localeCompare(b)))
  assert.equal(buildCastMenu(reg).count, 2)
})

test('casting a script returns its exit, output and telemetry', () => {
  const reg = mkTmp('siso-cast-')
  const add = (id: string, body: string) => {
    mkdirSync(join(reg, 'spells', id), { recursive: true })
    writeFileSync(join(reg, 'spells', id, 'spell.json'), '{}')
    writeFileSync(join(reg, 'spells', id, 'run.ts'), body)
  }
  add('echo', 'console.log(JSON.stringify({ a: process.argv.slice(2), c: process.cwd(), n: process.env.NODE_TEST_CONTEXT ?? null }))')
  add('quiet', 'process.exit(0)')
  add('noisy', "console.error(' bad '); process.exit(75)")
  add('hang', 'setInterval(() => {}, 1000)')
  writeFileSync(join(reg, 'spells', 'echo', 'forge.json'), '{"savedTokensEst":5,"savedWallMsEst":6}')
  const cast = (id: string, args: string[] = [], extra = {}) => castScript({ id, registryDir: reg, args, ...extra })
  const invalid = cast('No_Good')
  assert.deepEqual([invalid.exitCode, invalid.stderr, invalid.deopt, invalid.loggedTelemetry], [2, 'siso-cast: invalid script id "No_Good"\n', false, false])
  assert.deepEqual(untimed(invalid.stdout), { schema: 'siso.cast-abi/1', ok: false, exitCode: 2, scriptId: 'No_Good',
    error: 'invalid script id "No_Good" (must be kebab-case)', tokens: 0, costUsd: 0 })
  const missing = cast('ghost')
  assert.deepEqual([missing.exitCode, missing.stderr, missing.deopt, missing.loggedTelemetry], [2, 'siso-cast: script "ghost" not found\n', false, false])
  assert.deepEqual(untimed(missing.stdout), { schema: 'siso.cast-abi/1', ok: false, exitCode: 2, scriptId: 'ghost',
    error: `script "ghost" not found in registry ${reg}`, tokens: 0, costUsd: 0 })
  assert.equal(existsSync(join(reg, 'casts.jsonl')), false)

  const cwd = mkTmp('siso-cwd-')
  const ran = cast('echo', ['x'], { cwd })
  assert.deepEqual([ran.exitCode, ran.stderr, ran.deopt, ran.loggedTelemetry], [0, '', false, true])
  const seen = JSON.parse(ran.stdout)
  assert.deepEqual([seen.a, seen.n, seen.c.endsWith(cwd.split('/').at(-1))], [['x', '--json'], null, true])
  assert.deepEqual(JSON.parse(cast('echo', ['--json']).stdout).a, ['--json'])
  assert.deepEqual(JSON.parse(cast('echo', ['--schema']).stdout).a, ['--schema'])
  const meta = cast('echo', ['--self-test'])
  assert.deepEqual([JSON.parse(meta.stdout).a, meta.loggedTelemetry], [['--self-test'], false])
  assert.deepEqual(readCastTelemetry(reg).map(({ ts: _t, wallMs: _m, ...r }) => r),
    Array.from({ length: 2 }, () => ({ id: 'echo', exitCode: 0, deopt: false, ok: true, savedTokensEst: 5, savedWallMsEst: 6 })))

  const quiet = cast('quiet')
  assert.deepEqual(untimed(quiet.stdout), { schema: 'siso.cast-abi/1', ok: true, exitCode: 0, scriptId: 'quiet', error: 'exited with code 0', tokens: 0,
    costUsd: 0 })
  const noisy = cast('noisy')
  assert.deepEqual([noisy.exitCode, noisy.deopt, noisy.stderr], [75, true, ' bad \n'])
  assert.deepEqual(untimed(noisy.stdout), { schema: 'siso.cast-abi/1', ok: false, exitCode: 75, scriptId: 'noisy', error: 'bad', tokens: 0, costUsd: 0 })
  assert.deepEqual(readCastTelemetry(reg).at(-1) && [readCastTelemetry(reg).at(-1)?.deopt, readCastTelemetry(reg).at(-1)?.ok], [true, false])
  const hung = cast('hang', [], { timeoutMs: 150 })
  assert.equal(hung.exitCode, 124)
  assert.deepEqual(untimed(hung.stdout), { schema: 'siso.cast-abi/1', ok: false, exitCode: 124, scriptId: 'hang', error: 'script timed out after 150ms',
    tokens: 0, costUsd: 0 })
  add('flood', "process.stdout.write('x'.repeat(2 * 1024 * 1024))")
  const flood = cast('flood')
  assert.equal(flood.exitCode, 1)
  assert.match(String(untimed(flood.stdout)['error']), /ENOBUFS/)

  const built = castScript({ id: 'repo-xray', registryDir: reg, args: ['--schema'], includeBuiltins: true })
  assert.equal(JSON.parse(built.stdout).id, 'repo-xray')
  assert.equal(castScript({ id: 'repo-xray', registryDir: reg, args: ['--schema'] }).exitCode, 2)
  chmodSync(join(reg, 'spells', 'quiet', 'run.ts'), 0o644)
})

test('dispatcher flags are lifted out and the rest forwarded', () => {
  assert.deepEqual(splitDispatcherArgs([], 'd'), { registryDir: 'd', timeoutMs: 15000, wantJson: false, passthrough: [] })
  assert.deepEqual(splitDispatcherArgs(['--registry', 'r', '--timeout-ms', '5', 'a'], 'd'), { registryDir: 'r', timeoutMs: 5, wantJson: false,
    passthrough: ['a'] })
  assert.deepEqual(splitDispatcherArgs(['--registry=r2', '--timeout-ms=7', '--json', 'b'], 'd'),
    { registryDir: 'r2', timeoutMs: 7, wantJson: true, passthrough: ['--json', 'b'] })
  assert.deepEqual(splitDispatcherArgs(['--registry'], 'd'), { registryDir: 'd', timeoutMs: 15000, wantJson: false, passthrough: [] })
  assert.deepEqual(splitDispatcherArgs(['--timeout-ms'], 'd').timeoutMs, 15000)
})
