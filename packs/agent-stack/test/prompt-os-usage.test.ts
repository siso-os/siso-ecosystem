import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { scanForLeaks } from '../src/leak.ts'
import {
  USAGE_REPORT_SCHEMA,
  USAGE_SCHEMA,
  buildUsageReport,
  loadPromptsCatalog,
  readReceipts,
  readUsage,
  recordReceipt,
  recordUsage,
  scanHistoryDir,
  usageLogPath,
} from '../src/prompt-os.ts'
import { handleMessage } from '../src/spells-mcp.ts'
import { mkTmp } from './helpers.ts'
import { must } from '../src/must.ts'

const CLI = join(import.meta.dirname, '../bin', 'siso-prompt.ts')
const runCli = (args: string[], extraEnv: Record<string, string> = {}) =>
  spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, ...extraEnv } })

test('siso-prompt compose and spell_exec(compose) automatically append sanitized rows to prompt-usage.jsonl', () => {
  const stateDir = mkTmp('siso-usage-log-')
  const syntheticSecret = ['sk', 'ant', 'z'.repeat(32)].join('-')

  // 1. CLI compose with sensitive-looking goal & walls must NOT store goal, walls, or prompt text
  const cliRes = runCli([
    'compose', '--mission', 'theo-ci-speed-wins', '--bricks', 'gate-planted-bug-and-repro',
    '--repo', 'acme-ci', '--goal', `PRIVATE_GOAL_DO_NOT_LOG ${syntheticSecret}`,
    '--wall', 'SECRET_WALL_DO_NOT_LOG', '--state-dir', stateDir, '--json',
  ])
  assert.equal(cliRes.status, 0, cliRes.stderr)
  const cliComposed = JSON.parse(cliRes.stdout)

  // 2. MCP spell_exec({ action: 'compose' }) appends channel="mcp"
  const mcpRes = handleMessage({
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: {
      name: 'spell_exec',
      arguments: {
        action: 'compose', id: 'theo-slop-audit',
        args: { repo: 'acme-api', goal: `MCP_PRIVATE_GOAL ${syntheticSecret}`, walls: ['DEV only'] },
      },
    },
  }, { stateDir, env: { SISO_PROMPTS_STATE_DIR: stateDir } }) as { result: { content: { text: string }[]; isError?: boolean } }
  assert.equal(mcpRes.result.isError, undefined)

  // Inspect raw JSONL file: exact schema, both channels, zero secrets, zero prompt/goal leakage
  const raw = readFileSync(usageLogPath(stateDir), 'utf8')
  assert.equal(scanForLeaks(raw).length, 0)
  assert.doesNotMatch(raw, /PRIVATE_GOAL_DO_NOT_LOG|SECRET_WALL_DO_NOT_LOG|MCP_PRIVATE_GOAL|Super-Task Brief/)

  const rows = readUsage({ stateDir })
  assert.equal(rows.length, 2)
  assert.equal(must(rows[0]).schema, USAGE_SCHEMA)
  assert.equal(must(rows[0]).channel, 'cli')
  assert.deepEqual(must(rows[0]).missionIds, ['theo-ci-speed-wins'])
  assert.ok(must(rows[0]).brickIds.includes('gate-planted-bug-and-repro'))
  assert.equal(must(rows[0]).repo, 'acme-ci')
  assert.equal(must(rows[0]).charCount, cliComposed.chars)

  assert.equal(must(rows[1]).channel, 'mcp')
  assert.deepEqual(must(rows[1]).missionIds, ['theo-slop-audit'])
  assert.equal(must(rows[1]).repo, 'acme-api')
  assert.ok(must(rows[1]).charCount > 100)
})

test('recordUsage rejects invalid channels and redacts secret-bearing repo values', () => {
  const stateDir = mkTmp('siso-usage-neg-')
  assert.throws(() => recordUsage({
    missionIds: ['theo-slop-audit'], brickIds: [], repo: 'demo',
    channel: 'bogus' as 'cli', charCount: 100,
  }, { stateDir }), /invalid channel/)

  const syntheticSecret = ['ghp', 'A'.repeat(36)].join('_')
  const ev = recordUsage({
    missionIds: ['theo-slop-audit'], brickIds: ['obj-slop-audit'],
    repo: syntheticSecret, channel: 'cli', charCount: 250,
  }, { stateDir })
  assert.equal(ev.repo, '[redacted]')
  assert.equal(scanForLeaks(readFileSync(usageLogPath(stateDir), 'utf8')).length, 0)
})

test('scanHistoryDir counts prompts-os, siso-prompt, and spell_exec compose references without leaking text', () => {
  const catalog = loadPromptsCatalog(ROOT)
  const histDir = mkTmp('siso-usage-hist-')
  mkdirSync(join(histDir, 'nested'), { recursive: true })
  writeFileSync(join(histDir, 'session-1.jsonl'), '{"msg":"ran siso-prompt compose --mission theo-10wh-runtime-perf"}\n')
  writeFileSync(join(histDir, 'session-2.md'), 'Loaded prompts-os skill and invoked spell_exec with {"action":"compose"} for siso-harness-eval-ratchet\n')
  writeFileSync(join(histDir, 'nested', 'unrelated.log'), 'just normal build logs with no matches\n')
  writeFileSync(join(histDir, 'nested', 'binary.png'), 'siso-prompt inside non-text file ignored')

  const scan = scanHistoryDir(histDir, catalog)
  assert.equal(scan.filesScanned, 3)
  assert.equal(scan.transcriptMatches, 2)
  assert.equal(scan.bySignal.sisoPrompt, 1)
  assert.equal(scan.bySignal.promptsOs, 1)
  assert.equal(scan.bySignal.spellExecCompose, 1)
  assert.equal(scan.missionMentions['theo-10wh-runtime-perf'], 1)
  assert.equal(scan.missionMentions['siso-harness-eval-ratchet'], 1)
  assert.throws(() => scanHistoryDir(join(histDir, 'does-not-exist'), catalog), /history dir not found/)
})

test('siso-prompt usage and hub merge invocations, history scan, and receipts into coverage + Live Usage tab', () => {
  const catalog = loadPromptsCatalog(ROOT)
  const stateDir = mkTmp('siso-usage-merge-')
  const histDir = mkTmp('siso-usage-hist2-')
  const hubPath = join(stateDir, 'hub.html')

  writeFileSync(join(histDir, 'chat.jsonl'), 'used siso-prompt compose --mission theo-kill-useless-tests\n')
  recordUsage({ missionIds: ['theo-ci-speed-wins'], brickIds: ['obj-ci-speed-wins'], repo: 'acme-ci', channel: 'cli', charCount: 900 }, { stateDir })
  recordUsage({ missionIds: ['theo-ci-speed-wins'], brickIds: ['obj-ci-speed-wins'], repo: 'acme-ci', channel: 'mcp', charCount: 950 }, { stateDir })
  recordReceipt({
    missionId: 'theo-ci-speed-wins', brickIds: ['obj-ci-speed-wins'], promptSha256: null, repo: 'acme-ci',
    outcome: 'win', prsMerged: 2, metricBefore: '120s', metricAfter: '45s', delta: '-62% CI wall', baselineCompared: true,
  }, { stateDir })
  recordReceipt({
    missionId: 'theo-cost-and-app-perf', brickIds: ['obj-cost-and-app-perf'], promptSha256: null, repo: 'acme-api',
    outcome: 'win', prsMerged: 1, metricBefore: '400ms', metricAfter: '90ms', delta: '-77% p95', baselineCompared: false,
  }, { stateDir })

  // Mission totals track the live catalog so adding missions never breaks this test.
  const totalMissions = catalog.missions.length
  assert.ok(totalMissions >= 28)
  const coverageLabel = `3 of ${totalMissions} missions`

  // Direct API check
  const rep = buildUsageReport(catalog, readUsage({ stateDir }), readReceipts({ stateDir }), { historyDir: histDir })
  assert.equal(rep.schema, USAGE_REPORT_SCHEMA)
  assert.equal(rep.totalInvocations, 2)
  assert.deepEqual(rep.byChannel, { cli: 1, mcp: 1 })
  assert.equal(rep.coverage.totalMissions, totalMissions)
  assert.equal(rep.coverage.spawnedMissions, 3) // ci-speed-wins (inv+rec), cost-and-app-perf (rec), kill-useless-tests (hist)
  assert.equal(rep.coverage.provenMissions, 1)
  assert.equal(rep.coverage.measuredMissions, 1)
  assert.equal(rep.coverage.untestedMissions, totalMissions - 2)
  assert.equal(rep.coverage.totalPrsShipped, 3)
  assert.equal(rep.coverage.overallWinRate, 1)
  assert.equal(rep.coverage.coverageLabel, coverageLabel)
  assert.equal(must(rep.missions[0]).id, 'theo-ci-speed-wins')
  assert.equal(must(rep.missions[0]).status, 'proven')

  // CLI usage --json + plain text
  const uJsonRes = runCli(['usage', '--state-dir', stateDir, '--history-dir', histDir, '--json'])
  assert.equal(uJsonRes.status, 0, uJsonRes.stderr)
  const uJson = JSON.parse(uJsonRes.stdout)
  assert.equal(uJson.coverage.coverageLabel, coverageLabel)
  assert.equal(uJson.history.transcriptMatches, 1)

  const uTxtRes = runCli(['usage', '--state-dir', stateDir, '--history-dir', histDir])
  assert.equal(uTxtRes.status, 0, uTxtRes.stderr)
  assert.ok(uTxtRes.stdout.includes(coverageLabel), uTxtRes.stdout)
  assert.match(uTxtRes.stdout, /prs=3/)

  // CLI hub embeds Live Usage & Mission Proof tab with live numbers
  const hubRes = runCli(['hub', '--out', hubPath, '--state-dir', stateDir, '--history-dir', histDir])
  assert.equal(hubRes.status, 0, hubRes.stderr)
  const html = readFileSync(hubPath, 'utf8')
  assert.match(html, /Live Usage &amp; Mission Proof/)
  assert.ok(html.includes(`${coverageLabel} spawned`))
  assert.match(html, /CLI 1 · MCP 1/)
  assert.match(html, /-62% CI wall/)
})

test('modified Prompts OS and MCP files stay <= 250 lines and keep exact 2-tool MCP budget', () => {
  for (const rel of [
    'src/prompt-os-usage.ts', 'src/prompt-os.ts', 'src/prompt-os-hub.ts',
    'src/prompt-os-hub-assets.ts', 'src/spells-mcp.ts', 'bin/siso-prompt.ts',
    'test/prompt-os-usage.test.ts',
  ]) {
    const lines = readFileSync(join(ROOT, rel), 'utf8').trimEnd().split('\n').length
    assert.ok(lines <= 250, `${rel} has ${lines} lines (> 250)`)
  }
  const list = handleMessage({ jsonrpc: '2.0', id: 9, method: 'tools/list' }) as { result: { tools: { name: string }[] } }
  assert.deepEqual(list.result.tools.map((t) => t.name), ['spell_query', 'spell_exec'])
  assert.ok(JSON.stringify(list.result.tools).length < 1800)
})
