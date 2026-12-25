// test/prompts-v2-library.test.ts — Prompts OS v2 library: every mission composes clean, stays under the
// prompt-tax cap, passes anti-slop and public-repo privacy scans, and is reachable through the CLI.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/brand.ts'
import { scanText } from '../src/bullshit-detector.ts'
import { scanForLeaks } from '../src/leak.ts'
import { BRICK_SLOTS, composePrompt, loadPromptsCatalog, searchPrompts, verifyPromptsCatalog } from '../src/prompt-os.ts'
import { asRecord, parseJson, records } from '../src/parse-json.ts'
import { mkTmp } from './helpers.ts'

const CLI = join(import.meta.dirname, '../bin', 'siso-prompt.ts')
// compose records usage; keep it out of whichever directory the tests are run from
process.env['SISO_PROMPTS_STATE_DIR'] = mkTmp('siso-prompts-v2-usage-')
const runCli = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })
const PROMPTS_DIR = join(ROOT, 'prompts')
const DEFAULT_CAP = 3600

const V2_MISSIONS = [
  'siso-security-red-team', 'siso-db-migration-proof', 'theo-frontend-perf-vitals', 'siso-context-diet-audit',
  'siso-pr-review-council', 'theo-api-resilience-audit', 'hormozi-activation-friction-kill', 'siso-failure-mode-drill',
  'theo-dep-bloat-purge', 'siso-docs-truth-audit', 'siso-scar-to-rule-lock', 'siso-architecture-kill-test',
]

// Private names that must never reach this public repo, stored only as salted sha256 so the test itself leaks nothing.
const PRIVATE_NAME_HASHES = {
  salt: 'siso-prompts-v2-privacy/',
  hashes: new Set([
    '7b7eb95badfc063be07076c61023da371bbd98ab743dcd6b0fe027f63ebbe235',
    '35cd1cb09ecd03448aa705f6bf85fbe5ff177887aa48165e3426f9b58547b36c',
    '2904ada2ce1dd56f2afbca74c337c8f8e3181cbfdb9a0f6ccd706b77822282fe',
    '12a6e491cc8741b52fae0801c8a0a76e4a85f832b71d57a9f7368f355f9ffdb5',
    'b08be78d0d56abcfd02bea0af5abdbaafdecd5d329ead391f5ceab13586c44bf',
    '4e79c697fac25d1e54b3f34e54ff5f17a3351b7f96e7e84c7dc42b7264636e33',
  ]),
}
const LOCAL_PATH_RE = /(?:\/Users\/[A-Za-z]|\/home\/[a-z]|[A-Za-z]:\\\\Users|SISO_Workspace)/

const v2PackFiles = (sub: 'bricks' | 'missions') =>
  readdirSync(join(PROMPTS_DIR, sub)).filter((f) => f.endsWith('-v2.json')).map((f) => join(PROMPTS_DIR, sub, f))

test('v2 library ships 28+ missions and 50+ bricks with zero verify findings', () => {
  const rep = verifyPromptsCatalog(ROOT)
  assert.deepEqual(rep.findings, [])
  assert.ok(rep.missions >= 28, `missions ${rep.missions}`)
  assert.ok(rep.bricks >= 50, `bricks ${rep.bricks}`)
  const cat = loadPromptsCatalog(ROOT)
  for (const id of V2_MISSIONS) assert.ok(cat.missionById.has(id), `missing v2 mission ${id}`)
  const v2Bricks = v2PackFiles('bricks').flatMap((f) => records(asRecord(parseJson(readFileSync(f, 'utf8')))['bricks']))
  assert.ok(v2Bricks.length >= 14, `v2 bricks ${v2Bricks.length}`)
  for (const slot of BRICK_SLOTS) assert.ok(v2Bricks.some((b) => b['role'] === slot), `v2 adds no ${slot} brick`)
})

test('every mission composes alone with zero conflicts, under the prompt-tax cap, with zero slop', () => {
  const cat = loadPromptsCatalog(ROOT)
  assert.ok(cat.missions.length >= 28)
  for (const m of cat.missions) {
    const p = composePrompt(cat, { missions: [m.id] })
    assert.deepEqual(p.conflictsResolved, [], `${m.id} has internal brick conflicts`)
    assert.equal(p.truncated, false, `${m.id} truncated`)
    assert.ok(p.chars <= DEFAULT_CAP, `${m.id} ${p.chars} chars`)
    assert.equal(p.antiSlopFindings, 0, `${m.id} slop`)
    assert.deepEqual(scanText(p.prompt, m.id), [], `${m.id} detector findings`)
    assert.deepEqual(p.bricks.map((b) => b.id), [...m.bricks], `${m.id} lost a brick during compose`)
    const slots = new Set(p.bricks.map((b) => b.role))
    assert.ok(slots.has('objective') && slots.has('contract'), `${m.id} needs objective + contract`)
    assert.match(p.prompt, new RegExp(m.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  }
})

test('mission and brick ids are unique and no mission repeats a brick', () => {
  const cat = loadPromptsCatalog(ROOT)
  assert.equal(new Set(cat.missions.map((m) => m.id)).size, cat.missions.length)
  assert.equal(new Set(cat.bricks.map((b) => b.id)).size, cat.bricks.length)
  for (const m of cat.missions) assert.equal(new Set(m.bricks).size, m.bricks.length, `${m.id} repeats a brick`)
})

test('the whole prompts/ tree and every composed prompt pass public-repo privacy and leak scans', () => {
  const files = ['bricks', 'missions'].flatMap((sub) =>
    readdirSync(join(PROMPTS_DIR, sub)).filter((f) => f.endsWith('.json')).map((f) => join(PROMPTS_DIR, sub, f)))
  for (const f of files) {
    const text = readFileSync(f, 'utf8')
    assert.deepEqual(scanForLeaks(text, { creatorHashes: [PRIVATE_NAME_HASHES] }), [], `${f} leaks`)
    assert.doesNotMatch(text, LOCAL_PATH_RE, `${f} holds a local path`)
  }
  const cat = loadPromptsCatalog(ROOT)
  for (const m of cat.missions) {
    const p = composePrompt(cat, { missions: [m.id] })
    assert.deepEqual(scanForLeaks(p.prompt, { creatorHashes: [PRIVATE_NAME_HASHES] }), [], `${m.id} composed leak`)
    assert.doesNotMatch(p.prompt, LOCAL_PATH_RE)
    if (m.sourceUrl) assert.match(m.sourceUrl, /^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(?:\/\S*)?$/, `${m.id} sourceUrl`)
  }
})

test('the private-name hash scan actually catches a planted name (not vacuous)', () => {
  const planted = ['Notes for', ['Er', 'ic'].join(''), 'about rollout'].join(' ')
  const hits = scanForLeaks(planted, { creatorHashes: [PRIVATE_NAME_HASHES] })
  assert.ok(hits.some((h) => h.rule === 'creator-hash'))
  assert.match('see /Users/someone/repo', LOCAL_PATH_RE)
})

test('v2 mashups compose cleanly and contract conflicts resolve deterministically', () => {
  const cat = loadPromptsCatalog(ROOT)
  const mash = composePrompt(cat, { missions: ['siso-security-red-team', 'siso-pr-review-council'], repo: 'demo-app', walls: ['DEV only'], maxChars: 6000 })
  assert.equal(mash.truncated, false)
  assert.equal(mash.antiSlopFindings, 0)
  // Later mission's report-only contract beats the earlier single-PR contract.
  assert.ok(mash.conflictsResolved.some((c) => c.kept === 'con-report-only-audit' && c.dropped === 'con-single-pr-receipt'))
  const kill = composePrompt(cat, { missions: ['theo-dep-bloat-purge', 'siso-architecture-kill-test'], maxChars: 6000 })
  assert.ok(kill.conflictsResolved.some((c) => c.kept === 'con-kill-or-keep-verdict' && c.dropped === 'con-auto-merge-safe-wins'))
})

test('each v2 mission is the top search hit for its own topic', () => {
  const cat = loadPromptsCatalog(ROOT)
  const cases: Array<[string, string]> = [
    ['authorization red team', 'siso-security-red-team'],
    ['zero downtime db migration rollback', 'siso-db-migration-proof'],
    ['web vitals frontend network', 'theo-frontend-perf-vitals'],
    ['context diet agent instructions', 'siso-context-diet-audit'],
    ['pr review council', 'siso-pr-review-council'],
    ['api resilience timeouts retries', 'theo-api-resilience-audit'],
    ['activation onboarding friction', 'hormozi-activation-friction-kill'],
    ['failure mode drill', 'siso-failure-mode-drill'],
    ['dependency bloat purge', 'theo-dep-bloat-purge'],
    ['docs truth readme', 'siso-docs-truth-audit'],
    ['scar rule repeated failure', 'siso-scar-to-rule-lock'],
    ['architecture kill test assumptions', 'siso-architecture-kill-test'],
  ]
  for (const [q, want] of cases) assert.equal(searchPrompts(cat, q, { kind: 'mission', limit: 1 })[0]?.id, want, q)
})

test('siso-prompt CLI search and compose reach every v2 mission', () => {
  for (const id of V2_MISSIONS) {
    const s = runCli(['search', id.replace(/-/g, ' '), '--kind', 'mission', '--limit', '3', '--json'])
    assert.equal(s.status, 0, s.stderr)
    assert.ok(records(parseJson(s.stdout)).some((h) => h['id'] === id), `search miss ${id}`)
    const c = runCli(['compose', '--mission', id, '--repo', 'demo-app', '--json'])
    assert.equal(c.status, 0, c.stderr)
    const out = asRecord(parseJson(c.stdout))
    assert.deepEqual(out['sourceMissions'], [id])
    assert.equal(out['truncated'], false)
    assert.equal(out['antiSlopFindings'], 0)
    assert.match(String(out['prompt']), /demo-app/)
  }
  const v = runCli(['verify', '--json'])
  assert.equal(v.status, 0, v.stdout + v.stderr)
})
