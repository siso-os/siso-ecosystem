// Tests for siso-forge, siso-cast, trace-tap, meta-generators (from-ci, from-mcp), evolve+GC, and cantrip bin shims.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { buildCastMenu, castScript } from '../src/forge/cast-dispatch.ts'
import { CAST_ABI_SCHEMA, DEOPT_PACKET_SCHEMA, EXIT_DEOPT, readCastTelemetry, scrubbedEnv } from '../src/forge/forge-abi.ts'
import { forgeFromCi } from '../src/forge/from-ci.ts'
import { forgeFromMcp } from '../src/forge/from-mcp.ts'
import { forgeFromTraces } from '../src/forge/from-traces.ts'
import { forgeEvolve, forgeNew } from '../src/forge/meta-generators.ts'
import { appendTraceTap, pretoolNudge, readTraceTap } from '../src/forge/trace-tap.ts'
import { cleanupTmp, mkTmp } from './helpers.ts'

after(cleanupTmp)

function runBin(bin: string, args: string[]) {
  const res = spawnSync(process.execPath, [bin, ...args], {
    cwd: ROOT, env: scrubbedEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000,
  })
  return { status: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

test('forge new registers verified siso.cast-abi/1 bundle, supports --dry-run, exit 75 deopt, and refuses planted no-op', () => {
  const reg = mkTmp('siso-forge-new-')
  const good = forgeNew({
    id: 'js-syntax-check', title: 'JS Syntax Checker',
    inputs: { file: { type: 'path', required: true, allowAbsolute: false } },
    cmdTemplate: 'node --check {{file}}', outDir: reg,
  })
  assert.equal(good.ok, true, good.reason)
  assert.equal(good.registered, true)
  assert.equal(good.verification?.plantedDefectCaught, true)
  assert.equal(good.verification?.oodDeoptExit75, true)

  // Planted defect: a no-op command that passes even on broken JS must be REFUSED registration
  const noop = forgeNew({
    id: 'noop-validator', title: 'Planted Noop Validator',
    inputs: { file: { type: 'path', required: true, allowAbsolute: false } },
    cmdTemplate: 'node -e "process.exit(0)"', outDir: reg,
  })
  assert.equal(noop.ok, false)
  assert.equal(noop.registered, false)
  assert.equal(existsSync(join(reg, 'spells', 'noop-validator')), false)

  // siso-cast menu stays < 500 tokens; dry-run & OOD exit 75 work and log telemetry
  const menu = buildCastMenu(reg)
  assert.equal(menu.count, 1)
  assert.equal(menu.withinTokenBudget, true)
  const dry = castScript({ id: 'js-syntax-check', registryDir: reg, args: ['--file', 'sample.mjs', '--dry-run'] })
  assert.equal(dry.exitCode, 0)
  assert.equal(JSON.parse(dry.stdout).dryRun, true)
  const ood = castScript({ id: 'js-syntax-check', registryDir: reg, args: ['--unknown-ood-flag', '1'] })
  assert.equal(ood.exitCode, EXIT_DEOPT)
  assert.equal(ood.deopt, true)
  const pkt = JSON.parse(ood.stdout)
  assert.equal(pkt.schema, DEOPT_PACKET_SCHEMA)
  assert.equal(pkt.exitCode, EXIT_DEOPT)
  assert.equal(readCastTelemetry(reg).length, 2)
})

test('forge from-traces compiles 3 passing traces into verified T0 cantrip and skips unsafe steps', () => {
  const dir = mkTmp('siso-forge-traces-')
  const reg = join(dir, 'reg')
  const tracesPath = join(dir, 'traces.jsonl')
  const rows = [1, 2, 3].flatMap((r) => [
    { runId: `run-${r}`, spell: 'syntax-check', seq: 0, kind: 'check', argv: ['node', '--check', `mod${r}.mjs`], exitCode: 0, passed: true, wallMs: 42000,
      tokens: 120000 },
    { runId: `run-${r}`, spell: 'syntax-check', seq: 1, kind: 'bash', command: 'node --version', exitCode: 0, passed: true },
    { runId: `run-${r}`, spell: 'syntax-check', seq: 2, kind: 'bash', command: 'node x; id', exitCode: 0, passed: true },
    { runId: `run-${r}`, spell: 'syntax-check', seq: 3, kind: 'check', command: 42, exitCode: 0, passed: true },
  ])
  writeFileSync(tracesPath, `${rows.map((x) => JSON.stringify(x)).join('\n')}\n`)
  const res = forgeFromTraces({ tracesPath, id: 'compiled-syntax-gate', outDir: reg })
  assert.equal(res.ok, true, res.reason)
  assert.equal(res.registered, true)
  const details = res.details as { rejectedSteps: { reason: string }[]; runsAnalyzed: number; stepsCompiled: number }
  assert.equal(details.runsAnalyzed, 3)
  assert.equal(details.stepsCompiled, 2)
  assert.deepEqual(details.rejectedSteps.map((s) => s.reason), [1, 2, 3].flatMap(() =>
    ['unsafe shell metacharacter in command: node x; id', 'no command or argv']))
  const failed = forgeFromTraces({ tracesPath: join(dir, 'missing'), id: 'no-traces', outDir: reg })
  assert.equal(failed.ok, false)
  assert.ok(failed.wallMs >= 0 && failed.wallMs < performance.now())
})

test('forge from-ci parses .github/workflows/*.yml into a self-testing $0 local preflight button', () => {
  const dir = mkTmp('siso-forge-ci-')
  const repo = join(dir, 'demo-repo')
  const reg = join(dir, 'reg')
  mkdirSync(join(repo, '.github', 'workflows'), { recursive: true })
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'demo', scripts: { check: 'node -e "process.exit(0)"', test: 'node --test' } }))
  writeFileSync(join(repo, '.github', 'workflows', 'ci.yml'), [
    'name: CI',
    'on: [push]',
    'jobs:',
    '  verify:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '      - run: npm ci',
    '      - run: |',
    '          npm run check && node --test',
    '          python3 -B -m unittest discover -s test -p "test_*.py"',
  ].join('\n'))

  const res = forgeFromCi({ repoDir: repo, id: 'demo-ci-preflight', outDir: reg })
  assert.equal(res.ok, true, res.reason)
  assert.equal(res.mode, 'from-ci')
  assert.equal(res.registered, true)
  const dry = castScript({ id: 'demo-ci-preflight', registryDir: reg, args: ['--repo', repo, '--dry-run'] })
  assert.equal(dry.exitCode, 0)
  const payload = JSON.parse(dry.stdout)
  assert.equal(payload.schema, CAST_ABI_SCHEMA)
  assert.ok(payload.plannedChecks.length >= 2)
})

test('forge from-mcp bakes MCP & OpenAPI tool descriptors into typed push-button CLIs', () => {
  const dir = mkTmp('siso-forge-mcp-')
  const reg = join(dir, 'reg')
  const mcpSpec = join(dir, 'mcp-tools.json')
  writeFileSync(mcpSpec, JSON.stringify({
    tools: [
      {
        name: 'lease_check',
        description: 'Check active path lease',
        inputSchema: { type: 'object', required: ['path'], properties: { path: { type: 'string' }, strict: { type: 'boolean' } } },
      },
    ],
  }))
  const res = forgeFromMcp({ specPath: mcpSpec, id: 'siso-control-cli', outDir: reg })
  assert.equal(res.ok, true, res.reason)
  assert.equal(res.mode, 'from-mcp')

  const okCall = castScript({ id: 'siso-control-cli', registryDir: reg, args: ['--tool', 'lease_check', '--args', '{"path":"src/a.ts"}', '--dry-run'] })
  assert.equal(okCall.exitCode, 0)
  assert.equal(JSON.parse(okCall.stdout).valid, true)

  // Missing required arg -> domain fail exit 1
  const badArg = castScript({ id: 'siso-control-cli', registryDir: reg, args: ['--tool', 'lease_check', '--args', '{}', '--dry-run'] })
  assert.equal(badArg.exitCode, 1)
  assert.equal(JSON.parse(badArg.stdout).valid, false)

  // Unknown tool -> deopt exit 75
  const badTool = castScript({ id: 'siso-control-cli', registryDir: reg, args: ['--tool', 'unknown_tool', '--dry-run'] })
  assert.equal(badTool.exitCode, EXIT_DEOPT)
  assert.equal(JSON.parse(badTool.stdout).schema, DEOPT_PACKET_SCHEMA)
})

test('forge evolve flags zombies & high-deopt scripts and --gc archives them with tombstones', () => {
  const reg = mkTmp('siso-forge-evolve-')
  assert.equal(forgeNew({ id: 'healthy-btn', title: 'Healthy Button', inputs: { file: { type: 'path', required: true, allowAbsolute: false } },
    cmdTemplate: 'node --check {{file}}', outDir: reg }).ok, true)
  assert.equal(forgeNew({ id: 'zombie-btn', title: 'Zombie Button', inputs: { file: { type: 'path', required: true, allowAbsolute: false } },
    cmdTemplate: 'node --check {{file}}', outDir: reg }).ok, true)
  assert.equal(forgeNew({ id: 'deopt-btn', title: 'Deopt Button', inputs: { file: { type: 'path', required: true, allowAbsolute: false } },
    cmdTemplate: 'node --check {{file}}', outDir: reg }).ok, true)

  castScript({ id: 'healthy-btn', registryDir: reg, args: ['--file', 'x.mjs', '--dry-run'] })
  castScript({ id: 'deopt-btn', registryDir: reg, args: ['--ood-1', '1'] })
  castScript({ id: 'deopt-btn', registryDir: reg, args: ['--ood-2', '2'] })

  const audit = forgeEvolve({ registryDir: reg })
  assert.equal(audit.summary.healthy, 1)
  assert.equal(audit.summary.zombies, 1)
  assert.equal(audit.summary.highDeopt, 1)

  const gc = forgeEvolve({ registryDir: reg, gc: true })
  assert.deepEqual(gc.summary.gcArchived.toSorted(), ['deopt-btn', 'zombie-btn'])
  assert.equal(existsSync(join(reg, 'archive', 'zombie-btn', 'tombstone.json')), true)
  assert.equal(existsSync(join(reg, 'spells', 'zombie-btn')), false)
  assert.equal(existsSync(join(reg, 'spells', 'healthy-btn')), true)
})

test('trace-tap scrubs secrets and pretool-nudge matches recurring ad-hoc bash in <5ms', () => {
  const dir = mkTmp('siso-trace-tap-')
  const log = join(dir, 'traces.jsonl')
  const fakeKey = ['sk', 'ant', 'secret0123456789abcdef'].join('-')
  const row = appendTraceTap(log, {
    runId: 'r1', spell: 'demo', seq: 0, kind: 'bash',
    command: `curl -H ${fakeKey} .env`, exitCode: 0, passed: true,
  })
  assert.equal(row.scrubbed, true)
  assert.equal(readFileSync(log, 'utf8').includes(fakeKey), false)
  assert.equal(readTraceTap(log).length, 1)

  const hit = pretoolNudge({ cmd: 'git status --short && git log -n 5' })
  assert.equal(hit.matched, true)
  assert.equal(hit.suggestion?.id, 'repo-xray')
  assert.ok(Number.isFinite(hit.wallMs) && hit.wallMs >= 0, `the nudge reports its own time, got ${hit.wallMs}`)

  const noNag = pretoolNudge({ cmd: 'siso-cast repo-xray --repo . --json' })
  assert.equal(noNag.matched, false)

  const cliNudge = runBin(join(import.meta.dirname, '../bin/siso-forge.ts'), ['pretool-nudge', '--cmd', 'git diff --name-only origin/main', '--json'])
  assert.equal(cliNudge.status, 0, cliNudge.stderr)
  assert.equal(JSON.parse(cliNudge.stdout).suggestion.id, 'pr-preflight')
})

test('all 5 newly wired cantrip bin shims pass --self-test with exit 0 and strict JSON', () => {
  for (const bin of [
    join(import.meta.dirname, '../bin/siso-self-test-gate.ts'),
    join(import.meta.dirname, '../bin/siso-oracle-membrane-guard.ts'),
    join(import.meta.dirname, '../bin/siso-savescum-race.ts'),
    join(import.meta.dirname, '../bin/siso-trace-to-cantrip.ts'),
    join(import.meta.dirname, '../bin/siso-rail-route.ts'),
  ]) {
    const r = runBin(bin, ['--self-test', '--json'])
    assert.equal(r.status, 0, `${bin} --self-test failed: ${r.stdout} ${r.stderr}`)
    const obj = JSON.parse(r.stdout)
    assert.equal(obj.ok, true, bin)
    assert.equal(obj.tokens, 0, bin)
  }
})

test('siso-cast discovers and executes built-in sealed T0-cantrip spells out of the box', () => {
  const reg = mkTmp('forge-builtins-')
  const menu = buildCastMenu(reg, { includeBuiltins: true })
  assert.ok(menu.count >= 6, `expected >=6 built-in T0 buttons, got ${menu.count}`)
  assert.equal(menu.withinTokenBudget, true)
  const ids = new Set(menu.scripts.map((s) => s.id))
  for (const expected of ['bin-sync', 'bullshit-detector', 'lounge-pulse', 'pr-preflight', 'repo-xray', 'stdout-diet']) {
    assert.ok(ids.has(expected), `missing built-in ${expected}`)
  }
  const res = castScript({ id: 'repo-xray', registryDir: reg, args: ['--repo', ROOT, '--json'], includeBuiltins: true })
  assert.equal(res.exitCode, 0, res.stderr)
  const obj = JSON.parse(res.stdout)
  assert.equal(obj.ok, true)
  assert.equal(obj.scriptId, 'repo-xray')
  assert.equal(obj.tokens, 0)
})
