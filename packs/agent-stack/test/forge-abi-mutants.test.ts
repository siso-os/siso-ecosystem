// forge-abi tokens, template parsing, emitted sources and bundle verification, pinned value by value.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { emitBundleTestTs, emitHandlerRunTs, emitTemplateRunTs, parseCmdTemplate, splitSafeCommand } from '../src/forge/emitters.ts'
import { buildSpellDocs, checkUnsafeToken, DEFAULT_SAFE_BINS, scrubbedEnv, verifyForgedBundle } from '../src/forge/forge-abi.ts'
import { sha256 } from '../src/forge/registry.ts'
import { emitCantripModule, emitNegControlTest } from '../src/cantrips/trace-emit.ts'
import { mkTmp } from './helpers.ts'

const GOLDEN_SOURCES = { template: '96818e20460121ad', templateNoInputs: '330321bcfe9786f3', handler: '4093fc214c23623f',
  handlerNoInputs: '9159f34533a30f14', bundlePath: 'fdaa4a8f558d942e', bundleString: '0b0e6135608efcd0', bundleInt: '33fe805880962506',
  bundleNone: '33fe805880962506', cantrip: '4ccb7f7865c8a242', negControl: '335a1765348e3bc0', negControlNone: 'f69a59c2eaec22e9' }
const INPUTS = { file: { type: 'path', required: true }, n: { type: 'integer', default: 2 } } as const

test('unsafe tokens are refused with the reason', () => {
  const rows: [string, Record<string, unknown>, string | null][] = [
    ['{{a}}', { allowSlot: true }, null], ['{{a}} x;', { allowSlot: true }, 'unsafe shell metacharacter in "{{a}} x;"'], ['x;{{a}}', { allowSlot: true },
      'unsafe shell metacharacter in "x;{{a}}"'],
    ['', {}, 'empty token'], ['a;b', {}, 'unsafe shell metacharacter in "a;b"'], ['a\nb', {}, 'unsafe shell metacharacter in "a\nb"'],
    ['$(x)', {}, 'unsafe shell metacharacter in "$(x)"'], ['${x}', {}, 'unsafe shell metacharacter in "${x}"'],
    [`;${'a'.repeat(60)}`, {}, `unsafe shell metacharacter in ";${'a'.repeat(47)}"`],
    ['../a', {}, 'path traversal or system path "../a"'], ['a/../../b', {}, 'path traversal or system path "a/../../b"'],
    ['..\\a', {}, 'path traversal or system path "..\\a"'], ['~/a', {}, 'path traversal or system path "~/a"'],
    ['/etc/x', { allowAbsolute: true }, 'path traversal or system path "/etc/x"'],
    ['/private/etc/x', { allowAbsolute: true }, 'path traversal or system path "/private/etc/x"'],
    ['/a', {}, 'absolute path forbidden without allowAbsolute: "/a"'], ['/a', { allowAbsolute: true }, null],
    ['.env', {}, 'secret/protected path ".env"'], ['./.env.local', {}, 'secret/protected path "./.env.local"'],
    ['.git/config', {}, 'secret/protected path ".git/config"'], ['x/.aws/credentials', {}, 'secret/protected path "x/.aws/credentials"'],
    ['k/id_rsa', {}, 'secret/protected path "k/id_rsa"'], ['a.pem', {}, 'secret/protected path "a.pem"'],
    ['payroll.csv', {}, 'secret/protected path "payroll.csv"'], ['src/env.ts', {}, null],
  ]
  for (const [token, opts, want] of rows) assert.equal(checkUnsafeToken(token, opts), want, JSON.stringify(token))
  assert.equal(checkUnsafeToken('{{a}}', {}), null)
  assert.deepEqual(scrubbedEnv({ NODE_TEST_CONTEXT: 'x', A: '1' }), { A: '1' })
  assert.equal(DEFAULT_SAFE_BINS.size, 22)
  assert.equal(sha256([...DEFAULT_SAFE_BINS].join()), '987b00f7589ec0556cbef462b5249a88c4131098bf4bb415f46636b5e51c6ec0')
})

test('command splitting and template parsing', () => {
  assert.deepEqual(splitSafeCommand(`a  "b c" 'd "e' f"g"`), { argv: ['a', 'b c', 'd "e', 'fg'] })
  assert.deepEqual(splitSafeCommand('a "b'), { reject: 'unterminated quote in command template' })
  assert.deepEqual(splitSafeCommand('   '), { reject: 'empty command template' })
  for (const c of ['a; b', 'a $(b)', 'a ${b}', `a | ${'b'.repeat(80)}`]) {
    assert.deepEqual(splitSafeCommand(c), { reject: `unsafe shell metacharacter in command: ${c.slice(0, 64)}` })
  }
  const inputs = { file: { type: 'path' } } as const
  assert.deepEqual(parseCmdTemplate('  node --check {{file}} {{file}} ', inputs), { binaries: ['node'],
    steps: [{ cmd: 'node', args: ['--check', '{{file}}', '{{file}}'], params: ['file'] }] })
  assert.deepEqual(parseCmdTemplate('["node -v", {"cmd":"git","args":["status"]}]', inputs), { binaries: ['node', 'git'],
    steps: [{ cmd: 'node', args: ['-v'], params: [] }, { cmd: 'git', args: ['status'], params: [] }] })
  const reject = (template: string, msg: string) => assert.deepEqual(parseCmdTemplate(template, inputs), { reject: msg }, template)
  assert.match((parseCmdTemplate('[x', inputs) as { reject: string }).reject, /^invalid JSON cmd-template array: ./)
  reject('[]', 'cmd-template array must be non-empty')
  reject('[1]', 'cmd-template array entries must be command strings or {cmd, args} objects')
  reject('[{"cmd":1,"args":[]}]', 'cmd-template array entries must be command strings or {cmd, args} objects')
  reject('[{"cmd":"node","args":"x"}]', 'cmd-template array entries must be command strings or {cmd, args} objects')
  reject('[{"cmd":"node","args":[1]}]', 'step args must be string[]')
  reject('["a \\"b"]', 'unterminated quote in command template')
  reject('a "b', 'unterminated quote in command template')
  reject('rm -rf x', 'disallowed executable "rm"')
  reject('node ../x', 'unsafe static argument "../x": path traversal or system path "../x"')
  reject('node /x', 'unsafe static argument "/x": absolute path forbidden without allowAbsolute: "/x"')
  assert.throws(() => parseCmdTemplate('node {{nope}}', inputs), { message: 'template references undeclared input "{{nope}}"' })
  assert.deepEqual(parseCmdTemplate('rm x', inputs, new Set(['rm'])), { binaries: ['rm'], steps: [{ cmd: 'rm', args: ['x'], params: [] }] })
})

test('the emitted sources are exactly these', () => {
  const template = { id: 'demo', title: 'Demo', description: 'D', inputs: INPUTS, sampleInputs: { file: 'a' }, savedTokensEst: 1, savedWallMsEst: 2,
    steps: [{ cmd: 'node', args: ['--check', '{{file}}'], params: ['file'] }] }
  const golden: Record<string, string> = {
    template: emitTemplateRunTs({ ...template, traceSha256: 'abc' }),
    templateNoInputs: emitTemplateRunTs({ ...template, inputs: {} }),
    handler: emitHandlerRunTs({ id: 'demo', title: 'Demo', description: 'D', inputs: INPUTS, savedTokensEst: 1, savedWallMsEst: 2, extraMeta: { z: 1 },
      handlerSource: "import { a } from 'b';\r\n  import c from 'd';\r\nconst x = 'import';\r\n" }),
    handlerNoInputs: emitHandlerRunTs({ id: 'demo', title: 'Demo', description: 'D', inputs: {}, savedTokensEst: 1, savedWallMsEst: 2, handlerSource: '' }),
    bundlePath: emitBundleTestTs('demo', INPUTS),
    bundleString: emitBundleTestTs('demo', { s: { type: 'string' } }),
    bundleInt: emitBundleTestTs('demo', { n: { type: 'integer' } }),
    bundleNone: emitBundleTestTs('demo', {}),
    cantrip: emitCantripModule('demo', [{ cmd: 'node', args: ['{{p}}'] }] as never, ['p'], 'f'.repeat(64)),
    negControl: emitNegControlTest('demo', './x.ts', ['p', 'q'], { p: 'a' }),
    negControlNone: emitNegControlTest('demo', './x.ts', [], {}),
  }
  const got = Object.fromEntries(Object.entries(golden).map(([k, v]) => [k, sha256(v).slice(0, 16)]))
  assert.deepEqual(got, GOLDEN_SOURCES)
  assert.equal(golden['bundleInt']?.includes('membrane rejects'), false)
  assert.equal(golden['bundleString']?.includes('membrane rejects'), true)
})

test('spell docs for a forged bundle are exactly these', () => {
  const meta = { id: 'demo-x', title: 'Amazing! seamless   tool', description: 'A revolutionary, game-changing and world-class thing!',
    triggers: [], binaries: ['node', 'git', 'node'], targetCastMs: 0.2, savedTokensEst: 1, savedWallMsEst: 2,
    inputs: { file: { type: 'path', required: true }, n: { type: 'integer', default: 5 }, s: { type: 'string' } }, exampleCmd: 'node run.ts x',
    falsifierSummary: 'Blazingly delves!' } as const
  const { spellMd, spellJson } = buildSpellDocs(meta, '2026-01-01')
  assert.equal(spellMd, ['---', 'name: demo-x', 'school: cantrip', 'tier: T0-cantrip',
    'description: A deterministic, deterministic and deterministic thing.', 'reviewBy: "2026-03-02"', 'disable-model-invocation: false', '---', '',
    '# demo-x', '', 'A deterministic, deterministic and deterministic thing. Deterministic T0-cantrip forged by siso-forge with 0 model tokens and '
    + '0 USD runtime cost.', '', '## Inputs', '', '- `--file` (path, required)', '- `--n` (integer, optional, default=5)',
    '- `--s` (string, optional, default=null)', '', '## Cast', '', '```sh', 'node run.ts x', 'node run.ts --dry-run --json', 'node run.ts --self-test',
    'node --test run.test.ts', '```', '', 'Exit 0 pass, 1 check failed, 2 usage error, 75 structured OOD de-optimization bailout.', '', '## Counterspell',
    '', 'Falsifier: deterministic deterministic.', ''].join('\n'))
  assert.deepEqual(spellJson, {
    schema: 'siso.spell/1', id: 'demo-x', title: 'Amazing. deterministic tool', school: 'cantrip', tier: 'T0-cantrip', version: '1.0.0',
    reviewBy: '2026-03-02', invocation: { auto: false, disableModelInvocation: false, triggers: ['demo x', 'cast demo-x'], maxActivePeers: 7 },
    mana: { maxTokens: 0, targetCastMs: 1, preferredModelClass: 'none' }, reagents: { binaries: ['node', 'git'], paths: [], schemas: [], forbids: [] },
    counterspell: { machineGate: 'node run.ts --self-test', falsifierCmd: 'node --test run.test.ts',
      exitContract: '0=pass,1=falsified,2=unmeasurable', realArtifactTier: 'cli' },
    ablation: { status: 'untested', receiptPath: null, deltaPassRatePp: null, deltaCostPct: null },
    lineage: { peopleGraphIds: [], upstreamRepo: 'siso-agent-stack', upstreamCommit: null, license: 'MIT' },
    evolution: { aftercastSubSpell: 'spell-evolve', autoEvolve: false, maxLinesHardCap: 65, promotionPolicy: 'ablation-gated', recursionDepthLimit: 0 },
    entrypoint: { bin: 'spells/demo-x/run.ts', kind: 't0-cantrip', timeoutMs: 15000 }, compilesToCantrip: true, spellSha256: sha256(spellMd),
  })
  const other = buildSpellDocs({ ...meta, title: '!', binaries: [], inputs: {}, targetCastMs: 7.6,
    triggers: ['x', ' ab ', ...Array.from({ length: 14 }, (_, i) => `t${i}`)] }, '2026-01-01')
  assert.equal(other.spellJson['title'], 'demo-x cantrip')
  assert.deepEqual((other.spellJson['reagents'] as { binaries: string[] }).binaries, ['node'])
  assert.equal((other.spellJson['mana'] as { targetCastMs: number }).targetCastMs, 8)
  assert.deepEqual((other.spellJson['invocation'] as { triggers: string[] }).triggers, ['ab', 't0', 't1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9',
    't10'])
  assert.ok(other.spellMd.includes('- No required inputs.'))
  assert.equal((buildSpellDocs({ ...meta, title: 'x'.repeat(120) }, '2026-01-01').spellJson['title'] as string).length, 96)
  const hype = 'revolutionary gamechanger groundbreaking cutting-edge supercharge turbocharge unleash magically seamlessly best-in-class next-level '
    + 'blazing effortlessly 10x engineer state-of-the-art mindblowing paradigm-shift delve tapestry'
  assert.ok(buildSpellDocs({ ...meta, description: hype }, '2026-01-01').spellMd.includes(`description: ${Array(19).fill('deterministic').join(' ')}\n`))
})

test('a bundle is refused with the first check it fails', () => {
  const bundle = (run: string, testBody = "import test from 'node:test'\ntest('a', () => {})\n") => {
    const dir = mkTmp('siso-bundle-')
    writeFileSync(join(dir, 'run.ts'), run)
    writeFileSync(join(dir, 'run.test.ts'), testBody)
    return verifyForgedBundle(dir)
  }
  const script = (schema: string, self: string, selfExit = 0, schemaExit = 0) => `if (process.argv.includes('--schema')) {
  console.error(' boom '); process.stdout.write(${JSON.stringify(schema)}); process.exit(${schemaExit}) }
process.stdout.write(${JSON.stringify(self)}); console.error('serr'); process.exit(${selfExit})`
  const meta = { abi: 'siso.cast-abi/1', tier: 'T0-cantrip', tokens: 0, costUsd: 0 }
  const S = JSON.stringify(meta)
  const good = { ok: true, plantedDefectCaught: true, oodDeoptExit75: true }
  const no = (r: ReturnType<typeof verifyForgedBundle>, reason: string | RegExp, flags: boolean[], report?: unknown) => {
    const rec: Record<string, unknown> = { ...r }
    if (typeof reason === 'string') assert.equal(rec['reason'], reason)
    else assert.match(String(rec['reason']), reason)
    assert.equal(rec['ok'], false)
    assert.deepEqual(['schemaOk', 'selfTestOk', 'dryRunOk', 'plantedDefectCaught', 'oodDeoptExit75', 'unitTestsOk'].map((k) => rec[k]), flags, String(reason))
    assert.deepEqual(rec['selfTestReport'], report)
  }
  const F = [false, false, false, false, false, false]
  const empty = mkTmp('siso-bundle-')
  no(verifyForgedBundle(empty), 'missing run.ts or run.test.ts in bundle', F)
  writeFileSync(join(empty, 'run.ts'), '')
  no(verifyForgedBundle(empty), 'missing run.ts or run.test.ts in bundle', F)
  no(bundle(script(S, '', 0, 4)), '--schema exited 4: boom', F)
  no(bundle(script('nope', '')), '--schema stdout is not valid JSON', F)
  const declare = '--schema must declare abi="siso.cast-abi/1", tier="T0-cantrip", tokens=0, costUsd=0'
  for (const over of [{ abi: 'x' }, { tier: 'x' }, { tokens: 1 }, { costUsd: 1 }]) no(bundle(script(JSON.stringify({ ...meta, ...over }), '')), declare, F)
  const s1 = [true, false, false, false, false, false]
  no(bundle(script(S, 'junk', 3)), '--self-test exited 3 with non-JSON stdout: serr\n', s1)
  no(bundle(script(S, JSON.stringify(good), 1)), '--self-test failed (exit 1): serr\n', s1, good)
  no(bundle(script(S, '{"ok":false,"reason":"why"}')), '--self-test failed (exit 0): why', s1, { ok: false, reason: 'why' })
  const nd = { ...good, plantedDefectCaught: false }
  no(bundle(script(S, JSON.stringify(nd))), '--self-test did not prove plantedDefectCaught=true', [true, true, false, false, false, false], nd)
  const no75 = { ...good, oodDeoptExit75: false }
  no(bundle(script(S, JSON.stringify(no75))), '--self-test did not prove oodDeoptExit75=true', [true, true, false, true, false, false], no75)
  no(bundle(script(S, JSON.stringify(good)), "process.stderr.write('E'.repeat(400)); process.exit(1)\n"), /^run\.test\.ts failed \(exit 1\): /,
    [true, true, true, true, true, false], good)
  const ok = bundle(script(S, JSON.stringify(good)))
  const { wallMs: _w, ...rest } = ok
  assert.deepEqual(rest, { ok: true, schemaOk: true, selfTestOk: true, dryRunOk: true, plantedDefectCaught: true, oodDeoptExit75: true,
    unitTestsOk: true, selfTestReport: good })
})
