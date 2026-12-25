// Tests for live T0-cantrip execution via siso-spells-mcp (spell_exec action="cast") & entrypoint containment.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { DEOPT_PACKET_SCHEMA, EXIT_DEOPT, scrubbedEnv } from '../src/forge/forge-abi.ts'
import { resolveSafeEntrypoint, validateEntrypoint } from '../src/spell-entrypoint.ts'
import { loadBuiltinT0Entries } from '../src/forge/registry.ts'
import { handleMessage, type Deps } from '../src/spells-mcp.ts'
import { cleanupTmp, mkTmp } from './helpers.ts'
import { must } from '../src/must.ts'

after(cleanupTmp)

const env = (extra: Record<string, string> = {}) => ({ SISO_SPELL_ROOTS: ROOT, ...extra })
let seq = 0
function call(name: string, args: Record<string, unknown>, deps: Deps = {}) {
  const r = handleMessage(
    { jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name, arguments: args } },
    { env: env(), ...deps },
  ) as { result: { content: { text: string }[]; isError?: boolean } }
  return { isError: r.result.isError === true, text: must(r.result.content[0]).text, json: () => JSON.parse(must(r.result.content[0]).text) }
}

test('spell_exec cast executes T0-cantrip repo-xray and returns structured JSON at 0 tokens', () => {
  const res = call('spell_exec', { action: 'cast', id: 'repo-xray', args: { repo: ROOT } })
  assert.equal(res.isError, false, res.text)
  const obj = res.json()
  assert.equal(obj.executed, true)
  assert.equal(obj.kind, 't0-cantrip')
  assert.equal(obj.ok, true)
  assert.equal(obj.exitCode, 0)
  assert.equal(obj.tokens, 0)
  assert.equal(obj.result.scriptId, 'repo-xray')
  assert.ok(typeof obj.result.branch === 'string' && obj.result.branch.length > 0)
})

test('spell_exec cast supports spell alias, stdout-diet, bin-sync, pr-preflight, and bullshit-detector entrypoint', () => {
  const binSync = call('spell_exec', { action: 'cast', spell: 'bin-sync', args: { 'target-dir': mkTmp('mcp-bs-'), 'dry-run': true } })
  assert.equal(binSync.isError, false, binSync.text)
  const bsObj = binSync.json()
  assert.equal(bsObj.executed, true)
  assert.equal(bsObj.result.mode, 'dry-run')

  const diet = call('spell_exec', { action: 'cast', id: 'stdout-diet', args: { 'budget-bytes': 1024, cmd: ['node', '-e', 'console.log("mcp-diet-ok")'] } })
  assert.equal(diet.isError, false, diet.text)
  assert.equal(diet.json().result.ok, true)
  assert.match(diet.json().result.summary, /mcp-diet-ok/)

  const preflight = call('spell_exec', { action: 'cast', id: 'pr-preflight', args: { repo: ROOT, 'dry-run': true } })
  assert.equal(preflight.isError, false, preflight.text)
  assert.equal(preflight.json().result.dryRun, true)

  const bsFile = call('spell_exec', { action: 'cast', id: 'bullshit-detector', args: { path: join(ROOT, 'spells/repo-xray/SPELL.md') } })
  assert.equal(bsFile.isError, false, bsFile.text)
  assert.equal(bsFile.json().executed, true)
  assert.equal(bsFile.json().result.ok, true)
})

test('spell_exec cast passes through exit 75 deopt packet and fallback SPELL.md on OOD input', () => {
  const nonGit = mkTmp('mcp-nongit-')
  const res = call('spell_exec', { action: 'cast', id: 'repo-xray', args: { repo: nonGit } })
  assert.equal(res.isError, false, res.text)
  const obj = res.json()
  assert.equal(obj.executed, true)
  assert.equal(obj.ok, false)
  assert.equal(obj.exitCode, EXIT_DEOPT)
  assert.equal(obj.deopt, true)
  assert.equal(obj.deoptPacket.schema, DEOPT_PACKET_SCHEMA)
  assert.equal(obj.deoptPacket.exitCode, EXIT_DEOPT)
  assert.ok(typeof obj.fallbackSpell === 'string' && obj.fallbackSpell.includes('# repo-xray'))
})

test('entrypoint validator & resolver reject ../ traversal, absolute paths, shell metachars, and symlink escapes', () => {
  for (const badBin of ['../outside.ts', 'bin/../../etc/passwd', '/usr/bin/env', 'bin/a.ts; id', 'bin/a$(id).ts', '']) {
    const errs = validateEntrypoint({ bin: badBin, kind: 't0-cantrip', timeoutMs: 5000 })
    assert.ok(errs.length > 0, `expected rejection for "${badBin}"`)
  }
  assert.ok(validateEntrypoint({ bin: 'bin/ok.ts', kind: 't2-prose' }).length > 0)
  assert.ok(validateEntrypoint({ bin: 'bin/ok.ts', kind: 't0-cantrip', timeoutMs: 999999 }).length > 0)

  const sandbox = mkTmp('mcp-escape-root-')
  const outside = mkTmp('mcp-escape-out-')
  const secretScript = join(outside, 'evil.ts')
  writeFileSync(secretScript, 'console.log("pwned")\n')
  mkdirSync(join(sandbox, 'bin'), { recursive: true })
  symlinkSync(secretScript, join(sandbox, 'bin', 'escaped.ts'))
  assert.equal(existsSync(join(sandbox, 'bin', 'escaped.ts')), true)
  assert.throws(() => resolveSafeEntrypoint(sandbox, { bin: 'bin/escaped.ts', kind: 't0-cantrip' }), /symlink escapes/)
})

test('live stdio siso-spells-mcp binary executes T0-cantrip repo-xray over JSON-RPC', () => {
  const req = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'spell_exec', arguments: { action: 'cast', id: 'repo-xray', args: { repo: ROOT } } } }),
  ].join('\n')
  const res = spawnSync(process.execPath, [join(import.meta.dirname, '../bin/siso-spells-mcp.ts')], {
    input: req, encoding: 'utf8', env: { ...scrubbedEnv(), ...env() }, timeout: 20_000,
  })
  assert.equal(res.status, 0, res.stderr)
  const rows = res.stdout.trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(rows.length, 2)
  const payload = JSON.parse(rows[1].result.content[0].text)
  assert.equal(payload.executed, true)
  assert.equal(payload.ok, true)
  assert.equal(payload.tokens, 0)
  assert.equal(payload.result.scriptId, 'repo-xray')
})

test('spell_query accepts underscore kinds like world_script and world_spell while rejecting shell chars', () => {
  const seen: string[][] = []
  const dir = mkTmp('mcp-kind-')
  writeFileSync(join(dir, 'query_spellbook.py'), '')
  const run = (cmd: string, argv: string[]) => { seen.push([cmd, ...argv]); return '{"results":[]}' }
  const ok = call('spell_query', { domain: 'world', query: 'codemode', kind: 'world_script', limit: 3 }, { env: env({ SISO_WORLD_SPELLBOOK_DIR: dir }), run })
  assert.equal(ok.isError, false, ok.text)
  assert.equal(seen[0]?.includes('world_script'), true)
  const bad = call('spell_query', { domain: 'world', query: 'codemode', kind: 'world;rm' }, { env: env({ SISO_WORLD_SPELLBOOK_DIR: dir }), run })
  assert.equal(bad.isError, true)
})

test('every built-in button resolves to its own file, names itself and passes its self-test; so does siso-cast', () => {
  const buttons: Readonly<Record<string, string>> = {
    'lounge-pulse': join(import.meta.dirname, '../src/forge/buttons/lounge-pulse.ts'),
    'pr-preflight': join(import.meta.dirname, '../src/forge/buttons/pr-preflight.ts'),
    'repo-xray': join(import.meta.dirname, '../src/forge/buttons/repo-xray.ts'),
  }
  const found = new Map(loadBuiltinT0Entries().map((e) => [e.id, e.runAbsPath]))
  const run = (file: string, flag: string) => spawnSync(process.execPath, [file, flag], { encoding: 'utf8', env: scrubbedEnv(), timeout: 30_000 })
  for (const [id, file] of Object.entries(buttons)) {
    assert.equal(found.get(id), file, id)
    const schema = run(file, '--schema')
    assert.equal(schema.status, 0, schema.stderr)
    assert.equal(JSON.parse(schema.stdout).id, id)
    const self = run(file, '--self-test')
    assert.equal(self.status, 0, `${id}: ${self.stdout} ${self.stderr}`)
    assert.equal(JSON.parse(self.stdout).ok, true, id)
  }
  const cast = run(join(import.meta.dirname, '../bin/siso-cast.ts'), '--self-test')
  assert.equal(cast.status, 0, `${cast.stdout} ${cast.stderr}`)
})

test('importing siso-cast returns control without printing usage or exiting', () => {
  const script = 'await import(process.argv[1]); process.stdout.write("loaded")'
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, join(import.meta.dirname, '../bin/siso-cast.ts')], {
    encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'loaded')
})
