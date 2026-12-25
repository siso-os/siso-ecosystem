import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import {
  COMPOSE_SCHEMA,
  buildLeaderboard,
  composePrompt,
  loadPromptsCatalog,
  readReceipts,
  recordReceipt,
  searchPrompts,
  verifyPromptsCatalog,
} from '../src/prompt-os.ts'
import { renderPromptsHubHtml } from '../src/prompt-os-hub.ts'
import { handleMessage } from '../src/spells-mcp.ts'
import { mkTmp } from './helpers.ts'
import { must } from '../src/must.ts'

const CLI = join(import.meta.dirname, '../bin', 'siso-prompt.ts')
// compose records usage; keep it out of whichever directory the tests are run from
process.env['SISO_PROMPTS_STATE_DIR'] = mkTmp('siso-prompts-usage-')
const runCli = (args: string[], extraEnv: Record<string, string> = {}) =>
  spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, ...extraEnv } })

test('shipped Prompts OS catalog verifies with 0 findings, 10 Theo missions + 6 SISO missions, zero leaks/slop', () => {
  const rep = verifyPromptsCatalog(ROOT)
  assert.deepEqual(rep.findings, [])
  assert.equal(rep.ok, true)
  assert.ok(rep.missions >= 16)
  assert.ok(rep.bricks >= 30)
  const cat = loadPromptsCatalog(ROOT)
  const theo = cat.missions.filter((m) => m.source === 'theo-2026-12-24')
  assert.equal(theo.length, 10)
  for (const m of theo) assert.match(m.sourceUrl ?? '', /^https:\/\/x\.com\/theo\/status\/\d+$/)
})

test('planted defects (dangling brick, hype/slop, secret leak) fail verifyPromptsCatalog', () => {
  const tmp = mkTmp('siso-prompts-defect-')
  cpSync(join(ROOT, 'prompts'), join(tmp, 'prompts'), { recursive: true })
  const mPath = join(tmp, 'prompts', 'missions', 'theo-fleet-perf.json')
  const mDoc = JSON.parse(readFileSync(mPath, 'utf8'))
  mDoc.missions[0].bricks.push('ghost-brick')
  const syntheticLeak = ['sk', 'ant', 'a'.repeat(32)].join('-')
  mDoc.missions[1].summary = `This gives a 100x revolutionary gain and ${syntheticLeak}`
  writeFileSync(mPath, JSON.stringify(mDoc, null, 2))
  const rep = verifyPromptsCatalog(tmp)
  assert.equal(rep.ok, false)
  const codes = new Set(rep.findings.map((f) => f.code))
  assert.ok(codes.has('DANGLING_BRICK'))
  assert.ok(codes.has('BS_UNSOURCED-MULTIPLIER'))
  assert.ok(codes.has('LEAK'))
})

test('searchPrompts ranks missions and bricks by query, domain, kind, and role', () => {
  const cat = loadPromptsCatalog(ROOT)
  const slop = searchPrompts(cat, 'slop defender audit', { kind: 'mission', limit: 3 })
  assert.equal(must(slop[0]).id, 'theo-slop-audit')
  const gates = searchPrompts(cat, 'falsify prove wrong', { kind: 'brick', role: 'gate', limit: 5 })
  assert.ok(gates.length >= 1)
  assert.deepEqual(new Set(gates.map((g) => g.role)), new Set(['gate']))
  const ci = searchPrompts(cat, 'ci', { domain: 'ci', kind: 'mission' })
  assert.ok(ci.some((h) => h.id === 'theo-ci-speed-wins'))
})

test('composePrompt mashes multiple missions + explicit bricks, resolves conflicts deterministically, and caps prompt tax', () => {
  const cat = loadPromptsCatalog(ROOT)
  const mashed = composePrompt(cat, {
    missions: ['theo-slop-audit', 'theo-cost-and-app-perf'],
    bricks: ['gate-planted-bug-and-repro'],
    repo: 'acme-app',
    goal: 'Eliminate dead streaming handlers and trim redundant DB queries',
    walls: ['DEV only (prod is frozen)', 'Run heavy work off-laptop'],
    maxChars: 5000,
  })
  assert.equal(mashed.schema, COMPOSE_SCHEMA)
  assert.equal(mashed.id, 'theo-slop-audit+theo-cost-and-app-perf')
  assert.deepEqual(mashed.sourceMissions, ['theo-slop-audit', 'theo-cost-and-app-perf'])
  // Later mission's con-auto-merge-safe-wins beats earlier mission's con-report-only-audit
  assert.ok(mashed.conflictsResolved.some((c) => c.dropped === 'con-report-only-audit' && c.kept === 'con-auto-merge-safe-wins'))
  assert.equal(mashed.bricks.some((b) => b.id === 'con-report-only-audit'), false)
  assert.equal(mashed.bricks.some((b) => b.id === 'gate-planted-bug-and-repro'), true)
  assert.match(mashed.prompt, /DEV only/)
  assert.match(mashed.prompt, /Repo: `acme-app`/)
  assert.equal(mashed.antiSlopFindings, 0)
  assert.equal(mashed.promptSha256.length, 64)

  // Freeform goal auto-selection works with no mission/brick IDs
  const auto = composePrompt(cat, { goal: 'speed up flaky ci tests', repo: 'demo' })
  assert.ok(auto.bricks.length >= 3)
  assert.match(auto.prompt, /Super-Task Brief/)

  // Prompt-tax budget trimming enforces maxChars
  const tiny = composePrompt(cat, { missions: ['theo-10wh-runtime-perf'], maxChars: 850 })
  assert.equal(tiny.truncated, true)
  assert.ok(tiny.chars <= 850)
})

test('receipts & leaderboard track win rate and promote to proven only with baseline comparison (siso how 13)', () => {
  const cat = loadPromptsCatalog(ROOT)
  const stateDir = mkTmp('siso-prompts-state-')
  recordReceipt({
    missionId: 'theo-ci-speed-wins',
    brickIds: ['obj-ci-speed-wins', 'gate-no-number-no-theory'],
    promptSha256: 'a'.repeat(64),
    repo: 'siso',
    outcome: 'win',
    prsMerged: 2,
    metricBefore: '2m31s',
    metricAfter: '58s',
    delta: '-61% wall time',
    baselineCompared: false,
  }, { stateDir })
  let lb = buildLeaderboard(cat, readReceipts({ stateDir }))
  let row = must(lb.missions.find((r) => r.id === 'theo-ci-speed-wins'))
  assert.equal(row.status, 'measured')
  assert.equal(row.prsMerged, 2)

  recordReceipt({
    missionId: 'theo-ci-speed-wins',
    brickIds: ['obj-ci-speed-wins', 'gate-no-number-no-theory'],
    promptSha256: 'b'.repeat(64),
    repo: 'siso',
    outcome: 'win',
    prsMerged: 1,
    metricBefore: '58s',
    metricAfter: '41s',
    delta: '-29% vs bare baseline',
    baselineCompared: true,
  }, { stateDir })
  lb = buildLeaderboard(cat, readReceipts({ stateDir }))
  row = must(lb.missions.find((r) => r.id === 'theo-ci-speed-wins'))
  assert.equal(row.status, 'proven')
  assert.equal(row.runs, 2)
  assert.equal(row.winRate, 1)
  assert.equal(row.latestDelta, '-29% vs bare baseline')
})

test('siso-prompt CLI passes --schema, --self-test, verify, compose, receipt, leaderboard, and hub', () => {
  const stateDir = mkTmp('siso-prompt-cli-')
  const hubPath = join(stateDir, 'hub.html')
  const schema = runCli(['--schema'])
  assert.equal(schema.status, 0, schema.stderr)
  assert.equal(JSON.parse(schema.stdout).abi, 'siso.cast-abi/1')

  const selfTest = runCli(['--self-test'])
  assert.equal(selfTest.status, 0, selfTest.stderr)
  assert.equal(JSON.parse(selfTest.stdout).ok, true)

  const ver = runCli(['verify', '--json'])
  assert.equal(ver.status, 0, ver.stderr)
  assert.equal(JSON.parse(ver.stdout).ok, true)

  const comp = runCli(['compose', '--mission', 'theo-10wh-runtime-perf', '--repo', 'demo', '--wall', 'DEV only', '--json'])
  assert.equal(comp.status, 0, comp.stderr)
  const cJson = JSON.parse(comp.stdout)
  assert.equal(cJson.id, 'theo-10wh-runtime-perf')
  assert.equal(cJson.prLabel, '10WH (10x Win Hunt)')
  assert.match(cJson.prompt, /DEV only/)

  const rec = runCli(['receipt', '--mission', 'theo-10wh-runtime-perf', '--outcome', 'win', '--prs', '1', '--delta', '-45% p95', '--baseline', '--state-dir',
    stateDir])
  assert.equal(rec.status, 0, rec.stderr)
  const badPrs = runCli(['receipt', '--mission', 'theo-10wh-runtime-perf', '--outcome', 'win', '--prs', '796', '--state-dir', stateDir])
  assert.equal(badPrs.status, 2)
  assert.match(badPrs.stderr, /count of PRs merged/)

  const lb = runCli(['leaderboard', '--state-dir', stateDir, '--json'])
  assert.equal(lb.status, 0, lb.stderr)
  assert.equal(JSON.parse(lb.stdout).totalReceipts, 1)

  const hub = runCli(['hub', '--out', hubPath, '--state-dir', stateDir])
  assert.equal(hub.status, 0, hub.stderr)
  assert.equal(existsSync(hubPath), true)
  const html = readFileSync(hubPath, 'utf8')
  assert.match(html, /Live Mashup Composer/)
  assert.match(html, /theo-10wh-runtime-perf/)

  const embedded = renderPromptsHubHtml(loadPromptsCatalog(ROOT), buildLeaderboard(loadPromptsCatalog(ROOT), []), { embedded: true })
  assert.doesNotMatch(embedded, /html, body \{ background:/)
  assert.match(embedded, /var\(--card\)/)
})

test('siso-spells-mcp exposes Prompts OS via spell_query(prompts) and spell_exec(compose) within 2-tool budget', () => {
  const list = handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) as { result: { tools: { name: string }[] } }
  assert.deepEqual(list.result.tools.map((t) => t.name), ['spell_query', 'spell_exec'])
  assert.ok(JSON.stringify(list.result.tools).length < 1800)

  const q = handleMessage({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'spell_query', arguments: { domain: 'prompts', query: 'slop audit', kind: 'mission', limit: 5 } },
  }) as { result: { content: { text: string }[]; isError?: boolean } }
  assert.equal(q.result.isError, undefined)
  const hits = JSON.parse(must(q.result.content[0]).text)
  assert.equal(hits[0].id, 'theo-slop-audit')

  const c = handleMessage({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'spell_exec', arguments: { action: 'compose', id: 'theo-compute-wins',
      args: { bricks: ['gate-adversarial-falsifier'], repo: 'siso', walls: ['off-laptop'] } } },
  }) as { result: { content: { text: string }[]; isError?: boolean } }
  assert.equal(c.result.isError, undefined)
  const composed = JSON.parse(must(c.result.content[0]).text)
  assert.equal(composed.schema, COMPOSE_SCHEMA)
  assert.ok(composed.bricks.some((b: { id: string }) => b.id === 'gate-adversarial-falsifier'))
  assert.match(composed.prompt, /off-laptop/)
})
