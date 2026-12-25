import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { defaultRun, ToolError } from '../src/spells-mcp-query.ts'
import { handleMessage, type Deps, type TOOLS } from '../src/spells-mcp.ts'
import { catalog, mkDir, put } from './prompts-catalog.ts'
import { mkTmp } from './helpers.ts'
import { must } from '../src/must.ts'

const env = (extra: Record<string, string> = {}) => ({ SISO_SPELL_ROOTS: ROOT, ...extra })
let n = 0
const call = (name: string, args: Record<string, unknown>, deps: Deps = {}) => {
  const r = handleMessage({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } },
    { env: env(), ...deps }) as { result: { content: { text: string }[]; isError?: boolean } }
  return { isError: r.result.isError === true, text: must(r.result.content[0]).text, json: () => JSON.parse(must(r.result.content[0]).text) }
}

test('initialize, ping and notifications follow JSON-RPC 2.0', () => {
  const init = handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) as { result: { protocolVersion: string;
    capabilities: Record<string, unknown>; serverInfo: { name: string } } }
  assert.equal(init.result.protocolVersion, '2025-03-26')
  assert.deepEqual(init.result.capabilities, { tools: {} })
  assert.equal(init.result.serverInfo.name, 'siso-spells-mcp')
  assert.equal(handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), undefined)
  assert.deepEqual((handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' }) as { result: Record<string, unknown> }).result, {})
  assert.equal((handleMessage({ jsonrpc: '2.0', id: 3, method: 'nope' }) as { error: { code: number } }).error.code, -32601)
  assert.equal((handleMessage({ id: 4 }) as { error: { code: number } }).error.code, -32600)
})

test('tools/list exposes exactly two tools with a small schema footprint', () => {
  const r = handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) as { result: { tools: typeof TOOLS } }
  assert.deepEqual(r.result.tools.map((t) => t.name), ['spell_query', 'spell_exec'])
  const domain = must(r.result.tools[0]).inputSchema.properties.domain
  assert.deepEqual(domain?.enum, ['spells', 'world', 'pantheon', 'gq', 'corpus', 'lounge', 'prompts'])
  assert.ok(JSON.stringify(r.result.tools).length < 1800, 'turn-0 schema stays small')
})

test('spell_query "spells" searches sealed spells and grimoires', () => {
  const hits = call('spell_query', { domain: 'spells', query: 'oracle membrane negative control', limit: 3 }).json()
  assert.equal(hits[0].id, 'oracle-membrane')
  assert.equal(hits[0].type, 'spell')
  assert.ok(hits.length <= 3)
  const g = call('spell_query', { domain: 'spells', query: 'live core', kind: 'grimoire' }).json()
  assert.ok(g.some((h: { id: string; type: string }) => h.id === 'live-core' && h.type === 'grimoire'))
  assert.deepEqual(call('spell_query', { domain: 'spells', query: 'zzzqqq' }).json(), [])
})

test('spell_query validates input and degrades gracefully when a backend is absent', () => {
  assert.equal(call('spell_query', { domain: 'nope', query: 'x' }).isError, true)
  assert.equal(call('spell_query', { domain: 'spells', query: '--help' }).isError, true)
  const empty = call('spell_query', { domain: 'spells', query: '' })
  assert.equal(empty.isError, true)
  assert.equal(empty.text, 'query must be a non-empty string of at most 300 chars')
  const missing = mkTmp('siso-absent-')
  for (const [domain, key] of [['world', 'SISO_WORLD_SPELLBOOK_DIR'], ['pantheon', 'SISO_WORLD_SPELLBOOK_DIR'], ['gq', 'SISO_GQ_ATLAS_DIR'],
    ['corpus', 'SISO_BEDROCK_DIR'], ['lounge', 'SISO_IDEAS_LOUNGE_DIR']]) {
    const r = call('spell_query', { domain, query: 'law' }, { env: env({ [must(key)]: missing }) })
    assert.equal(r.isError, true, domain)
    assert.match(r.text, /not found/, domain)
  }
})

test('spell_query routes world, pantheon, gq, corpus and lounge to the real subcommands without a shell', () => {
  const dir = mkTmp('siso-backends-')
  for (const f of ['query_spellbook.py', 'siso_gq_atlas.py', 'lounge.py']) writeFileSync(join(dir, f), '')
  mkdirSync(join(dir, 'bin')); writeFileSync(join(dir, 'bin', 'siso-kb.ts'), '')
  const seen: string[][] = []
  const run = (cmd: string, argv: string[]) => { seen.push([cmd, ...argv.map((a) => a.replace(dir, '<d>'))]); return '{"ok":true}' }
  const e = env({ SISO_WORLD_SPELLBOOK_DIR: dir, SISO_GQ_ATLAS_DIR: dir, SISO_BEDROCK_DIR: dir, SISO_IDEAS_LOUNGE_DIR: dir })
  call('spell_query', { domain: 'world', query: 'moats', kind: 'spell', limit: 5 }, { env: e, run })
  call('spell_query', { domain: 'pantheon', query: 'consensus' }, { env: e, run })
  call('spell_query', { domain: 'pantheon', query: 'gaps' }, { env: e, run })
  call('spell_query', { domain: 'gq', query: 'oracle' }, { env: e, run })
  call('spell_query', { domain: 'corpus', query: 'physics' }, { env: e, run })
  call('spell_query', { domain: 'corpus', query: 'what type for prices', also: 'integer minor units', limit: 50 }, { env: e, run })
  call('spell_query', { domain: 'lounge', query: 'Ostrom', kind: 'pantheon-seed', limit: 4 }, { env: e, run })
  call('spell_query', { domain: 'lounge', query: 'digest', limit: 5 }, { env: e, run })
  assert.deepEqual(seen, [
    ['python3', '<d>/query_spellbook.py', 'search', 'moats', '--kind', 'spell', '--limit', '5', '--json'],
    ['python3', '<d>/query_spellbook.py', 'pantheon-lookup', 'consensus', '--json'],
    ['python3', '<d>/query_spellbook.py', 'pantheon-gaps', '--json'],
    ['python3', '<d>/siso_gq_atlas.py', 'search', 'oracle', '--limit', '10', '--json'],
    ['node', '<d>/bin/siso-kb.ts', 'ask', '--json', '--repo', '<d>', '--limit', '10', 'physics'],
    ['node', '<d>/bin/siso-kb.ts', 'ask', '--json', '--repo', '<d>', '--limit', '20', '--also', 'integer minor units', 'what type for prices'],
    ['python3', '<d>/lounge.py', 'search', 'Ostrom', '--kind', 'pantheon-seed', '--limit', '4', '--json'],
    ['python3', '<d>/lounge.py', 'digest', '--limit', '5', '--json'],
  ])
})

test('spell_query pantheon falls back to FTS5 search --kind pantheon when pantheon-lookup returns 0 hits or exits 1', () => {
  const dir = mkTmp('siso-pantheon-fb-')
  writeFileSync(join(dir, 'query_spellbook.py'), '')
  const seen: string[][] = []
  const runEmpty = (cmd: string, argv: string[]) => {
    seen.push([cmd, ...argv.map((a) => a.replace(dir, '<d>'))])
    if (argv[1] === 'pantheon-lookup') return '{"query":"streaming latency","count":0,"results":[]}'
    return '{"query":"streaming latency","kind":"pantheon","results":[{"key":"PGQ-065","name":"John Carmack"}]}'
  }
  const e = env({ SISO_WORLD_SPELLBOOK_DIR: dir })
  const out = call('spell_query', { domain: 'pantheon', query: 'streaming latency', limit: 3 }, { env: e, run: runEmpty }).json()
  assert.equal(out.results[0].key, 'PGQ-065')
  assert.deepEqual(seen, [
    ['python3', '<d>/query_spellbook.py', 'pantheon-lookup', 'streaming latency', '--json'],
    ['python3', '<d>/query_spellbook.py', 'search', 'streaming latency', '--kind', 'pantheon', '--limit', '3', '--json'],
  ])
  const runThrow = (_cmd: string, argv: string[]) => {
    if (argv[1] === 'pantheon-lookup') throw new ToolError('python3 failed: not found')
    return '{"query":"streaming latency","kind":"pantheon","results":[{"key":"PGQ-059","name":"Percy Liang"}]}'
  }
  const out2 = call('spell_query', { domain: 'pantheon', query: 'streaming latency', limit: 3 }, { env: e, run: runThrow }).json()
  assert.equal(out2.results[0].key, 'PGQ-059')
})

test('spell_exec cast returns the verified SPELL.md and manifest, scans text for the bullshit detector, refuses unknowns', () => {
  const c = call('spell_exec', { action: 'cast', id: 'superintelligence' }).json()
  assert.equal(c.manifest.version, '2.0.0')
  assert.equal(c.spell, readFileSync(join(ROOT, 'spells/superintelligence/SPELL.md'), 'utf8'))
  assert.equal(c.manifest.spellSha256.length, 64)
  const bad = call('spell_exec', { action: 'cast', id: 'bullshit-detector', args: { text: 'This gives a 100x gain.' } }).json()
  assert.equal(bad.ok, false)
  assert.equal(bad.findings[0].rule, 'unsourced-multiplier')
  assert.equal(call('spell_exec', { action: 'cast', id: 'bullshit-detector', args: { text: 'Plain sentence.' } }).json().ok, true)
  assert.equal(call('spell_exec', { action: 'cast', id: 'no-such-spell' }).isError, true)
  assert.equal(call('spell_exec', { action: 'cast', id: '../etc/passwd' }).isError, true)
  assert.equal(call('spell_exec', { action: 'shell', id: 'x' }).isError, true, 'strict allowlist')
})

test('spell_exec echo rejects prose and accepts scalar proof; steward_check wakes on 3 echoes', () => {
  const stateDir = mkTmp('siso-mcp-state-'), deps = { stateDir }
  const prose = call('spell_exec', { action: 'echo', id: 'correct', args: { evidence: 'it broke', note: 'long story' } }, deps)
  assert.equal(prose.isError, true)
  assert.match(prose.text, /echo rejected/)
  assert.equal(call('spell_exec', { action: 'echo', id: 'correct', args: { exitCode: 0 } }, deps).isError, true)
  assert.equal(existsSync(join(stateDir, 'spell-observations.jsonl')), false)
  assert.equal(call('spell_exec', { action: 'steward_check', id: 'correct' }, deps).json().wake, false)
  for (const args of [{ exitCode: 1 }, { traceSha: 'c'.repeat(64) }, { metricDelta: 2.5 }]) assert
    .equal(call('spell_exec', { action: 'echo', id: 'correct', args }, deps).isError, false)
  const rep = call('spell_exec', { action: 'steward_check', id: 'correct', args: { record: true } }, deps).json()
  assert.deepEqual([rep.wake, rep.reason, rep.count], [true, 'min-echoes', 3])
  assert.equal(call('spell_exec', { action: 'steward_check', id: 'correct' }, deps).json().wake, false)
  const scar = call('spell_exec', { action: 'echo', id: 'familiar', args: { exitCode: 3, severity: 'scar' } }, deps).json()
  assert.equal(scar.severity, 'scar')
  assert.equal(call('spell_exec', { action: 'steward_check', id: 'familiar' }, deps).json().reason, 'scar')
})

test('spell_exec gq_get validates the id and calls the atlas get subcommand', () => {
  const dir = mkTmp('siso-gq-'); writeFileSync(join(dir, 'siso_gq_atlas.py'), '')
  let argv: string[] = []
  const run = (_c: string, a: string[]) => { argv = a; return '{"id":"MGQ-B06-001"}' }
  const r = call('spell_exec', { action: 'gq_get', id: 'MGQ-B06-001' }, { env: env({ SISO_GQ_ATLAS_DIR: dir }), run })
  assert.deepEqual(r.json(), { id: 'MGQ-B06-001' })
  assert.deepEqual(argv.slice(1), ['get', 'MGQ-B06-001', '--json'])
  assert.equal(call('spell_exec', { action: 'gq_get', id: 'GQ-1; rm -rf /' }).isError, true)
  assert.equal(call('spell_exec', { action: 'gq_get', id: 'GQ-023' }, { env: env({ SISO_GQ_ATLAS_DIR: mkTmp('siso-none-') }) }).isError, true)
})

test('the stdio binary speaks newline-delimited JSON-RPC and survives a bad line', () => {
  const input = ['{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}', 'not json', '{"jsonrpc":"2.0","method":"notifications/initialized"}',
    '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'].join('\n')
  const res = spawnSync('node', [join(import.meta.dirname, '../bin/siso-spells-mcp.ts')], { input, encoding: 'utf8', env: { ...process.env, ...env() } })
  assert.equal(res.status, 0, res.stderr)
  const rows = res.stdout.trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(rows.length, 3)
  assert.equal(rows[1].error.code, -32700)
  assert.equal(rows[2].result.tools.length, 2)
})

test('backend failures preserve the command and stderr in a tool error', () => {
  assert.throws(() => defaultRun(process.execPath, ['-e', 'process.stderr.write("no catalog"); process.exit(1)']),
    (e: unknown) => e instanceof ToolError && e.message === `${process.execPath} failed: no catalog`)
})

test('auto composition filters missions by domain and ignores non-string domains', () => {
  const root = mkDir()
  put(join(root, 'prompts/bricks.json'), JSON.stringify({ schema: 'siso.prompt-bricks/1', bricks: catalog.bricks }))
  put(join(root, 'prompts/missions.json'), JSON.stringify({ schema: 'siso.prompt-missions/1', missions: catalog.missions }))
  const select = (domain: unknown) => {
    const r = call('spell_exec', { action: 'compose', id: 'auto', args: { goal: 'perf lean', domain } },
      { env: env({ SISO_PROMPTS_ROOT: root, SISO_PROMPTS_NO_LOG: '1' }) })
    assert.equal(r.isError, false, r.text)
    return r.json().sourceMissions
  }
  assert.deepEqual(select('alpha'), ['perf-run'])
  assert.deepEqual(select('delta'), ['lean-cut'])
  assert.deepEqual(select(42), select(undefined))
})
