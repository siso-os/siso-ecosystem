// Pins the run receipts, the usage log, the history scan, the adoption report and the hub page.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildLeaderboard, buildUsageReport, readReceipts, readUsage, recordReceipt, recordUsage, scanHistoryDir, usageLogPath, type PromptReceipt,
  type PromptUsageEvent,
} from '../src/prompt-os.ts'
import { renderPromptsHubHtml } from '../src/prompt-os-hub.ts'
import { assertGolden } from './golden.ts'
import { brick, catalog, catalogOf, mission, mkDir, put } from './prompts-catalog.ts'
import { must } from '../src/must.ts'

const receipt = (patch: Partial<PromptReceipt>): PromptReceipt => ({
  schema: 'siso.prompt-receipt/1', timestamp: '2026-01-01T00:00:00Z', missionId: null, brickIds: [], promptSha256: null, repo: null, outcome: 'win',
  prsMerged: 0, metricBefore: null, metricAfter: null, delta: null, baselineCompared: false, ...patch,
})

test('receipts are appended with defaults, read back past torn lines, and refused for an unknown outcome', () => {
  const stateDir = mkDir()
  assert.deepEqual(readReceipts({ stateDir }), [])
  // Deliberately partial: the defaults under test are the fields left out.
  const input = { brickIds: ['a'], outcome: 'fail', prsMerged: 2.9, baselineCompared: true }
  const saved: PromptReceipt = Reflect.apply(recordReceipt, null, [input, { stateDir }])
  assert.deepEqual(saved, receipt({ timestamp: saved.timestamp, brickIds: ['a'], outcome: 'fail', prsMerged: 2, baselineCompared: true }))
  assert.match(saved.timestamp, /^\d{4}-\d\d-\d\dT/)
  const full = receipt({
    missionId: 'm', promptSha256: 'h', repo: 'r', outcome: 'neutral', metricBefore: '1', metricAfter: '2', delta: 'd', prsMerged: -3,
  })
  assert.deepEqual(recordReceipt(full, { stateDir }), { ...full, prsMerged: 0 })
  assert.equal(recordReceipt({ ...full, prsMerged: Number.NaN }, { stateDir }).prsMerged, 0)
  assert.throws(() => recordReceipt({ ...full, outcome: 'maybe' as 'win' }, { stateDir }), { message: 'invalid outcome "maybe"' })
  const log = join(stateDir, 'prompt-receipts.jsonl')
  writeFileSync(log, `${readFileSync(log, 'utf8')}\n  \n{"schema":"other"}\n[1]\n{"torn`)
  assert.equal(readReceipts({ stateDir }).length, 3)
  for (const env of [{ SISO_PROMPTS_STATE_DIR: stateDir }, { SISO_SPELLS_STATE_DIR: stateDir }]) assert.equal(readReceipts({ env }).length, 3)
  assert.equal(readReceipts({ env: { SISO_PROMPTS_STATE_DIR: mkDir(), SISO_SPELLS_STATE_DIR: stateDir } }).length, 0)
})

test('the leaderboard tallies runs, wins, baselines, PRs and the newest delta, then ranks by wins, runs and id', () => {
  const lb = buildLeaderboard(catalog, [
    receipt({ missionId: 'perf-run', brickIds: ['top-fan'], outcome: 'win', prsMerged: 2, delta: 'first', baselineCompared: true }),
    receipt({ missionId: 'perf-run', brickIds: ['top-fan'], outcome: 'fail', prsMerged: 1, delta: 'second' }),
    receipt({ missionId: 'perf-run', outcome: 'neutral', baselineCompared: true }),
    receipt({ missionId: 'lean-cut', brickIds: ['evi-log'], outcome: 'fail', baselineCompared: true }),
  ])
  assert.equal(lb.totalReceipts, 4)
  assert.deepEqual(lb.missions, [
    { id: 'perf-run', kind: 'mission', title: 'M perf-run', runs: 3, wins: 1, neutral: 1, fails: 1, winRate: 0.333, prsMerged: 3, baselineRuns: 2,
      status: 'measured', latestDelta: 'second' },
    { id: 'lean-cut', kind: 'mission', title: 'M lean-cut', runs: 1, wins: 0, neutral: 0, fails: 1, winRate: 0, prsMerged: 0, baselineRuns: 1,
      status: 'measured', latestDelta: null },
  ])
  assert.deepEqual(lb.bricks.map((b) => [b.id, b.wins, b.runs, b.status]), [
    ['top-fan', 1, 2, 'proven'], ['evi-log', 0, 1, 'measured'], ['con-auto-merge-safe-wins', 0, 0, 'untested'], ['con-other', 0, 0, 'untested'],
    ['evi-old', 0, 0, 'untested'], ['gate-no-number-no-theory', 0, 0, 'untested'], ['obj-zed', 0, 0, 'untested'],
  ])
  assert.equal(lb.bricks[0]?.kind, 'brick')
  assert.equal(buildLeaderboard(catalog, [receipt({ missionId: 'perf-run' })]).missions[0]?.status, 'measured')
  assert.equal(buildLeaderboard(catalog, [receipt({ missionId: 'lean-cut', outcome: 'fail' })]).missions[0]?.id, 'lean-cut')
})

const usageInput = {
  missionIds: ['a', '', 'a'], brickIds: ['b', 'b', ''], repo: null as string | null, channel: 'cli' as const, charCount: 12.7,
}

test('usage events are cleaned, appended and read back past torn and foreign lines', () => {
  const stateDir = mkDir()
  assert.deepEqual(readUsage({ stateDir }), [])
  const event = recordUsage(usageInput, { stateDir })
  assert.deepEqual(event, {
    schema: 'siso.prompt-usage/1', timestamp: event.timestamp, missionIds: ['a'], brickIds: ['b'], repo: null, channel: 'cli', charCount: 12,
  })
  const repo = (raw: string) => recordUsage({ ...usageInput, repo: raw, channel: 'mcp', timestamp: 't' }, { stateDir }).repo
  assert.equal(repo('  my\r\n\tapp  '), 'my app')
  assert.equal(repo(' \n '), null)
  assert.equal(repo('r'.repeat(150)), 'r'.repeat(100))
  assert.equal(repo(['ops', '@', 'demo-agency', '.com'].join('')), '[redacted]')
  assert.equal(recordUsage({ ...usageInput, charCount: -4 }, { stateDir }).charCount, 0)
  assert.equal(recordUsage({ ...usageInput, charCount: Number.NaN }, { stateDir }).charCount, 0)
  assert.throws(() => recordUsage({ ...usageInput, channel: 'web' as 'cli' }, { stateDir }), { message: 'invalid channel "web"' })
  const log = usageLogPath(stateDir)
  assert.equal(log, join(stateDir, 'prompt-usage.jsonl'))
  writeFileSync(log, `${readFileSync(log, 'utf8')}\n  \n{"schema":"siso.prompt-usage/1","channel":"web"}\n{"schema":"x","channel":"cli"}\n{"torn`)
  assert.equal(readUsage({ stateDir }).length, 7)
  assert.equal(usageLogPath(undefined, { SISO_PROMPTS_STATE_DIR: '/p', SISO_SPELLS_STATE_DIR: '/s' }), '/p/prompt-usage.jsonl')
  assert.equal(usageLogPath(undefined, { SISO_SPELLS_STATE_DIR: '/s' }), '/s/prompt-usage.jsonl')
  assert.equal(usageLogPath(undefined, {}), join(process.cwd(), '.siso', 'prompt-usage.jsonl'))
})

test('scanHistoryDir counts signals and mission mentions in text files only, skipping build folders and big files', () => {
  const root = mkDir()
  put(join(root, 'a.jsonl'), 'ran Prompts-OS for perf-run')
  put(join(root, 'b.JSON'), '{"action" : "compose"} lean-cut perf-run')
  put(join(root, 'c.md'), 'siso-prompt then more')
  put(join(root, 'd.txt'), 'spell_exec please compose')
  put(join(root, 'e.log'), "action: 'compose'")
  put(join(root, 'f.csv'), 'SISO-PROMPT perf-run only')
  put(join(root, 'g.tsv'), 'quiet perf-run')
  put(join(root, 'h.ts'), 'prompts-os')
  put(join(root, 'empty.md'), '')
  put(join(root, 'huge.md'), `prompts-os ${'x'.repeat(4 * 1024 * 1024)}`)
  for (const skip of ['.git', 'node_modules', '.siso', 'dist', 'build', '__pycache__']) put(join(root, skip, 'x.md'), 'prompts-os')
  put(join(root, '1/2/3/4/5/6/deep.md'), 'prompts-os')
  put(join(root, '1/2/3/4/5/6/7/too-deep.md'), 'prompts-os')
  symlinkSync(join(root, 'gone'), join(root, 'dangling.md'))
  assert.deepEqual(scanHistoryDir(root, catalog), {
    filesScanned: 8, transcriptMatches: 6, bySignal: { promptsOs: 2, sisoPrompt: 1, spellExecCompose: 3 },
    missionMentions: { 'perf-run': 2, 'lean-cut': 1 },
  })
  assert.throws(() => scanHistoryDir(join(root, 'nope'), catalog), { message: `history dir not found: ${join(root, 'nope')}` })
})

test('scanHistoryDir stops at its file cap', () => {
  const root = mkDir()
  mkdirSync(join(root, 'a'))
  for (let i = 0; i < 2001; i++) writeFileSync(join(root, 'a', `${i}.md`), 'x')
  put(join(root, 'b', 'y.md'), 'prompts-os')
  put(join(root, 'z.md'), 'prompts-os')
  assert.equal(scanHistoryDir(root, catalog).filesScanned, 2000)
})

const event = (patch: Partial<PromptUsageEvent>): PromptUsageEvent => ({
  schema: 'siso.prompt-usage/1', timestamp: '2026-01-01', missionIds: [], brickIds: [], repo: null, channel: 'cli', charCount: 0, ...patch,
})

test('buildUsageReport adds up channels, missions, bricks, repos, receipts and history exactly', () => {
  const history = mkDir()
  put(join(history, 'a.md'), 'siso-prompt lean-cut')
  const events = [
    event({ timestamp: '2026-01-02', missionIds: ['perf-run'], brickIds: ['top-fan', 'ghost'], repo: 'zeta', channel: 'mcp', charCount: 10 }),
    event({ timestamp: '2026-01-05', missionIds: ['perf-run', 'gone'], brickIds: ['top-fan'], repo: 'app', charCount: 5 }),
    event({ timestamp: '2026-01-03', missionIds: ['perf-run'], brickIds: ['evi-log'], repo: 'app' }),
    ...Array.from({ length: 9 }, (_, i) => event({ timestamp: `2026-02-0${i + 1}` })),
  ]
  const report = buildUsageReport(catalog, events, [
    receipt({ missionId: 'lean-cut', outcome: 'win', prsMerged: 3, baselineCompared: true, delta: 'faster' }),
    receipt({ outcome: 'fail', prsMerged: 1 }),
    receipt({ outcome: 'fail' }),
  ], { historyDir: history })
  assertGolden('usage-report.json', `${JSON.stringify(report, null, 2)}\n`)
  const empty = buildUsageReport(catalog, [], [])
  assert.equal(empty.history, null)
  assert.equal(empty.coverage.overallWinRate, 0)
  assert.equal(empty.coverage.coverageLabel, '0 of 2 missions')
  assert.deepEqual(empty.missions.map((m) => [m.id, m.spawned]), [['lean-cut', false], ['perf-run', false]])
})

test('buildUsageReport ranks by status, PRs, wins, invocations, history mentions, then id', () => {
  const cat = catalogOf([brick('obj', 'objective')], ['h', 'g', 'f', 'e', 'd', 'c', 'b', 'a'].map((id) => mission(id, ['obj'])))
  const history = mkDir()
  put(join(history, 'x.md'), 'siso-prompt')
  const ranked = buildUsageReport(cat, [event({ missionIds: ['d'] })], [
    receipt({ missionId: 'a', outcome: 'fail' }),
    receipt({ missionId: 'b', baselineCompared: true }),
    receipt({ missionId: 'c', outcome: 'fail', prsMerged: 1 }),
    receipt({ missionId: 'f' }),
  ]).missions.map((m) => m.id)
  assert.deepEqual(ranked, ['b', 'c', 'f', 'a', 'd', 'e', 'g', 'h'])
  const mentioned = mkDir()
  const two = catalogOf([brick('obj', 'objective')], [mission('aa', ['obj']), mission('zz', ['obj'])])
  put(join(mentioned, 'x.md'), 'siso-prompt zz')
  const report = buildUsageReport(two, [], [], { historyDir: mentioned })
  assert.deepEqual(report.missions.map((m) => [m.id, m.spawned, m.historyMentions]), [['zz', true, 1], ['aa', false, 0]])
})

const hubCatalog = catalogOf(catalog.bricks.slice(0, 2), [must(catalog.missions[0], 'catalog.missions[0]'), mission('lean-cut', ['obj-zed'],
  { summary: '</script><b>' })])

test('the Prompts Hub page is exact, standalone and embedded', () => {
  const lb = buildLeaderboard(hubCatalog, [
    receipt({ missionId: 'perf-run', prsMerged: 2, baselineCompared: true, delta: 'd1' }), receipt({ missionId: 'perf-run', outcome: 'fail' }),
    receipt({ missionId: 'lean-cut', prsMerged: 1 }),
  ])
  assertGolden('hub.html', renderPromptsHubHtml(hubCatalog, lb))
  const usage = buildUsageReport(hubCatalog, [event({ missionIds: ['perf-run'], channel: 'mcp' }), event({})], [])
  assertGolden('hub-embedded.html', renderPromptsHubHtml(hubCatalog, lb, { embedded: true, title: 'A <&> "B"', usage }))
  const empty = renderPromptsHubHtml(catalogOf([], []), { missions: [], bricks: [], totalReceipts: 0 })
  assert.ok(empty.includes('<div class="stat-sub">0 receipts · 0% win</div>'))
  assert.ok(empty.includes('style="width:0%"'))
  assert.ok(empty.includes('(0 of 0 missions spawned)'))
  // A mission the leaderboard does not list still renders, as untested.
  assert.ok(renderPromptsHubHtml(hubCatalog, { missions: [], bricks: [], totalReceipts: 0 }).includes('0 proven · 0 measured · 2 untested'))
})
