// forgeNew and forgeEvolve: every receipt, refusal and file.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { forgeEvolve, forgeNew } from '../src/forge/meta-generators.ts'
import { appendCastTelemetry } from '../src/forge/registry.ts'
import { mkTmp } from './helpers.ts'

const PATH_INPUT = { file: { type: 'path', required: true, allowAbsolute: false } } as const
const json = (p: string) => JSON.parse(readFileSync(p, 'utf8'))

test('forgeNew refuses bad input with the exact reason', () => {
  const out = mkTmp('siso-forge-')
  const base = { id: 'ok-id', title: 'A title', inputs: PATH_INPUT, outDir: out, cmdTemplate: 'node --check {{file}}' }
  const no = (over: Record<string, unknown>, reason: string, mode = 'new') => {
    const { wallMs: _w, ...r } = forgeNew({ ...base, ...over })
    assert.deepEqual(r, { schema: 'siso.forge/1', ok: false, exitCode: 2, mode, id: (over as { id?: string }).id ?? 'ok-id', registered: false, reason,
      tokens: 0, costUsd: 0 })
  }
  no({ id: 'Bad' }, 'invalid id "Bad": must be kebab-case <= 64 chars')
  no({ id: 'a'.repeat(65) }, `invalid id "${'a'.repeat(65)}": must be kebab-case <= 64 chars`)
  for (const title of ['', 'ab', 'x'.repeat(97)]) no({ title }, 'title must be 3-96 chars')
  for (const sourceMode of ['from-traces', 'from-ci', 'from-mcp'] as const) no({ title: 'ab', sourceMode }, 'title must be 3-96 chars', sourceMode)
  no({ title: 'ab', sourceMode: 'new-handler' }, 'title must be 3-96 chars')
  no({ cmdTemplate: undefined }, 'must provide either --cmd-template or --handler-file')
  no({ cmdTemplate: undefined, steps: [] }, 'must provide either --cmd-template or --handler-file')
  no({ cmdTemplate: 'rm x' }, 'disallowed executable "rm"')
  no({ cmdTemplate: 'node {{nope}}' }, 'template references undeclared input "{{nope}}"')
  no({ handlerFile: join(out, 'none.ts') }, `handler file missing: ${join(out, 'none.ts')}`)
  mkdirSync(join(out, 'spells', 'ok-id'), { recursive: true })
  no({}, `spell "ok-id" already exists at ${join(out, 'spells', 'ok-id')} (pass --force to overwrite)`)
})

test('forgeNew registers a verified bundle with its metadata', () => {
  const out = mkTmp('siso-forge-'), dir = join(out, 'spells', 'js-check')
  const opts = { id: 'js-check', title: 'JS Syntax Check', inputs: PATH_INPUT, cmdTemplate: 'node --check {{file}}', outDir: out }
  const r = forgeNew(opts)
  assert.equal(r.ok, true, r.reason)
  const { wallMs: _w, verification, ...rest } = r
  assert.equal(verification?.ok, true)
  assert.deepEqual(rest, { schema: 'siso.forge/1', ok: true, exitCode: 0, mode: 'new', id: 'js-check', registered: true, bundleDir: dir,
    files: ['run.ts', 'run.test.ts', 'spell.json', 'SPELL.md', 'forge.json'].map((f) => join(dir, f)), tokens: 0, costUsd: 0 })
  const { forgedAt, ...meta } = json(join(dir, 'forge.json'))
  assert.match(forgedAt, /^\d{4}-\d\d-\d\dT/)
  assert.deepEqual(meta, { schema: 'siso.forge/1', id: 'js-check', description: 'JS Syntax Check', tier: 'T0-cantrip', tokens: 0, costUsd: 0,
    sourceMode: 'new-template', inputs: PATH_INPUT, savedTokensEst: 1200, savedWallMsEst: 3500 })
  const spell = json(join(dir, 'spell.json'))
  assert.deepEqual(spell.invocation.triggers, ['js check', 'run js-check'])
  assert.deepEqual(spell.reagents.binaries, ['node'])
  assert.equal(spell.mana.targetCastMs, 50)
  assert.ok(readFileSync(join(dir, 'SPELL.md'), 'utf8').includes('\nnode run.ts --file sample.ts --json\n'))
  assert.equal(json(join(out, 'index.json')).count, 1)
  assert.equal(forgeNew({ ...opts, force: true, description: 'Other words', triggers: ['go now'], targetCastMs: 9, savedTokensEst: 1, savedWallMsEst: 2,
    inputs: {}, cmdTemplate: 'node --version', sampleInputs: {} }).ok, false)
})

test('forgeNew takes steps, handler files and extra binaries', () => {
  const out = mkTmp('siso-forge-')
  const steps = [{ cmd: 'node', args: ['--check', '{{file}}'], params: ['file'] }]
  const r = forgeNew({ id: 'by-steps', title: 'By steps', inputs: PATH_INPUT, steps, sampleInputs: { file: 'a.mjs' }, outDir: out, sourceMode: 'from-traces',
    traceSha256: 'abc' })
  assert.equal(r.ok, true, r.reason)
  assert.equal(r.mode, 'from-traces')
  const dir = join(out, 'spells', 'by-steps')
  assert.equal(json(join(dir, 'forge.json')).traceSha256, 'abc')
  assert.equal(json(join(dir, 'forge.json')).sourceMode, 'from-traces')
  assert.ok(readFileSync(join(dir, 'SPELL.md'), 'utf8').includes('\nnode run.ts --file a.mjs --json\n'))

  const handler = join(out, 'h.ts')
  writeFileSync(handler, `export function execute(inputs: Record<string, unknown>) { return { ok: true, exitCode: 0, data: { got: inputs } } }
export function selfTest() { return { ok: true, happyPathOk: true, plantedDefectCaught: true } }
`)
  const inputs = { n: { type: 'integer', required: true }, s: { type: 'string', required: true }, o: { type: 'string' } } as const
  const h = forgeNew({ id: 'by-file', title: 'By file', inputs, handlerFile: handler, outDir: out })
  assert.equal(h.ok, true, h.reason)
  const hdir = join(out, 'spells', 'by-file')
  assert.equal(json(join(hdir, 'forge.json')).sourceMode, 'new-handler')
  assert.ok(readFileSync(join(hdir, 'SPELL.md'), 'utf8').includes('\nnode run.ts --n 5 --s sample --json\n'))
  const none = forgeNew({ id: 'no-required', title: 'No required', inputs: {}, handlerSource: readFileSync(handler, 'utf8'), outDir: out,
    binaries: ['git', 'node'] })
  assert.equal(none.ok, true, none.reason)
  assert.ok(readFileSync(join(out, 'spells', 'no-required', 'SPELL.md'), 'utf8').includes('\nnode run.ts --json\n'))
  assert.deepEqual(json(join(out, 'spells', 'no-required', 'spell.json')).reagents.binaries, ['node', 'git'])

  const bad = forgeNew({ id: 'noop', title: 'Planted Noop', inputs: PATH_INPUT, cmdTemplate: 'node -e "process.exit(0)"', outDir: out })
  assert.deepEqual([bad.ok, bad.exitCode, bad.registered], [false, 1, false])
  assert.match(bad.reason ?? '', /^verification refused registration: --self-test failed/)
  assert.equal(bad.verification?.ok, false)
  assert.equal(existsSync(join(out, 'spells', 'noop')), false)
})

test('forgeEvolve classifies scripts from their casts and collects the dead ones', () => {
  const reg = mkTmp('siso-evolve-')
  for (const id of ['healthy', 'zombie', 'flaky', 'failing', 'mild', 'once', 'Bad_Id']) mkdirSync(join(reg, 'spells', id), { recursive: true })
  writeFileSync(join(reg, 'spells', 'not-dir'), '')
  writeFileSync(join(reg, 'spells', 'healthy', 'forge.json'), '{"savedTokensEst":100,"savedWallMsEst":50}')
  const cast = (id: string, exitCode: number, wallMs = 10, extra = {}) =>
    appendCastTelemetry(reg, { ts: `${id}-${exitCode}-${wallMs}`, id, exitCode, wallMs, deopt: false, ok: exitCode === 0, ...extra })
  cast('healthy', 0, 10)
  cast('healthy', 0, 60, { savedTokensEst: 7, savedWallMsEst: 100 })
  cast('healthy', 0, 70)
  cast('flaky', 75)
  cast('flaky', 0)
  cast('flaky', 0)
  cast('flaky', 0, 10, { deopt: false })
  cast('failing', 1)
  cast('failing', 0)
  cast('failing', 0)
  cast('failing', 0)
  cast('mild', 1)
  for (let i = 0; i < 4; i++) cast('mild', 0)
  cast('once', 75, Number.NaN)
  const { wallMs: _w, audits, ...rest } = forgeEvolve({ registryDir: reg })
  const base = { casts: 0, okCount: 0, deoptCount: 0, failCount: 0, deoptRate: 0, meanWallMs: 0, totalWallMs: 0, savedTokensEstTotal: 0,
    savedWallMsEstTotal: 0, lastCastTs: null }
  assert.deepEqual(audits, [
    { id: 'failing', status: 'failing', action: 'investigate', ...base, casts: 4, okCount: 3, failCount: 1, meanWallMs: 10, totalWallMs: 40,
      savedTokensEstTotal: 2400, savedWallMsEstTotal: 7470, lastCastTs: 'failing-0-10' },
    { id: 'flaky', status: 'high-deopt', action: 'repair-tier1-tier2', ...base, casts: 4, okCount: 3, deoptCount: 1, deoptRate: 0.25, meanWallMs: 10,
      totalWallMs: 40, savedTokensEstTotal: 2400, savedWallMsEstTotal: 7470, lastCastTs: 'flaky-0-10' },
    { id: 'healthy', status: 'healthy', action: 'keep', ...base, casts: 3, okCount: 3, meanWallMs: 46.667, totalWallMs: 140,
      savedTokensEstTotal: 207, savedWallMsEstTotal: 80, lastCastTs: 'healthy-0-70' },
    { id: 'mild', status: 'healthy', action: 'keep', ...base, casts: 5, okCount: 4, failCount: 1, meanWallMs: 10, totalWallMs: 50,
      savedTokensEstTotal: 3200, savedWallMsEstTotal: 9960, lastCastTs: 'mild-0-10' },
    { id: 'once', status: 'healthy', action: 'keep', ...base, casts: 1, deoptCount: 1, deoptRate: 1, lastCastTs: 'once-75-NaN' },
    { id: 'zombie', status: 'zombie', action: 'retire-candidate', ...base },
  ])
  const { estimatedUsdSaved: usd, ...summary } = rest.summary
  assert.equal(usd * 100_000, 2462)
  assert.deepEqual({ ...rest, summary }, { schema: 'siso.forge/1', ok: true, exitCode: 0, mode: 'evolve', tokens: 0, costUsd: 0, summary: { totalScripts: 6,
    healthy: 3, zombies: 1, highDeopt: 1, failing: 1, gcArchivedCount: 0, gcArchived: [], totalCasts: 17, totalDeopts: 2, savedTokensTotal: 8207,
    savedWallMsTotal: 24980, actualWallMsTotal: 270 } })
  assert.equal(forgeEvolve({ registryDir: reg, minCastsForDeoptFlag: 1 }).audits.find((a) => a.id === 'once')?.status, 'high-deopt')
  assert.equal(forgeEvolve({ registryDir: reg, deoptThreshold: 0.3 }).audits.find((a) => a.id === 'flaky')?.status, 'healthy')

  const one = forgeEvolve({ registryDir: reg, id: 'healthy' })
  assert.deepEqual([one.id, one.ok, one.audits.length], ['healthy', true, 1])
  const lost = forgeEvolve({ registryDir: reg, id: 'ghost' })
  assert.deepEqual([lost.ok, lost.exitCode, lost.reason, lost.id], [false, 2, `script "ghost" not registered in ${reg}`, 'ghost'])

  const dry = forgeEvolve({ registryDir: reg, gc: true, dryRun: true })
  assert.deepEqual(dry.audits.filter((a) => a.archivedTo).map((a) => a.id), ['flaky', 'zombie'])
  assert.equal(existsSync(join(reg, 'spells', 'zombie')), true)
  assert.equal(dry.summary.gcArchivedCount, 0)
  mkdirSync(join(reg, 'archive', 'zombie'), { recursive: true })
  writeFileSync(join(reg, 'archive', 'zombie', 'stale'), '')
  const gc = forgeEvolve({ registryDir: reg, gc: true })
  assert.deepEqual(gc.summary.gcArchived, ['flaky', 'zombie'])
  assert.equal(gc.summary.gcArchivedCount, 2)
  assert.equal(gc.audits.find((a) => a.id === 'zombie')?.archivedTo, join(reg, 'archive', 'zombie'))
  assert.deepEqual(readdirSync(join(reg, 'archive', 'zombie')), ['tombstone.json'])
  const { archivedAt, ...tomb } = json(join(reg, 'archive', 'flaky', 'tombstone.json'))
  assert.match(archivedAt, /^\d{4}-\d\d-\d\dT/)
  assert.deepEqual(tomb, { id: 'flaky', status: 'high-deopt', action: 'repair-tier1-tier2', casts: 4, deoptRate: 0.25 })
  assert.equal(existsSync(join(reg, 'spells', 'flaky')), false)
  assert.equal(existsSync(join(reg, 'index.json')), true)
  assert.equal(forgeEvolve({ registryDir: join(reg, 'none') }).summary.totalScripts, 0)
})
