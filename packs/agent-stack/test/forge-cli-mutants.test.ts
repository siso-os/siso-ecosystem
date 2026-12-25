// The siso-forge CLI, run as a process: output, exit codes and flag passing.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { sha256 } from '../src/forge/registry.ts'
import { appendCastTelemetry } from '../src/forge/registry.ts'
import { untimed } from './forge-capture.ts'
import { mkTmp } from './helpers.ts'

const BIN = join(import.meta.dirname, '../bin/siso-forge.ts')
const cli = (...args: string[]) => {
  const env = { ...process.env }
  delete env['NODE_TEST_CONTEXT']
  const r = spawnSync(process.execPath, ['--no-warnings', BIN, ...args], { env, encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}
const PATH_INPUT = { file: { type: 'path', required: true, allowAbsolute: false } } as const
const INPUTS_JSON = JSON.stringify(PATH_INPUT)
const json = (p: string) => JSON.parse(readFileSync(p, 'utf8'))
const usage = (mode: string, reason: string) => ({ schema: 'siso.forge/1', ok: false, exitCode: 2, mode, reason, tokens: 0, costUsd: 0 })

test('siso-forge: help, unknown commands and missing flags', () => {
  const help = cli('--help')
  assert.equal(help.code, 0)
  assert.equal(sha256(help.out), '1d1ead0dcaee2a5b01bd1ce4006c8f43274b71c5e41cbd096fe1f22f8617a4dd')
  assert.deepEqual(cli(), help)
  assert.deepEqual(cli('-h'), help)
  const unknown = cli('frob')
  assert.equal(unknown.code, 2)
  assert.equal(unknown.err, 'siso-forge: unknown command "frob"\n')
  assert.deepEqual(JSON.parse(unknown.out), { schema: 'siso.forge/1', ok: false, exitCode: 2, reason: 'unknown command "frob"', tokens: 0, costUsd: 0 })
  const need = (args: string[], mode: string, reason: string) => {
    const r = cli(...args)
    assert.equal(r.code, 2, args.join(' '))
    assert.equal(r.err, '')
    assert.equal(r.out, `${JSON.stringify(usage(mode, reason))}\n`, args.join(' '))
  }
  const all = (cmd: string, flags: string[], reason: string) => {
    for (const skip of flags) need([cmd, ...flags.flatMap((f) => (f === skip ? [] : [`--${f}`, 'v']))], cmd, reason)
  }
  all('new', ['id', 'title', 'out'], 'required: --id, --title, --out')
  all('from-traces', ['traces', 'id', 'out'], 'required: --traces, --id, --out')
  all('from-ci', ['repo', 'out'], 'required: --repo, --out')
  all('from-mcp', ['spec', 'id', 'out'], 'required: --spec, --id, --out')
  need(['evolve'], 'evolve', 'required: --registry <dir>')
  need(['pretool-nudge'], 'pretool-nudge', 'required: --cmd "<shell>"')
  all('trace-tap', ['log', 'run', 'spell', 'cmd'], 'required: --log, --run, --spell, --cmd')
  const self = cli('--self-test')
  assert.equal(self.code, 0, self.out)
  assert.deepEqual(untimed(self.out), { schema: 'siso.forge/1', ok: true, exitCode: 0, happyForgeOk: true, plantedNoopRefused: true, nudgeMatched: true,
    tokens: 0, costUsd: 0 })
})

test('siso-forge new and evolve pass their flags through', () => {
  const out = mkTmp('siso-cli-')
  const badInputs = cli('new', '--id', 'a', '--title', 'Title', '--out', out, '--inputs', '[1]')
  assert.equal(badInputs.code, 2)
  assert.deepEqual(JSON.parse(badInputs.out), usage('new', 'invalid --inputs JSON: expected an object of { "<name>": { "type": ... } }'))
  for (const bad of ['{"a":1}', '{"a":{}}']) assert.equal(cli('new', '--id', 'a', '--title', 'Title', '--out', out, '--inputs', bad).code, 2)
  const refused = cli('new', '--id', 'a', '--title', 'Title', '--registry', out, '--inputs', ' ', '--sample-inputs', '[1]')
  assert.equal(refused.code, 2)
  assert.match(refused.err, /--sample-inputs ignored/)
  assert.match(refused.err, /siso-forge new: must provide either --cmd-template or --handler-file\n$/)
  assert.equal(JSON.parse(refused.out).reason, 'must provide either --cmd-template or --handler-file')
  const made = cli('new', '--id=full', '--title', 'Full one', '--out', out, '--description', 'Does a thing', '--inputs', INPUTS_JSON,
    '--cmd-template', 'node --check {{file}}', '--triggers', 'go now, ,again', '--target-ms', '9', '--saved-tokens', '11', '--saved-ms', '12',
    '--sample-inputs', '{"file":"a.mjs"}')
  assert.equal(made.code, 0, made.out + made.err)
  assert.equal(made.err, '')
  const dir = join(out, 'spells', 'full')
  const meta = json(join(dir, 'forge.json')), spell = json(join(dir, 'spell.json'))
  assert.deepEqual([meta.description, meta.savedTokensEst, meta.savedWallMsEst], ['Does a thing', 11, 12])
  assert.deepEqual([spell.invocation.triggers, spell.mana.targetCastMs], [['go now', 'again'], 9])
  assert.ok(readFileSync(join(dir, 'run.ts'), 'utf8').includes('const SAMPLE_INPUTS: Record<string, unknown> = {"file":"a.mjs"};'))
  assert.equal(cli('new', '--id', 'full', '--title', 'Full one', '--out', out, '--cmd-template', 'node -v').code, 2)
  const handler = join(out, 'h.ts')
  writeFileSync(handler, `export function execute() { return { ok: true, exitCode: 0, data: {} } }
export function selfTest() { return { ok: true, happyPathOk: true, plantedDefectCaught: true } }
`)
  const forced = cli('new', '--id', 'full', '--title', 'Full one', '--out', out, '--handler-file', handler, '--force')
  assert.equal(forced.code, 0, forced.out + forced.err)
  assert.equal(json(join(dir, 'forge.json')).sourceMode, 'new-handler')

  const evolve = cli('evolve', '--registry', out, '--id', 'full', '--dry-run')
  assert.equal(evolve.code, 0)
  assert.equal(JSON.parse(evolve.out).audits[0].status, 'zombie')
  for (let i = 0; i < 4; i++) appendCastTelemetry(out, { ts: 't', id: 'full', exitCode: i === 0 ? 75 : 0, wallMs: 1, deopt: i === 0, ok: i > 0 })
  const status = (...flags: string[]) => JSON.parse(cli('evolve', '--out', out, ...flags).out).audits[0].status
  assert.equal(status(), 'high-deopt')
  assert.equal(status('--deopt-threshold', '0.5'), 'healthy')
  assert.equal(status('--min-casts', '5'), 'healthy')
  assert.equal(status('--min-casts', '4'), 'high-deopt')
  assert.equal(status('--gc', '--dry-run'), 'high-deopt')
  assert.equal(existsSync(dir), true)
  const lost = cli('evolve', '--registry', out, '--id', 'ghost')
  assert.equal(lost.code, 2)
  assert.equal(lost.err, `siso-forge evolve: script "ghost" not registered in ${out}\n`)
  assert.equal(status('--gc'), 'high-deopt')
  assert.equal(existsSync(dir), false)
})

test('siso-forge from-traces, from-ci, from-mcp, pretool-nudge and trace-tap', () => {
  const out = mkTmp('siso-cli-'), log = join(out, 'tap.jsonl')
  const tap = (...extra: string[]) => cli('trace-tap', '--log', log, '--run', 'r1', '--spell', 'gate', '--cmd', 'node --check a.mjs', ...extra)
  const plain = tap()
  assert.equal(plain.code, 0, plain.err)
  const { ts, ...row } = JSON.parse(plain.out).row
  assert.match(ts, /T/)
  assert.deepEqual(row, { schema: 'siso.trace-tap/1', runId: 'r1', spell: 'gate', seq: 0, kind: 'bash', command: 'node --check a.mjs', exitCode: 0,
    passed: true })
  const full = JSON.parse(tap('--exit', '3', '--seq', '2', '--kind', 'check', '--wall-ms', '4', '--tokens', '5').out)
  assert.deepEqual([full.ok, full.row.exitCode, full.row.passed, full.row.seq, full.row.kind, full.row.wallMs, full.row.tokens, full.tokens, full.costUsd],
    [true, 3, false, 2, 'check', 4, 5, 0, 0])

  const traces = join(out, 't.jsonl')
  writeFileSync(traces, [1, 2].map((r) => JSON.stringify({ runId: `r${r}`, spell: 'gate', seq: 0, kind: 'check', command: `node --check f${r}.mjs`,
    exitCode: 0, passed: true })).join('\n'))
  const short = cli('from-traces', '--traces', traces, '--id', 'gate', '--out', out)
  assert.equal(short.code, JSON.parse(short.out).exitCode)
  assert.notEqual(short.code, 0)
  assert.equal(short.err, `siso-forge from-traces: ${JSON.parse(short.out).reason}\n`)
  const made = cli('from-traces', '--traces', traces, '--id', 'gate', '--out', out, '--min-runs', '2', '--spell', 'gate', '--title', 'Gate title')
  assert.equal(made.code, 0, made.out + made.err)
  assert.equal(made.err, '')
  assert.equal(json(join(out, 'spells', 'gate', 'spell.json')).title, 'Gate title')
  assert.notEqual(cli('from-traces', '--traces', traces, '--id', 'gate', '--out', out, '--min-runs', '2').code, 0)
  assert.equal(cli('from-traces', '--traces', traces, '--id', 'gate', '--registry', out, '--min-runs', '2', '--force').code, 0)
  assert.notEqual(cli('from-traces', '--traces', traces, '--id', 'other', '--out', out, '--min-runs', '2', '--spell', 'none').code, 0)

  const repo = mkTmp('siso-ci-')
  const noCi = cli('from-ci', '--repo', join(repo, 'none'), '--out', out)
  assert.notEqual(noCi.code, 0)
  assert.equal(noCi.err, `siso-forge from-ci: ${JSON.parse(noCi.out).reason}\n`)
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node --version' } }))
  const ci = cli('from-ci', '--repo', repo, '--id', 'ci-btn', '--out', out)
  assert.equal(ci.code, JSON.parse(ci.out).exitCode, ci.err)

  const spec = join(out, 'spec.json')
  writeFileSync(spec, '{"tools":[{"name":"x"}]}')
  const mcp = cli('from-mcp', '--spec', spec, '--id', 'mcp-btn', '--registry', out, '--title', 'Mcp title')
  assert.equal(mcp.code, 0, mcp.out + mcp.err)
  assert.equal(json(join(out, 'spells', 'mcp-btn', 'spell.json')).title, 'Mcp title')
  const again = cli('from-mcp', '--spec', spec, '--id', 'mcp-btn', '--out', out)
  assert.equal(again.code, 2)
  assert.equal(again.err, `siso-forge from-mcp: ${JSON.parse(again.out).reason}\n`)
  assert.equal(cli('from-mcp', '--spec', spec, '--id', 'mcp-btn', '--out', out, '--force').code, 0)

  const nudge = cli('pretool-nudge', '--cmd', 'mcp-btn please', '--registry', out)
  assert.equal(nudge.code, 0)
  assert.equal(JSON.parse(nudge.out).suggestion.id, 'mcp-btn')
  assert.equal(JSON.parse(cli('pretool-nudge', '--cmd', 'mcp-btn please').out).matched, false)
})

test('importing siso-forge returns control without printing usage or exiting', () => {
  const script = 'await import(process.argv[1]); process.stdout.write("loaded")'
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, BIN], {
    encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'loaded')
})
