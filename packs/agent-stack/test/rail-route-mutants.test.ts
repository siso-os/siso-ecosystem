// Exact behaviour of the rail router, its policy loader, and the siso-rail-route / siso-trace-to-cantrip CLIs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, { mkdirSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { main as railMain } from '../bin/siso-rail-route.ts'
import {
  checkSpellRailCompatibility, classifyModelRail, DEFAULT_POLICY_PATH, filterSpellsForModel, isSpellRoutingManifest, loadModelRailPolicy,
} from '../src/cantrips/model-rail-routing.ts'
import { capture, captureAsync, untimed } from './forge-capture.ts'
import { mkTmp } from './helpers.ts'

const rule = (over: Record<string, unknown> = {}) => ({ allowedTiers: ['T0', 'T1'], allowedPreferredModelClasses: ['none', 'cheap-rail'],
  forbiddenPreferredModelClasses: ['frontier'], allowProseSpells: false, maxPromptTokens: 10, ...over })
const policyJson = (over: Record<string, unknown> = {}) => ({ schema: 'siso.model-rail-routing/1', forbiddenUpstreamRepos: ['x/y'],
  rails: { 'cheap-rail': rule({ models: ['Tiny-One', 'shared'] }), frontier: rule({ models: ['Big-One', 'shared'] }), 'cross-family': rule() }, ...over })
function write(body: unknown): string {
  const p = join(mkTmp('siso-rail-'), 'policy.json')
  writeFileSync(p, JSON.stringify(body))
  return p
}
const policy = loadModelRailPolicy(write(policyJson()))
const manifest = (tier: string, pref: string, id = 'demo') => ({ id, tier, mana: { preferredModelClass: pref } })

test('the policy loader names exactly what is wrong', () => {
  assert.throws(() => loadModelRailPolicy(write({ schema: 'nope/9' })), { message: 'unexpected routing schema: nope/9' })
  const missing = { message: 'routing policy missing cheap-rail or frontier rules' }
  assert.throws(() => loadModelRailPolicy(write(policyJson({ rails: { frontier: rule() } }))), missing)
  assert.throws(() => loadModelRailPolicy(write(policyJson({ rails: { 'cheap-rail': rule() } }))), missing)
  const malformed = { message: 'routing policy rules are malformed' }
  for (const bad of [{ allowedTiers: 'T0' }, { allowedPreferredModelClasses: [1] }, { forbiddenPreferredModelClasses: null }, { allowProseSpells: 'no' },
    { maxPromptTokens: '10' }]) {
    for (const rail of ['cheap-rail', 'frontier']) {
      const rails = { 'cheap-rail': rule(), frontier: rule(), [rail]: rule(bad) }
      assert.throws(() => loadModelRailPolicy(write(policyJson({ rails }))), malformed, `${rail} ${JSON.stringify(bad)}`)
    }
  }
  assert.throws(() => loadModelRailPolicy(write(policyJson({ forbiddenUpstreamRepos: 'x' }))), malformed)
  assert.equal(loadModelRailPolicy().schema, 'siso.model-rail-routing/1')
})

test('a routing manifest needs id, tier and a preferred model class', () => {
  assert.equal(isSpellRoutingManifest(manifest('T0', 'none')), true)
  for (const bad of [null, { tier: 'T0', mana: { preferredModelClass: 'none' } }, { id: 'a', mana: { preferredModelClass: 'none' } },
    { id: 'a', tier: 'T0' }, { id: 'a', tier: 'T0', mana: {} }]) assert.equal(isSpellRoutingManifest(bad), false, JSON.stringify(bad))
})

test('model names classify to their rail, unknown ones fail closed', () => {
  const want: [string, string][] = [
    [' Cross-Family ', 'cross-family'], ['FRONTIER', 'frontier'], ['cheap-rail', 'cheap-rail'], ['tiny-one', 'cheap-rail'], ['big-one', 'frontier'],
    ['shared', 'cheap-rail'], ['claude-haiku', 'cheap-rail'], ['x-mini', 'cheap-rail'], ['flash-lite', 'cheap-rail'], ['nano', 'cheap-rail'],
    ['flash lite opus', 'cheap-rail'], ['flash_lite opus', 'cheap-rail'], ['flashlite opus', 'cheap-rail'], ['cheap opus', 'cheap-rail'],
    ['claude-opus', 'frontier'], ['neon', 'frontier'], ['astra', 'frontier'], ['sonnet', 'frontier'], ['my-frontier-x', 'frontier'],
    ['mystery', 'cheap-rail'],
  ]
  for (const [name, rail] of want) assert.equal(classifyModelRail(name, policy), rail, name)
  assert.equal(classifyModelRail('gemini-4-neon'), 'frontier')
  const bare = { ...policy, rails: { ...policy.rails, 'cheap-rail': { ...policy.rails['cheap-rail'], models: undefined },
    frontier: { ...policy.rails.frontier, models: undefined } } }
  assert.equal(Reflect.apply(classifyModelRail, null, ['tiny-one', bare]), 'cheap-rail')
})

test('each refusal carries its own reason and the full result', () => {
  const base = { rail: 'cheap-rail', model: 'haiku', spellId: 'demo', tier: 'T0' }
  assert.deepEqual(checkSpellRailCompatibility(manifest('T0', 'frontier'), 'haiku', policy), { ...base, preferredModelClass: 'frontier', allowed: false,
    reason: 'forbidden on cheap-rail: spell "demo" requires preferredModelClass="frontier" (route cheap-rail strictly to $0 T0-cantrip spells)' })
  assert.deepEqual(checkSpellRailCompatibility(manifest('T9', 'none'), 'haiku', policy), { ...base, tier: 'T9', preferredModelClass: 'none',
    allowed: false, reason: 'forbidden on cheap-rail: spell "demo" has tier="T9" (allowed: T0, T1)' })
  assert.deepEqual(checkSpellRailCompatibility(manifest('T0', 'cross-family'), 'haiku', policy), { ...base, preferredModelClass: 'cross-family',
    allowed: false, reason: 'forbidden on cheap-rail: preferredModelClass="cross-family" not in allowlist (none, cheap-rail)' })
  assert.deepEqual(checkSpellRailCompatibility(manifest('T0', 'none'), 'haiku', policy), { ...base, preferredModelClass: 'none', allowed: true,
    reason: 'allowed on cheap-rail' })
  assert.equal(checkSpellRailCompatibility(manifest('T0-cantrip', 'none'), 'haiku').allowed, true)
  const split = filterSpellsForModel([manifest('T0', 'none', 'ok'), manifest('T0', 'frontier', 'no')], 'haiku', policy)
  assert.equal(split.rail, 'cheap-rail')
  assert.deepEqual(split.allowed.map((r) => r.spellId), ['ok'])
  assert.deepEqual(split.blocked.map((r) => r.spellId), ['no'])
  assert.equal(filterSpellsForModel([], 'opus').rail, 'frontier')
})

function source(): string {
  const root = mkTmp('siso-rail-src-')
  for (const [id, body] of Object.entries({ ok: manifest('T0', 'none', 'ok'), no: manifest('T0', 'frontier', 'no'), broken: { id: 'broken' } })) {
    if (id === 'broken') continue
    mkdirSync(join(root, 'spells', id), { recursive: true })
    writeFileSync(join(root, 'spells', id, 'spell.json'), JSON.stringify(body))
  }
  mkdirSync(join(root, 'spells', 'empty'))
  return root
}

test('siso-rail-route answers usage, errors, one spell and all spells exactly', () => {
  const usage = { schema: 'siso.cast-abi/1', ok: true, id: 'siso-rail-route', tier: 'T0-cantrip', tokens: 0, costUsd: 0, usage: [
    'siso-rail-route --model <name> --spell <id> [--source <root>] [--policy <path>] [--json]',
    'siso-rail-route --model <name> --all [--source <root>] [--policy <path>] [--json]',
    'siso-rail-route --self-test [--json]'] }
  for (const argv of [[], ['--help'], ['x', '-h']]) {
    const r = capture(() => railMain(argv))
    assert.equal(r.code, 0)
    assert.deepEqual(JSON.parse(r.out), usage)
  }
  assert.deepEqual(capture(() => railMain(['--wat'])), { code: 2, out: '', err: 'siso-rail-route: unknown arg --wat\n' })
  const required = { ok: false, exitCode: 2, reason: 'required: --model <name> and (--spell <id> | --all)', tokens: 0, costUsd: 0 }
  for (const argv of [['--spell', 'ok'], ['--model', 'haiku'], ['--all'], ['--model'], ['--model', 'haiku', '--spell']]) {
    const r = capture(() => railMain(argv))
    assert.equal(r.code, 2, argv.join(' '))
    assert.deepEqual(JSON.parse(r.out), required)
  }
  const root = source(), file = write(policyJson())
  const run = (...argv: string[]) => capture(() => railMain([...argv, '--source', root, '--policy', file, '--json']))
  const gone = run('--model', 'haiku', '--spell', 'ghost')
  assert.equal(gone.code, 2)
  assert.deepEqual(JSON.parse(gone.out), { ok: false, exitCode: 2, reason: `spell "ghost" not found under ${root}`, tokens: 0, costUsd: 0 })
  const good = run('--model', 'haiku', '--spell', 'ok')
  assert.equal(good.code, 0)
  assert.deepEqual(JSON.parse(good.out), { schema: 'siso.cast-abi/1', ok: true, exitCode: 0, rail: 'cheap-rail', model: 'haiku', spellId: 'ok',
    tier: 'T0', preferredModelClass: 'none', allowed: true, reason: 'allowed on cheap-rail', tokens: 0, costUsd: 0 })
  const bad = run('--model', 'haiku', '--spell', 'no')
  assert.equal(bad.code, 1)
  assert.equal(JSON.parse(bad.out).ok, false)
  assert.equal(JSON.parse(bad.out).exitCode, 1)
  const all = run('--model', 'haiku', '--all')
  assert.equal(all.code, 0)
  assert.deepEqual(JSON.parse(all.out), { schema: 'siso.cast-abi/1', ok: true, model: 'haiku', rail: 'cheap-rail', allowedCount: 1, blockedCount: 1,
    allowed: ['ok'], blocked: [{ id: 'no', reason: 'forbidden on cheap-rail: spell "no" requires preferredModelClass="frontier" '
      + '(route cheap-rail strictly to $0 T0-cantrip spells)' }], tokens: 0, costUsd: 0 })
  writeFileSync(join(root, 'spells', 'ok', 'spell.json'), '{"id":"ok"}')
  assert.throws(() => run('--model', 'haiku', '--spell', 'ok'),
    { message: `${join(root, 'spells', 'ok', 'spell.json')}: not a spell routing manifest (id, tier, mana.preferredModelClass)` })
  assert.equal(capture(() => railMain(['--model', 'haiku', '--spell', 'superintelligence'])).code, 1)
  assert.equal(DEFAULT_POLICY_PATH.endsWith(join('profiles', 'model-rail-routing.json')), true)
})

test('siso-rail-route --self-test proves the three routes', () => {
  const r = capture(() => railMain(['--self-test']))
  assert.equal(r.code, 0)
  assert.deepEqual(untimed(r.out), { schema: 'siso.cast-abi/1', ok: true, exitCode: 0, blockedOnCheap: true, allowedCantripOnCheap: true,
    allowedOnFrontier: true, tokens: 0, costUsd: 0 })
})

test('siso-trace-to-cantrip imports silently and answers usage, errors, a promotion and its self-test', async () => {
  // Probe in a child first. An unconditional exit(0) during a static import would silently end this test file.
  const script = 'await import(process.argv[1]); process.stdout.write("loaded")'
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, join(import.meta.dirname, '../bin/siso-trace-to-cantrip.ts')], {
    encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'loaded')
  const { main: traceMain } = await import('../bin/siso-trace-to-cantrip.ts')
  const usage = { schema: 'siso.cast-abi/1', ok: true, id: 'siso-trace-to-cantrip', tier: 'T0-cantrip', tokens: 0, costUsd: 0, usage: [
    'siso-trace-to-cantrip --traces <traces.jsonl> --out <dir> [--spell <id>] [--min-runs 3] [--json]',
    'siso-trace-to-cantrip --self-test [--json]'] }
  for (const argv of [[], ['--help'], ['x', '-h']]) {
    const r = await captureAsync(() => traceMain(argv))
    assert.equal(r.code, 0)
    assert.deepEqual(JSON.parse(r.out), usage)
  }
  assert.deepEqual(await captureAsync(() => traceMain(['--wat'])), { code: 2, out: '', err: 'siso-trace-to-cantrip: unknown arg --wat\n' })
  const dir = mkTmp('siso-t2c-'), traces = join(dir, 't.jsonl'), out = join(dir, 'out')
  writeFileSync(traces, [1, 2].map((r) => JSON.stringify({ runId: `r${r}`, spell: 'gate', seq: 0, kind: 'check', command: `node --check f${r}.mjs`,
    exitCode: 0, passed: true })).join('\n'))
  const required = { ok: false, exitCode: 2, reason: 'required: existing --traces <jsonl> and --out <dir>', tokens: 0, costUsd: 0 }
  for (const argv of [['--out', out], ['--traces', traces], ['--traces', join(dir, 'no.jsonl'), '--out', out], ['--traces'], ['--traces', traces, '--out']]) {
    const r = await captureAsync(() => traceMain(argv))
    assert.equal(r.code, 2, argv.join(' '))
    assert.deepEqual(JSON.parse(r.out), required)
  }
  const short = await captureAsync(() => traceMain(['--traces', traces, '--out', out]))
  assert.equal(short.code, 1)
  const refused = JSON.parse(short.out)
  assert.deepEqual({ ok: refused.ok, exitCode: refused.exitCode, tokens: refused.tokens, costUsd: refused.costUsd },
    { ok: false, exitCode: 1, tokens: 0, costUsd: 0 })
  assert.match(refused.reason, /2/)
  const done = await captureAsync(() => traceMain(['--traces', traces, '--out', out, '--spell', 'gate', '--min-runs', '2', '--json']))
  assert.equal(done.code, 0, done.out)
  assert.equal(JSON.parse(done.out).ok, true)
  assert.equal((await captureAsync(() => traceMain(['--traces', traces, '--out', out, '--spell', 'other', '--min-runs', '2']))).code, 1)
  const self = await captureAsync(() => traceMain(['--self-test']))
  assert.equal(self.code, 0, self.out)
  assert.deepEqual(untimed(self.out), { schema: 'siso.cast-abi/1', ok: true, exitCode: 0, negControlPassed: true, shortTraceRejected: true, tokens: 0,
    costUsd: 0 })
  assert.equal(typeof JSON.parse(self.out).compileMs, 'number')
})

test('rail self-test fails if just one flagship manifest is missing', (t) => {
  const exists = fs.existsSync
  const check = t.mock.method(fs, 'existsSync', (path: fs.PathLike) =>
    !String(path).endsWith('/superintelligence/spell.json') && exists(path))
  syncBuiltinESMExports()
  try {
    const result = capture(() => railMain(['--self-test']))
    assert.equal(result.code, 1)
    assert.deepEqual(JSON.parse(result.out), { ok: false, exitCode: 1, reason: 'missing flagship spells', tokens: 0, costUsd: 0 })
  } finally { check.mock.restore(); syncBuiltinESMExports() }
})
