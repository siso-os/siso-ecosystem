// The siso-prompt command line: filters, text layout, receipts, usage and exit codes, checked against the catalog itself.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { main } from '../bin/siso-prompt.ts'
import { ROOT } from '../src/brand.ts'
import {
  BRICK_SLOTS, buildLeaderboard, composePrompt, loadPromptsCatalog, readReceipts, readUsage, searchPrompts, verifyPromptsCatalog,
} from '../src/prompt-os.ts'
import { capture, tmp } from './rest-capture.ts'

const catalog = loadPromptsCatalog(ROOT)
const run = (...argv: string[]) => capture(() => {
  const log = console.log, error = console.error
  console.log = (...a: unknown[]) => { process.stdout.write(`${a.join(' ')}\n`) }
  console.error = (...a: unknown[]) => { process.stderr.write(`${a.join(' ')}\n`) }
  try { return main(argv) } finally { console.log = log; console.error = error }
})
const json = (...argv: string[]) => JSON.parse(run(...argv, '--json').out)
const fails = (argv: string[], code: number, message: string) => {
  const r = run(...argv)
  assert.deepEqual([r.value, r.out, r.err], [code, '', `siso-prompt: ${message}\n`], argv.join(' '))
}
const missionLine = (m: (typeof catalog.missions)[number]) =>
  `  ${m.id.padEnd(28)} [${m.domain.padEnd(12)}] effort=${m.effort.padEnd(6)} ${m.title}`
const brickLine = (b: (typeof catalog.bricks)[number]) => `  ${b.id.padEnd(28)} [${b.role.padEnd(9)}] ${b.title}`

test('help, schema, self-test and usage errors', () => {
  for (const argv of [[], ['--help'], ['list', '-h']]) {
    const r = run(...argv)
    assert.equal(r.value, 0)
    assert.match(r.out, /^usage: siso-prompt list \[--domain <d>\]/)
    assert.ok(r.out.endsWith('siso-prompt --schema | --self-test\n'))
  }
  assert.deepEqual(JSON.parse(run('--schema').out), {
    schema: 'siso.cast-abi/1', abi: 'siso.cast-abi/1', id: 'siso-prompt', tier: 'T0-cantrip',
    description: 'SISO Prompts OS: search, mashup-compose, verify, track usage & ablation receipts, and render the Prompts Hub.',
    subcommands: ['list', 'search', 'show', 'compose', 'receipt', 'leaderboard', 'usage', 'verify', 'hub'],
    exitCodes: { 0: 'ok', 1: 'verify-or-runtime-fail', 2: 'usage-error' }, tokens: 0, costUsd: 0,
  })
  const self = run('--self-test')
  assert.deepEqual([self.value, JSON.parse(self.out)], [0, {
    schema: 'siso.cast-abi/1', scriptId: 'siso-prompt', ok: true, plantedDefectCaught: true, composedOk: true, conflictResolved: true, verifyOk: true,
    tokens: 0, costUsd: 0,
  }])
  fails(['list', '--domain'], 2, 'missing value for --domain')
  fails(['nope'], 2, 'unknown subcommand "nope"')
  fails(['list', '--kind', 'x'], 2, '--kind must be mission or brick')
  fails(['list', '--role', 'x'], 2, `--role must be one of ${BRICK_SLOTS.join(', ')}`)
  fails(['search'], 2, 'search requires a query string')
  fails(['search', ' '], 2, 'search requires a query string')
  fails(['show'], 2, 'show requires an id')
  fails(['show', 'zzz'], 1, 'unknown id "zzz"')
  fails(['compose', '--effort', 'max'], 2, '--effort must be low, medium, or high')
  fails(['receipt'], 2, 'receipt requires --outcome win|neutral|fail')
  fails(['receipt', '--outcome', 'great'], 2, 'receipt requires --outcome win|neutral|fail')
  for (const prs of ['101', '-1', '1.5', 'x']) fails(['receipt', '--outcome', 'win', `--prs=${prs}`], 2,
    '--prs must be the count of PRs merged (0-100), not a PR number')
  const missing = run('compose', '--mission', 'nonexistent', '--no-log')
  assert.equal(missing.value, 1)
  assert.match(missing.err, /^siso-prompt: .*nonexistent/)
})

test('verify reports counts or findings', () => {
  const rep = verifyPromptsCatalog(ROOT)
  assert.deepEqual(json('verify'), rep)
  const ok = run('verify')
  assert.deepEqual([ok.value, ok.out], [0, `ok: ${rep.missions} missions, ${rep.bricks} bricks across ${rep.domains} domains (0 findings)\n`])
  assert.deepEqual(run('verify', '--root', ROOT).value, 0)
  const empty = tmp()
  assert.equal(run('verify', '--root', empty).value, 1)
})

test('list filters by kind, domain and role and prints both tables', () => {
  const all = run('list')
  assert.equal(all.value, 0)
  assert.equal(all.out, `MISSIONS (${catalog.missions.length}):\n${catalog.missions.map(missionLine).join('\n')}\n\n` +
    `BRICKS (${catalog.bricks.length}):\n${catalog.bricks.map(brickLine).join('\n')}\n`)
  assert.equal(run('list', '--kind', 'brick').out, `BRICKS (${catalog.bricks.length}):\n${catalog.bricks.map(brickLine).join('\n')}\n`)
  assert.equal(run('list', '--kind', 'mission').out, `MISSIONS (${catalog.missions.length}):\n${catalog.missions.map(missionLine).join('\n')}\n`)
  const domain = catalog.missions[0]?.domain ?? ''
  const role = catalog.bricks.find((b) => b.domains.includes(domain))?.role ?? BRICK_SLOTS[0] ?? ''
  const got = json('list', '--domain', domain.toUpperCase(), '--role', role)
  const missions = catalog.missions.filter((m) => m.domain === domain || m.domains.includes(domain))
  const bricks = catalog.bricks.filter((b) => b.domains.includes(domain) && b.role === role)
  assert.ok(missions.length < catalog.missions.length && bricks.length < catalog.bricks.length)
  assert.deepEqual(got, JSON.parse(JSON.stringify({ domains: catalog.domains, missions, bricks })))
  assert.equal(run('list', '--domain', 'no-such-domain').out, '')
})

test('search and show', () => {
  const query = ['slop', 'audit']
  const hits = searchPrompts(catalog, 'slop audit', { limit: 12 })
  assert.deepEqual(json('search', ...query), JSON.parse(JSON.stringify(hits)))
  assert.equal(run('search', ...query).out,
    hits.map((h) => `${h.kind.padEnd(7)} ${h.id.padEnd(28)} [${h.domain.padEnd(12)}] score=${h.score}  ${h.title}`).join('\n') + '\n')
  assert.equal(json('search', ...query, '--limit', '1').length, 1)
  for (const kind of ['mission', 'brick'] as const) assert.ok(json('search', ...query, '--kind', kind).every((h: { kind: string }) => h.kind === kind))
  const domain = hits[0]?.domain ?? ''
  assert.deepEqual(json('search', ...query, '--domain', domain), JSON.parse(JSON.stringify(searchPrompts(catalog, 'slop audit', { domain, limit: 12 }))))
  const role = catalog.bricks.find((b) => b.role)?.role
  assert.deepEqual(json('search', 'audit', '--role', String(role)),
    JSON.parse(JSON.stringify(searchPrompts(catalog, 'audit', { role, limit: 12 }))))
  assert.equal(run('search', 'zzzzqqqq').out, 'no matches\n')
  const mission = catalog.missions[0], brick = catalog.bricks[0]
  assert.deepEqual(json('show', mission?.id ?? ''), JSON.parse(JSON.stringify(mission)))
  assert.deepEqual(JSON.parse(run('show', brick?.id ?? '').out), JSON.parse(JSON.stringify(brick)))
})

test('compose passes every flag through, prints the prompt and logs usage', () => {
  const saved = process.env['SISO_PROMPTS_NO_LOG']
  delete process.env['SISO_PROMPTS_NO_LOG']
  try {
    const state = tmp()
    const [a, b, c] = catalog.bricks.map((x) => x.id)
    const flags = ['--mission', 'theo-slop-audit', '--missions', '', '--bricks', `${a}, ${b}`, '--bricks', String(c), '--drop', String(b),
      '--goal', 'g', '--domain', 'code', '--repo', 'r', '--wall', 'w1', '--wall', 'w,2', '--effort', 'low', '--max-chars', '1500', '--with-world']
    const want = composePrompt(catalog, {
      missions: ['theo-slop-audit'], bricks: [a ?? '', b ?? '', c ?? ''], dropBricks: [b ?? ''], goal: 'g', domain: 'code', repo: 'r',
      walls: ['w1', 'w,2'], effort: 'low', maxChars: 1500, withWorld: true,
    })
    const got = run('compose', ...flags, '--state-dir', state)
    assert.deepEqual([got.value, got.out], [0, want.prompt])
    assert.equal(got.err, `-- ${want.chars} chars (~${want.estimatedTokens} tok), ${want.bricks.length} bricks, sha256=${want.promptSha256.slice(0, 12)}\n`)
    const logged = readUsage({ stateDir: state })
    assert.equal(logged.length, 1)
    assert.deepEqual([logged[0]?.missionIds, logged[0]?.brickIds, logged[0]?.repo, logged[0]?.channel, logged[0]?.charCount],
      [want.sourceMissions, want.bricks.map((x) => x.id), 'r', 'cli', want.chars])
    assert.deepEqual(json('compose', 'free', 'words', '--mission', 'theo-slop-audit', '--no-log', '--state-dir', state),
      JSON.parse(JSON.stringify(composePrompt(catalog, { missions: ['theo-slop-audit'], goal: 'free words' }))))
    process.env['SISO_PROMPTS_NO_LOG'] = '1'
    run('compose', '--mission', 'theo-slop-audit', '--state-dir', state)
    assert.equal(readUsage({ stateDir: state }).length, 1)
    delete process.env['SISO_PROMPTS_NO_LOG']
    const file = join(tmp(), 'f')
    writeFileSync(file, '')
    const blocked = run('compose', '--mission', 'theo-slop-audit', '--state-dir', join(file, 'x'))
    assert.equal(blocked.value, 0)
    assert.match(blocked.err, /^siso: prompt usage not logged: /)
  } finally {
    if (saved !== undefined) process.env['SISO_PROMPTS_NO_LOG'] = saved
  }
})

test('receipts feed the leaderboard and the usage report', () => {
  const state = tmp(), history = tmp()
  const where = ['--state-dir', state, '--history-dir', history]
  const extra = catalog.bricks.find((b) => !catalog.missionById.get('theo-slop-audit')?.bricks.includes(b.id))?.id ?? ''
  const rec = JSON.parse(run('receipt', '--outcome', 'win', '--mission', 'theo-slop-audit', '--bricks', extra, '--repo', 'r', '--prs', '100', '--before', 'b',
    '--after', 'a', '--delta', 'better', '--sha', 'abc', '--baseline', '--state-dir', state).out)
  assert.deepEqual([rec.missionId, rec.brickIds, rec.repo, rec.outcome, rec.prsMerged, rec.metricBefore, rec.metricAfter, rec.delta, rec.promptSha256,
    rec.baselineCompared], ['theo-slop-audit', [...(catalog.missionById.get('theo-slop-audit')?.bricks ?? []), extra], 'r', 'win', 100, 'b', 'a', 'better',
    'abc', true])
  const bare = JSON.parse(run('receipt', '--outcome', 'fail', '--mission', 'unknown-one', '--state-dir', state).out)
  assert.deepEqual([bare.missionId, bare.brickIds, bare.repo, bare.prsMerged, bare.metricBefore, bare.metricAfter, bare.delta, bare.promptSha256,
    bare.baselineCompared], ['unknown-one', [], null, 0, null, null, null, null, false])
  assert.equal(JSON.parse(run('receipt', '--outcome', 'neutral', '--state-dir', state).out).missionId, null)
  run('compose', '--mission', 'theo-slop-audit', '--repo', 'r', '--state-dir', state)

  const lb = buildLeaderboard(catalog, readReceipts({ stateDir: state }))
  assert.deepEqual(json('leaderboard', '--state-dir', state), JSON.parse(JSON.stringify(lb)))
  const row = (x: (typeof lb.missions)[number]) => `  ${x.id.padEnd(28)} ${x.status.padEnd(9)} runs=${String(x.runs).padEnd(3)} win=${Math
    .round(x.winRate * 100)}% prs=${x.prsMerged} ${x.latestDelta ?? ''}`
  assert.equal(run('leaderboard', '--state-dir', state).out, `LEADERBOARD (missions, receipts=3):\n${lb.missions.map(row).join('\n')}\n`)
  assert.equal(run('leaderboard', '--kind', 'brick', '--state-dir', state).out, `LEADERBOARD (bricks, receipts=3):\n${lb.bricks.map(row).join('\n')}\n`)

  const rep = json('usage', ...where)
  const c = rep.coverage
  const text = run('usage', ...where)
  assert.equal(text.value, 0)
  const head = [
    `PROMPTS OS USAGE — coverage ${c.coverageLabel} (proven=${c.provenMissions}, measured=${c.measuredMissions}, untested=${c.untestedMissions})`,
    `  invocations=${rep.totalInvocations} (cli=${rep.byChannel.cli}, mcp=${rep.byChannel.mcp}) · receipts=${c.totalReceipts} · prs=${c
      .totalPrsShipped} · winRate=${Math.round(c.overallWinRate * 100)}%`,
    `  history-scan: ${rep.history.transcriptMatches}/${rep.history.filesScanned} files (prompts-os=${rep.history.bySignal.promptsOs}, siso-prompt=${rep
      .history.bySignal.sisoPrompt}, spell_exec=${rep.history.bySignal.spellExecCompose})`,
    `  repos: ${rep.byRepo.slice(0, 6).map((x: { repo: string; count: number }) => `${x.repo}(${x.count})`).join(', ')}`,
  ]
  const missions = rep.missions.map((m: { id: string; status: string; invocations: number; runs: number; prsMerged: number; winRate: number;
    latestDelta?: string | null }) => `  ${m.id.padEnd(28)} ${m.status.padEnd(9)} inv=${String(m.invocations).padEnd(3)} runs=${String(m.runs)
    .padEnd(3)} prs=${String(m.prsMerged).padEnd(3)} win=${m.runs ? `${Math.round(m.winRate * 100)}%` : '—'.padEnd(3)} ${m.latestDelta ?? ''}`)
  assert.equal(text.out, `${[...head, ...missions].join('\n')}\n`)
  assert.ok(rep.byRepo.length === 1 && rep.totalInvocations === 1)
})

test('hub renders to stdout or a file', () => {
  const state = tmp(), history = tmp()
  const where = ['--state-dir', state, '--history-dir', history]
  const page = run('hub', ...where)
  assert.equal(page.value, 0)
  assert.match(page.out, /<html/)
  const titled = run('hub', ...where, '--title', 'Zed Hub')
  assert.match(titled.out, /Zed Hub/)
  assert.notEqual(run('hub', ...where, '--embedded').out, page.out)
  const out = join(tmp(), 'a/b/hub.html')
  const r = run('hub', ...where, '--out', out)
  assert.equal(existsSync(out), true)
  const html = readFileSync(out, 'utf8')
  assert.deepEqual(JSON.parse(r.out), {
    ok: true, out, bytes: html.length, missions: catalog.missions.length, bricks: catalog.bricks.length, spawnedMissions: 0,
  })
})
