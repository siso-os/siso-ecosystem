// The radar: ledger, scoring and each signal, asserted field by field.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { effortTenths, type ProbeExec } from '../src/familiar-probes.ts'
import { loadPrOutcomes, mergeProbability, recordPrOutcome, scanObjectives } from '../src/familiar-radar.ts'
import { allocateDisjointScratch, runPreflight } from '../src/familiar-preflight.ts'
import { defaultFamiliarPolicy } from '../src/familiar-policy.ts'
import { mkTmp } from './helpers.ts'
import { must } from '../src/must.ts'

const put = (root: string, rel: string, text: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text) }
const tree = (files: Record<string, string> = {}) => {
  const root = mkTmp('siso-radar-')
  for (const [rel, text] of Object.entries(files)) put(root, rel, text)
  return root
}

type Loose = ReturnType<typeof JSON.parse>
const unscored = (c: ReturnType<typeof scanObjectives>['candidates'][number]): Loose => Object.fromEntries(Object.entries(c).filter(
  ([k]) => k !== 'mergeProb' && k !== 'emv'))
const policy = (o: Parameters<typeof defaultFamiliarPolicy>[0] = {}) => defaultFamiliarPolicy({ verifyCmds: ['make check'], ...o })
const quiet = { runVerifyProbe: false, includeGhIssues: false }
const git = (root: string, ...args: string[]) => {
  const r = spawnSync('git', ['-C', root, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.trim()
}

const commit = (root: string, message: string, files: Record<string, string>) => {
  for (const [rel, text] of Object.entries(files)) put(root, rel, text)
  git(root, 'add', '.')
  git(root, 'commit', '-qm', message)
  return git(root, 'rev-parse', 'HEAD').slice(0, 8)
}

test('the outcome ledger keeps only complete rows and records trimmed ones', () => {
  const row = { ts: 'T', prUrl: 'u', category: 'c', dir: 'd', outcome: 'merged' }
  const bad = [{ ...row, category: 1 }, { ...row, dir: 1 }, { ...row, outcome: 'open' }, { ...row, prUrl: 1 }]
  const root = tree({ '.familiar/pr-outcomes.jsonl': ['', 'junk', ...[...bad, row, { ...row, ts: 5, outcome: 'closed' }].map((r) => JSON.stringify(r))].join(
    '\n') })
  assert.deepEqual(loadPrOutcomes(root), [row, { ...row, ts: '', outcome: 'closed' }])
  assert.deepEqual(loadPrOutcomes(tree()), [])
  const fresh = tree()
  const now = new Date('2026-03-04T05:06:07.890Z')
  const saved = recordPrOutcome(fresh, { prUrl: ' u ', category: ' c ', dir: ' ', outcome: 'closed', now })
  assert.deepEqual(saved, { ts: '2026-03-04T05:06:07Z', prUrl: 'u', category: 'c', dir: '.', outcome: 'closed' })
  assert.equal(recordPrOutcome(fresh, { prUrl: 'v', category: 'c', dir: ' src ', outcome: 'merged', now }).dir, 'src')
  assert.equal(readFileSync(join(fresh, '.familiar/pr-outcomes.jsonl'), 'utf8').split('\n')[0], JSON.stringify(saved))
  assert.deepEqual(loadPrOutcomes(fresh).length, 2)
  assert.throws(() => recordPrOutcome(fresh, { ...saved, outcome: 'open' as never }), { message: 'outcome must be merged | closed' })
  const linked = tree({ 'real/x': '' })
  symlinkSync(join(linked, 'real'), join(linked, '.familiar'))
  assert.throws(() => recordPrOutcome(linked, saved), { message: 'invalid .familiar directory (symlink refused)' })
  const odd = tree()
  mkdirSync(join(odd, '.familiar/pr-outcomes.jsonl'), { recursive: true })
  assert.throws(() => recordPrOutcome(odd, saved), { message: 'invalid pr-outcomes ledger path' })
})

test('merge probability is a skeptical posterior weighted by directory', () => {
  const o = (category: string, dir: string, outcome: 'merged' | 'closed') => ({ ts: '', prUrl: '', category, dir, outcome })
  assert.equal(mergeProbability([], 'c', 'd'), 0.333)
  assert.equal(mergeProbability([o('c', 'd', 'merged')], 'c', 'd'), 0.5)
  assert.equal(mergeProbability([o('c', 'e', 'merged')], 'c', 'd'), 0.429)
  assert.equal(mergeProbability([o('c', 'd', 'closed'), o('z', 'd', 'merged')], 'c', 'd'), 0.25)
})

test('an empty repo quiet-settles, a bad minEmv is refused, and the threshold is inclusive', () => {
  const root = tree()
  assert.deepEqual(scanObjectives(root, policy(), quiet), {
    status: 'quiet-settle', objective: null, candidates: [], quietReason: 'no deterministic defects or objectives found; quiet-settling at $0',
  })
  for (const minEmv of [-1, Number.NaN]) assert.throws(() => scanObjectives(root, policy(), { ...quiet, minEmv }), { message: `invalid minEmv: ${minEmv}` })
  assert.throws(() => scanObjectives(root, policy({ minEmv: 'x' as never }), quiet), { message: 'invalid minEmv: x' })
  assert.equal(scanObjectives(root, policy(), { ...quiet, minEmv: 0 }).status, 'quiet-settle')
})

test('custom objectives are scored, ordered by EMV then id, and gated by minEmv', () => {
  const rows = [
    { id: ' b ', title: ' B ', redCmd: ' go ', dir: ' src ', files: ['f', 2], impact: 500, estCost: 0 },
    { id: 'z', title: 'Z', redCmd: 'r', impact: '1', estCost: '1', dir: ' ', files: 'f' },
    { id: 'a', title: 'A', redCmd: 'r' }, { id: 'low', title: 'Low', redCmd: 'r', impact: 0, estCost: 500 },
    { id: '', title: 't', redCmd: 'r' }, { id: 1, title: 't', redCmd: 'r' }, { id: 'i', title: ' ', redCmd: 'r' }, { id: 'j', title: 1, redCmd: 'r' },
    { id: 'k', title: 't', redCmd: ' ' }, { id: 'l', title: 't', redCmd: 1 }, { id: 'm', title: 't', redCmd: 'a\nb' }, null,
  ]
  const root = tree({ '.familiar/objectives.json': JSON.stringify(rows) })
  const res = scanObjectives(root, policy(), quiet)
  const base = { category: 'custom-objective', dir: '.', files: [], redCmd: 'r', impact: 6, estCost: 3, reviewPenalty: 1.2, mergeProb: 0.333,
    evidence: 'custom objective from .familiar/objectives.json' }
  const b = { ...base, id: 'b', title: 'B', redCmd: 'go', dir: 'src', files: ['f'], impact: 100, estCost: effortTenths(1), emv: 277.5 }
  assert.deepEqual(res, {
    status: 'selected', objective: b, quietReason: null,
    candidates: [b, { ...base, id: 'a', title: 'A', emv: 0.555 }, { ...base, id: 'z', title: 'Z', emv: 0.555 },
      { ...base, id: 'low', title: 'Low', impact: 0.1, estCost: 100, emv: 0 }],
  })
  assert.equal(scanObjectives(root, policy(), { ...quiet, minEmv: 277.5 }).status, 'selected')
  const settled = scanObjectives(root, policy(), { ...quiet, minEmv: 278 })
  assert.deepEqual([settled.status, settled.objective, settled.quietReason],
    ['quiet-settle', null, 'top candidate "b" EMV 277.5 < minEmv 278 (mergeProb=0.333); quiet-settling at $0'])
  for (const text of ['{', '{"id":"a"}']) assert.deepEqual(scanObjectives(tree({ '.familiar/objectives.json': text }), policy(), quiet).candidates, [])
  const linked = tree({ 'real': JSON.stringify(rows), '.familiar/keep': '' })
  symlinkSync(join(linked, 'real'), join(linked, '.familiar/objectives.json'))
  assert.deepEqual(scanObjectives(linked, policy(), quiet).candidates, [])
})

test('the verify and issue probes run unless switched off', () => {
  const exec: ProbeExec = (bin) => bin === 'gh' ? { status: 0, stdout: '[{"number":2,"title":"t"}]', stderr: '' } : { status: 1, stdout: '', stderr: '' }
  const ids = (opts: Record<string, unknown>) => scanObjectives(tree(), policy(), { probeExec: exec, ...opts }).candidates.map((c) => c.id).toSorted()
  assert.deepEqual(ids({}), ['gh-issue-2', 'verify-fail-1'])
  assert.deepEqual(ids({ runVerifyProbe: false }), ['gh-issue-2'])
  assert.deepEqual(ids({ includeGhIssues: false }), ['verify-fail-1'])
})

test('headroom pressure becomes a deflate objective; boot files near the cap an ablation one', () => {
  const headroom = { maxRepoBytes: 1_000_000, maxFileBytes: 1000, bootMaxBytes: 1000, skillMaxLines: 120, warnPct: 80, failPct: 95 }
  const p = policy({ headroom })
  const found = (files: Record<string, string>, category: string) =>
    scanObjectives(tree(files), p, quiet).candidates.filter((c) => c.category === category).map(unscored)
  const warn = found({ 'src/big.ts': 'a'.repeat(900) }, 'headroom-deflate')
  assert.equal(warn.length, 1)
  assert.match(must(warn[0], 'warn[0]').redCmd, /^node .*bin\/siso-familiar\.ts'? preflight \. --allow-local-head --json$/)
  assert.deepEqual({ ...must(warn[0], 'warn[0]'), redCmd: undefined }, {
    redCmd: undefined,
    id: `deflate-${must(warn[0], 'warn[0]').id.slice(8)}`, category: 'headroom-deflate',
      title: `Deflate ${must(warn[0], 'warn[0]').id.slice(8)} (90% of cap: src/big.ts)`,
    dir: 'src', files: ['src/big.ts'], impact: 6, estCost: 2, reviewPenalty: 1.2, evidence: `${must(warn[0], 'warn[0]').id.slice(8)}=900/1000 (90%)`,
  })
  assert.equal(must(found({ 'big.ts': 'a'.repeat(990) }, 'headroom-deflate')[0]).impact, 10)
  assert.equal(must(found({ 'big.ts': 'a'.repeat(990) }, 'headroom-deflate')[0]).dir, '.')
  assert.deepEqual(found({ 'src/small.ts': 'a' }, 'headroom-deflate'), [])

  assert.deepEqual(found({ 'docs/AGENTS.md': 'a'.repeat(750) }, 'boot-ablation'), [{
    id: 'ablate-docs-agents-md', category: 'boot-ablation', title: 'Subtractive ablation on docs/AGENTS.md (750B / 1000B cap)', dir: 'docs',
    files: ['docs/AGENTS.md'], redCmd: 'make check', impact: 5, estCost: 2, reviewPenalty: 1.2,
    evidence: 'docs/AGENTS.md uses 75% of Turn-0 boot budget',
  }])
  assert.equal(must(found({ 'CLAUDE.md': 'a'.repeat(800) }, 'boot-ablation')[0]).dir, '.')
  assert.equal(must(found({ 'AGENTS.local.md': 'a'.repeat(800) }, 'boot-ablation')[0]).id, 'ablate-agents-local-md')
  assert.deepEqual(found({ 'AGENTS.md': 'a'.repeat(749), 'MYCLAUDE.md': 'a'.repeat(900), 'CLAUDE.md.bak': 'a'.repeat(900) }, 'boot-ablation'), [])
})

test('doc findings become clean-up objectives only for README and the doc folders', () => {
  const slop = 'It is 10x faster.\n\nIt is 20x faster.\n\nIt is 30x faster.\n\nIt is 40x faster.\n'
  const files = { 'README.md': slop, 'docs/a/B c.md': slop, 'skills/s.md': slop, 'spells/s.md': slop, 'packets/p.md': slop,
    'other/x.md': slop, 'docs/x.txt': slop, 'sub/README.md': slop, 'docs/clean.md': 'Plain words.\n' }
  const found = scanObjectives(tree(files), policy(), quiet).candidates.filter((c) => c.category === 'doc-bullshit')
  assert.deepEqual(found.map((c) => c.id).toSorted(), ['bs-docs-a-b-c-md', 'bs-packets-p-md', 'bs-readme-md', 'bs-skills-s-md', 'bs-spells-s-md'])
  const { redCmd, evidence, ...c } = unscored(must(found.find((x) => x.id === 'bs-docs-a-b-c-md')))
  assert.deepEqual(c, { id: 'bs-docs-a-b-c-md', category: 'doc-bullshit', title: 'Clean 4 bullshit-detector finding(s) in docs/a/B c.md',
    dir: 'docs/a', files: ['docs/a/B c.md'], impact: 4, estCost: effortTenths(15), reviewPenalty: 1.4 })
  assert.match(redCmd, /bin\/siso-bullshit-detector\.ts'? 'docs\/a\/B c\.md'$/)
  assert.match(evidence, /^L1:unsourced-multiplier:10x[^;]*; L3:unsourced-multiplier:20x[^;]*; L5:unsourced-multiplier:30x[^;]*$/)
  assert.equal(must(found.find((x) => x.id === 'bs-readme-md')).dir, '.')
})

test('a recent untested fix asks for a regression test, or a vaccine when tests are not allowed', () => {
  const root = tree()
  git(root, 'init', '-q', '-b', 'main')
  const code = Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`src/m/f${i}.ts`, `${i}`]))
  const subject = `fix: ${'s'.repeat(80)}`
  const sha = commit(root, subject, { ...code, 'notes.md': 'x' })
  commit(root, 'fix: tested', { 'src/t.ts': '1', 'test/t.ts': '1' })
  commit(root, 'fix: spec only', { 'lib/a.spec.ts': '1' })
  commit(root, 'fix: tests dir', { 'app/a.ts': '1', 'app/tests/a.ts': '1' })
  commit(root, 'fix: dot test', { 'bin/a.ts': '1', 'x.test.js': '1' })
  commit(root, 'fix: docs only', { 'docs.txt': '1' })
  commit(root, 'feat: nothing', { 'src/feat.ts': '1' })
  const scar = (p = policy()) => scanObjectives(root, p, quiet).candidates.filter((c) => c.category === 'unvaccinated-fix').map(unscored)
  const all = [1, 2, 3, 4, 5].map((i) => `src/m/f${i}.ts`)
  const base = { id: `scar-${sha}`, category: 'unvaccinated-fix', dir: 'src/m', impact: 7, estCost: 3, reviewPenalty: 1.25,
    evidence: `commit ${sha} modified ${all.join(', ')} with 0 test files` }
  assert.deepEqual(scar(), [{ ...base, title: `Add regression test (or ScarVaccine) for fix ${sha}: ${subject.slice(0, 60)}`,
    files: all.slice(0, 4), redCmd: 'make check' }])
  assert.equal(must(scar(policy({ verifyCmds: [] }))[0]).redCmd, 'npm test')
  const vaccine = `vaccines/drafts/scar-${sha}.json`
  const [draft, ...none] = scar(policy({ allowNewTests: false }))
  assert.deepEqual(none, [])
  const { redCmd, ...d } = must(draft, 'draft')
  assert.deepEqual(d, { ...base, title: `Draft ScarVaccine ${vaccine} for fix ${sha}: ${subject.slice(0, 64)}`, files: [vaccine, ...all.slice(0, 4)] })
  assert.match(redCmd, new RegExp(`bin/siso-familiar\\.ts'? vaccine-check '?${vaccine}'? --json$`))
  put(root, vaccine, '{}')
  assert.deepEqual(scar(), [])
})

test('the lookback window limits which fixes are considered', () => {
  const root = tree()
  git(root, 'init', '-q', '-b', 'main')
  put(root, 'src/old.ts', '1')
  git(root, 'add', '.')
  const past = new Date(Date.now() - 30 * 86_400_000).toISOString()
  const r = spawnSync('git', ['-C', root, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-qm', 'fix: old'],
    { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: past, GIT_AUTHOR_DATE: past } })
  assert.equal(r.status, 0, r.stderr)
  const n = (opts: Record<string, unknown>) => scanObjectives(root, policy(), { ...quiet, ...opts }).candidates.length
  assert.equal(n({}), 0)
  assert.equal(n({ lookbackDays: 60 }), 1)
})

test('preflight checks HEAD, lane usage and the configured file and skill budgets independently', () => {
  const root = tree()
  assert.deepEqual(runPreflight(root, policy()).blockers, ['NOT_A_GIT_REPO: could not resolve HEAD'])
  git(root, 'init', '-q', '-b', 'main')
  commit(root, 'docs', { 'notes.md': 'one\ntwo\nthree\n', 'SKILL.md': 'one\n' })
  const p = policy({ headroom: { ...policy().headroom, maxFileBytes: 14, skillMaxLines: 3 } })
  const check = (laneUsedPct: number) => runPreflight(root, p, { allowLocalHead: true, laneUsedPct })
  const report = check(0)
  assert.deepEqual(report.blockers, ['HEADROOM_FAIL: max-file-bytes at 100% (14/14 in notes.md) >= 95%'])
  assert.equal(report.headroom.find((m) => m.name === 'skill-lines')?.target, 'SKILL.md')
  assert.match(must(check(p.lanes.author.maxPercent).blockers[0]), /^LANE_CAP_REACHED:/)
  assert.match(must(check(101).blockers[0]), /^INVALID_LANE_USAGE:/)
})

test('scratch allocation requires safe run and worker names', () => {
  const base = tree()
  assert.deepEqual(allocateDisjointScratch(base, 'run-1', 'w_1'), { ok: true, dir: join(base, 'run-1', 'w_1') })
  for (const unsafe of ['.', '..', '../bad']) {
    assert.equal(allocateDisjointScratch(base, unsafe, 'w').ok, false)
    assert.equal(allocateDisjointScratch(base, 'run-1', unsafe).ok, false)
  }
})

test('radar ranks otherwise equal objectives by local merge history', () => {
  const rows = ['app', 'lib'].map((dir) => ({ id: dir, dir, title: 'Fix', redCmd: 'check' }))
  const root = tree({ '.familiar/objectives.json': JSON.stringify(rows) })
  recordPrOutcome(root, { category: 'custom-objective', dir: 'lib', outcome: 'merged', prUrl: 'pr-1' })
  const { candidates } = scanObjectives(root, policy(), quiet)
  assert.deepEqual(candidates.map((c) => [c.dir, c.mergeProb]), [['lib', 0.5], ['app', 0.429]])
})

test('a non-finite score cannot become a selected objective', (t) => {
  const root = tree({ '.familiar/objectives.json': JSON.stringify([{ id: 'a', title: 'Fix', redCmd: 'check' }]) })
  assert.equal(scanObjectives(root, policy(), quiet).status, 'selected')
  // All input numbers are clamped, so inject a numeric fault during scoring.
  t.mock.method(Math, 'round', () => Number.NaN)
  const result = scanObjectives(root, policy(), quiet)
  assert.equal(result.status, 'quiet-settle')
  assert.deepEqual(result.candidates, [])
})
