// The from-mcp generator: spec refusals, the baked CLI and OpenAPI reading.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { castScript } from '../src/forge/cast-dispatch.ts'
import { forgeFromMcp } from '../src/forge/from-mcp.ts'
import { sha256 } from '../src/forge/registry.ts'
import { mkTmp } from './helpers.ts'

const json = (p: string) => JSON.parse(readFileSync(p, 'utf8'))
const TOOLS = [
  { name: ' lease ', description: 'Claim', inputSchema: { type: 'object', required: ['p', 7, 'i', 'b', 'a', 'e', 'n'], properties: {
    p: { type: 'string' }, i: { type: 'integer' }, b: { type: 'boolean' }, a: { type: 'array' }, e: { enum: ['x', 'y'] }, n: { type: 'number' } } } },
  { name: 'bare' }, { name: '  ' }, { description: 'nameless' }, 'junk', null,
]
function bake(spec: unknown, id = 'baked') {
  const out = mkTmp('siso-mcp-'), specPath = join(out, 'spec.json')
  writeFileSync(specPath, typeof spec === 'string' ? spec : JSON.stringify(spec))
  return { out, specPath, receipt: forgeFromMcp({ specPath, id, outDir: out }) }
}

test('from-mcp refuses a spec it cannot read', () => {
  const fail = (receipt: ReturnType<typeof forgeFromMcp>, exitCode: number, reason: string | RegExp) => {
    const { wallMs: _w, reason: got, ...rest } = receipt
    if (typeof reason === 'string') assert.equal(got, reason)
    else assert.match(got ?? '', reason)
    assert.deepEqual(rest, { schema: 'siso.forge/1', ok: false, exitCode, mode: 'from-mcp', id: 'baked', registered: false, tokens: 0, costUsd: 0 })
  }
  const out = mkTmp('siso-mcp-')
  fail(forgeFromMcp({ specPath: join(out, 'no.json'), id: 'baked', outDir: out }), 2, `spec file missing: ${join(out, 'no.json')}`)
  fail(bake('{x').receipt, 2, /^invalid spec JSON: ./)
  for (const spec of [[], {}, 'null', '3', { tools: 'x' }, { paths: 'x' }, { paths: { '/a': null, '/b': { trace: {}, get: 'x' } } }]) {
    fail(bake(spec).receipt, 1, 'no MCP or OpenAPI tools found in spec JSON')
  }
})

test('from-mcp bakes MCP tools into a CLI that validates arguments', () => {
  const { out, receipt } = bake({ tools: TOOLS })
  assert.equal(receipt.ok, true, receipt.reason)
  assert.deepEqual(receipt.details, { bakedToolCount: 2, bakedTools: ['lease', 'bare'] })
  assert.equal(receipt.mode, 'from-mcp')
  const dir = join(out, 'spells', 'baked')
  const spell = json(join(dir, 'spell.json'))
  assert.equal(spell.title, 'Baked MCP CLI (baked)')
  assert.deepEqual(spell.invocation.triggers, ['baked', 'lease', 'bare'])
  const meta = json(join(dir, 'forge.json'))
  assert.equal(meta.description, 'Zero-schema typed CLI baked from 2 tool descriptor(s) via siso-forge from-mcp.')
  assert.deepEqual([meta.savedTokensEst, meta.savedWallMsEst, meta.sourceMode], [1600, 4000, 'from-mcp'])
  assert.equal(sha256(readFileSync(join(dir, 'run.ts'))).slice(0, 16), '4f000cfafa197175')
  const call = (tool: string | null, args?: unknown, extra: string[] = []) => {
    const argv = [...(tool === null ? [] : ['--tool', tool]), ...(args === undefined ? [] : ['--args', typeof args === 'string' ? args : JSON.stringify(args)])]
    const r = castScript({ id: 'baked', registryDir: out, args: [...argv, ...extra] })
    return { code: r.exitCode, body: JSON.parse(r.stdout) }
  }
  const good = { p: 'a', i: 1, b: true, a: [], e: 'x', n: 1.5 }
  const ok = call('lease', good)
  assert.equal(ok.code, 0)
  assert.deepEqual([ok.body.valid, ok.body.mode, ok.body.validatedArgs], [true, 'baked-validated', good])
  assert.deepEqual(ok.body.jsonRpcRequest, { jsonrpc: '2.0', method: 'tools/call', params: { name: 'lease', arguments: good } })
  assert.equal(call('lease', good, ['--dry-run']).body.mode, 'dry-run')
  const errors = call('lease', { p: 1, i: 1.5, b: 'x', a: 'x', e: 'z', n: '1', q: 1 })
  assert.equal(errors.code, 1)
  assert.deepEqual(errors.body.validationErrors, ['arg "p" must be string', 'arg "i" must be integer', 'arg "b" must be boolean', 'arg "a" must be array',
    'arg "e" not in enum', 'arg "n" must be number', 'unknown arg "q"'])
  assert.deepEqual(call('lease', { i: '1' }).body.validationErrors.filter((e: string) => e.startsWith('arg')), ['arg "i" must be integer'])
  assert.deepEqual(call('lease').body.validationErrors, ['p', 'i', 'b', 'a', 'e', 'n'].map((k) => `missing required arg "${k}"`))
  assert.equal(call('bare').code, 0)
  assert.equal(call('ghost').body.deoptReason, 'unknown baked tool "ghost" (available: lease, bare)')
  assert.equal(call(null).code, 75)
  assert.equal(call('bare', '{x').body.deoptReason, 'args must be a valid JSON object')
  assert.equal(call('bare', '[1]').body.deoptReason, 'args must be a JSON object')
  assert.equal(call('bare', '3').body.deoptReason, 'args must be a JSON object')
  const list = call(null, undefined, ['--list-tools'])
  assert.equal(list.body.toolCount, 2)
  assert.deepEqual(list.body.tools[1], { name: 'bare', description: 'bare', inputSchema: { type: 'object', required: [], properties: {} } })
})

test('from-mcp reads bare arrays and OpenAPI paths', () => {
  const listed = (spec: unknown) => {
    const { out, receipt } = bake(spec, 'api')
    assert.equal(receipt.ok, true, receipt.reason)
    return JSON.parse(castScript({ id: 'api', registryDir: out, args: ['--list-tools'] }).stdout).tools
  }
  assert.deepEqual(listed([{ name: 'one', description: 5, inputSchema: 'x' }, null, 'x', { nope: 1 }]),
    [{ name: 'one', description: 'one', inputSchema: { type: 'object', required: [], properties: {} } }])
  const tools = listed({ paths: {
    '/a/{id}/': { get: { operationId: 'getA', summary: 'Get A', parameters: [
      { name: 'id', required: true, schema: { type: 'integer' }, description: 'the id' }, { name: 'q' }, { schema: {} }, { name: 'r', required: 'yes',
        schema: { type: 3 } }] },
      PUT: {}, patch: { parameters: 'x' }, delete: null, head: {} },
    '/b b': { post: { summary: 3 } }, '/c': null,
  } })
  const none = { type: 'object', required: [], properties: {} }
  assert.deepEqual(tools, [
    { name: 'getA', description: 'Get A', inputSchema: { type: 'object', required: ['id'], properties: {
      id: { type: 'integer', description: 'the id' }, q: { type: 'string' }, r: { type: 'string' } } } },
    { name: 'put_a_id', description: 'PUT /a/{id}/', inputSchema: none },
    { name: 'patch_a_id', description: 'PATCH /a/{id}/', inputSchema: none },
    { name: 'post_b_b', description: 'POST /b b', inputSchema: none },
  ])
  const many = bake(['aa', 'bb', 'cc', 'dd', 'ee'].map((name) => ({ name })), 'many-t')
  assert.deepEqual(json(join(many.out, 'spells', 'many-t', 'spell.json')).invocation.triggers, ['many t', 'aa', 'bb', 'cc', 'dd'])
  const titled = forgeFromMcp({ specPath: many.specPath, id: 'many-t', title: 'My title', outDir: many.out, force: true })
  assert.equal(titled.ok, true, titled.reason)
  assert.equal(json(join(many.out, 'spells', 'many-t', 'spell.json')).title, 'My title')
})
