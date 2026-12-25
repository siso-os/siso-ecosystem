// The PR shipper and outcome sync, with a recorded command runner.
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { shipFamiliarPr, syncPrOutcomes, type ShipExec, type ShipPrOptions } from '../src/familiar-ship.ts'
import { verifyScarVaccine } from '../src/familiar-vaccine.ts'
import { loadPrOutcomes, recordPrOutcome } from '../src/familiar-radar.ts'
import { mkTmp } from './helpers.ts'
import { must } from '../src/must.ts'

const tmp = () => mkTmp('siso-ledger-')
const read = (root: string, rel: string) => readFileSync(join(root, rel), 'utf8')
type Call = [string, string[], string]
function runner(fail: Record<string, [number, string, string]> = {}) {
  const calls: Call[] = []
  const exec: ShipExec = (bin, args, cwd) => {
    calls.push([bin, args, cwd])
    const key = `${bin} ${args[0]}${args[0] === 'diff' ? '' : bin === 'gh' ? ` ${args[1]}` : ''}`
    const hit = fail[key]
    if (hit) return { status: hit[0], stdout: hit[1], stderr: hit[2] }
    if (key === 'git diff') return { status: 1, stdout: '', stderr: '' }
    if (key === 'git rev-parse') return { status: 0, stdout: 'abc123def456\n', stderr: '' }
    if (key === 'gh pr create') return { status: 0, stdout: 'see https://example.invalid/pr/7 done\n', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  return { calls, exec }
}

const opts = (o: Partial<ShipPrOptions> = {}): ShipPrOptions => ({
  worktreeDir: tmp(), mainRepoDir: tmp(), runId: 'Run 0123456789AB', objectiveId: 'Ctrl: Fix It!', objectiveTitle: 'T'.repeat(90),
  objectiveCategory: 'Verify Failure', authorVendor: 'openai', judgeVendor: 'anthropic', changedFiles: ['a.ts', 'b.ts'], diffLoc: 12,
  verifyCmd: 'npm test', verifyOutput: `${'o'.repeat(159)}XY`, judgeSummary: 'fine', baseBranch: 'main', ...o,
})

const failed = (kind: 'work' | 'tithe', error: string, branch: string | null = null, commitSha: string | null = null) =>
  ({ ok: false, prUrl: null, branch, commitSha, kind, spendRecorded: false, error })

const branch = 'familiar/ctrl-fix-it-run-012345'

test('the shipper commits, pushes, labels and opens the PR with exact commands, then records spend', () => {
  const r = runner()
  const o = opts({ exec: r.exec })
  const res = shipFamiliarPr(o)
  assert.deepEqual(res, { ok: true, prUrl: 'https://example.invalid/pr/7', branch, commitSha: 'abc123def456', kind: 'work', spendRecorded: true, error: null })
  const title = `fix(familiar): ${'T'.repeat(72)}`
  const body = 'Objective: Ctrl: Fix It! (Verify Failure)\nDiff: 2 file(s), 12 LOC\nVerified: npm test\nRun-Id: Run 0123456789AB'
  const label = (name: string) => ['gh', ['label', 'create', name, '--force', '--description', 'Managed by Familiar autonomous operator']]
  const create = must(r.calls.at(-1), 'r.calls.at(-1)')[1]
  const markdown = must(create[create.indexOf('--body') + 1])
  assert.deepEqual(r.calls.map(([bin, args]) => [bin, args]), [
    ['git', ['checkout', '-B', branch]], ['git', ['add', '--', 'a.ts', 'b.ts']], ['git', ['diff', '--cached', '--quiet']],
    ['git', ['commit', '-m', title, '-m', body]], ['git', ['rev-parse', 'HEAD']], ['git', ['push', '-u', 'origin', branch]],
    label('familiar'), label('cat:verify-failure'),
    ['gh', ['pr', 'create', '--base', 'main', '--head', branch, '--title', title, '--body', markdown, '--label', 'familiar', '--label', 'cat:verify-failure']],
  ])
  assert.ok(r.calls.every((c) => c[2] === o.worktreeDir))
  for (const line of ['(openai)', '(anthropic)', '**approved**', '`oracle-membrane` (0 violations)', '2 file(s), 12 LOC',
    'exit `0`', 'RED probe: `npm test`', `fine (${'o'.repeat(159)}X)`, 'Ctrl: Fix It!', 'Run 0123456789AB']) {
    assert.ok(markdown.includes(line), line)
  }
  assert.ok(markdown.includes(`**Cross-vendor judge:** \`${o.judgeVendor}\` (${o.judgeVendor})`))
  assert.match(markdown, /^### Verification Proof$/m)
  assert.ok(!markdown.includes('XY'))
  const spent = JSON.parse(read(o.mainRepoDir, '.familiar/tithe-ledger.jsonl'))
  assert.deepEqual([spent.cycleId, spent.kind, spent.tokens, spent.selfPrOpened], ['Run 0123456789AB', 'work', 8480, false])
})

test('a tithe PR is prefixed, labelled, drafted and counted as a self PR', () => {
  const r = runner({ 'gh pr create': [0, '', 'https://example.invalid/pr/9'] })
  const o = opts({ exec: r.exec, kind: 'tithe', draft: true, objectiveId: '!!!', extraLabels: ['tithe', 'x'], tokens: 10.6, objectiveCategory: 'c'.repeat(40) })
  const res = shipFamiliarPr(o)
  assert.deepEqual([res.ok, res.kind, res.branch, res.prUrl], [true, 'tithe', 'familiar/tithe-task-run-012345', 'https://example.invalid/pr/9'])
  const create = must(r.calls.at(-1), 'r.calls.at(-1)')[1]
  assert.equal(create[create.indexOf('--title') + 1], `chore(familiar-tithe): ${'T'.repeat(72)}`)
  assert.deepEqual(create.slice(create.indexOf('--body') + 2), ['--label', 'familiar', '--label', 'tithe', '--label', `cat:${'c'.repeat(24)}`, '--label', 'x',
    '--draft'])
  const spent = JSON.parse(read(o.mainRepoDir, '.familiar/tithe-ledger.jsonl'))
  assert.deepEqual([spent.kind, spent.tokens, spent.selfPrOpened], ['tithe', 11, true])
})

test('token spend defaults have a floor and ignore non-positive or non-finite requests', () => {
  for (const [tokens, diffLoc, want] of [[0, 0, 8000], [-5, 1, 8040], [Number.NaN, -200, 4000], [Infinity, 2, 8080], [1, 2, 1]] as const) {
    const o = opts({ exec: runner().exec, tokens, diffLoc })
    shipFamiliarPr(o)
    assert.equal(JSON.parse(read(o.mainRepoDir, '.familiar/tithe-ledger.jsonl')).tokens, want)
  }
})

test('each shipping step failing stops with its exact error', () => {
  const same = tmp()
  assert.deepEqual(shipFamiliarPr(opts({ worktreeDir: same, mainRepoDir: `${same}/.` })),
    failed('work', 'REFUSED: worktreeDir must be an isolated worktree, not mainRepoDir'))
  assert.deepEqual(shipFamiliarPr(opts({ kind: 'tithe', changedFiles: [] })), failed('tithe', 'REFUSED: changedFiles is empty'))
  const report = shipFamiliarPr(opts({ judgeSummary: 'now 10x faster', exec: runner().exec }))
  assert.match(must(report.error, 'report.error'), /^REPORT_REFUSED: bullshit-detector \[unsourced-multiplier\] L\d+: 10x$/)
  const ship = (key: string, hit: [number, string, string]) => shipFamiliarPr(opts({ exec: runner({ [key]: hit }).exec }))
  for (const [out, err, shown] of [['o', ' e ', 'e'], [' o ', ' ', 'o']] as const) {
    assert.deepEqual(ship('git checkout', [1, out, err]), failed('work', `git checkout failed: ${shown}`))
    assert.deepEqual(ship('git add', [1, out, err]), failed('work', `git add failed: ${shown}`, branch))
    assert.deepEqual(ship('git commit', [1, out, err]), failed('work', `git commit failed: ${shown}`, branch))
    assert.deepEqual(ship('git push', [1, out, err]), failed('work', `git push failed: ${shown}`, branch, 'abc123def456'))
    assert.deepEqual(ship('gh pr create', [1, out, err]), failed('work', `gh pr create failed: ${shown}`, branch, 'abc123def456'))
  }
  assert.deepEqual(ship('git diff', [0, '', '']), failed('work', 'NOTHING_TO_COMMIT: no staged diff for changedFiles', branch))
  assert.deepEqual(ship('git rev-parse', [1, 'abc', '']), failed('work', 'git rev-parse HEAD failed', branch))
  assert.deepEqual(ship('git rev-parse', [0, '  ', '']), failed('work', 'git rev-parse HEAD failed', branch))
  assert.deepEqual(ship('gh pr create', [1, 'https://example.invalid/pr/1', '']).error, 'gh pr create failed: https://example.invalid/pr/1')
  assert.deepEqual(ship('gh pr create', [0, 'no url', '']).error, 'gh pr create failed: no url')
})

test('outcome sync records merged and closed PRs once, with a category from label or branch', () => {
  const root = tmp()
  recordPrOutcome(root, { prUrl: 'u-old', category: 'c', dir: '.', outcome: 'merged' })
  const prs = [
    null, 's', { state: 'MERGED' }, { url: ' ', state: 'MERGED' }, { url: 'u-open', state: 'OPEN' }, { url: 'u-nostate', state: 1 },
    { url: ' u-old ', state: 'MERGED' },
    { url: ' u-label ', state: 'merged', labels: [null, 'cat:no', { name: 4 }, { name: 'cat:doc' }], headRefName: 'familiar/tithe-x' },
    { url: 'u-tithe', state: 'CLOSED', labels: 'x', headRefName: 'familiar/tithe-x' },
    { url: 'u-verify', state: 'CLOSED', headRefName: 'familiar/verify-fail-1' },
    { url: 'u-gh', state: 'CLOSED', headRefName: 'familiar/gh-issue-1' },
    { url: 'u-other', state: 'CLOSED', headRefName: 7 },
    { url: 'u-other', state: 'CLOSED' },
  ]
  const calls: unknown[] = []
  const exec: ShipExec = (...a) => { calls.push(a); return { status: 0, stdout: JSON.stringify(prs), stderr: '' } }
  assert.deepEqual(syncPrOutcomes(root, { exec }), { ok: true, added: 5, skipped: 2, total: 6, error: null })
  assert.deepEqual(calls, [['gh', ['pr', 'list', '--label', 'familiar', '--state', 'all', '--limit', '50', '--json', 'url,state,headRefName,labels'], root]])
  assert.deepEqual(loadPrOutcomes(root).slice(1).map((o) => [o.prUrl, o.category, o.dir, o.outcome]), [
    ['u-label', 'doc', '.', 'merged'], ['u-tithe', 'tithe', '.', 'closed'], ['u-verify', 'verify-failure', '.', 'closed'],
    ['u-gh', 'github-issue', '.', 'closed'], ['u-other', 'custom-objective', '.', 'closed'],
  ])
  calls.length = 0
  syncPrOutcomes(root, { exec, limit: 3 })
  assert.equal((calls[0] as [string, string[]])[1][7], '3')
})

test('outcome sync reports a failed list, bad JSON and a non-list', () => {
  const root = tmp()
  recordPrOutcome(root, { prUrl: 'u', category: 'c', dir: '.', outcome: 'merged' })
  const sync = (status: number, stdout: string, stderr = '') => syncPrOutcomes(root, { exec: () => ({ status, stdout, stderr }) })
  const none = { added: 0, skipped: 0, total: 1 }
  assert.deepEqual(sync(1, '', ' boom '), { ok: false, ...none, error: 'boom' })
  assert.deepEqual(sync(1, '', ' '), { ok: false, ...none, error: 'gh pr list failed' })
  const bad = sync(0, '{')
  assert.deepEqual({ ...bad, error: null }, { ok: false, ...none, error: null })
  assert.match(must(bad.error, 'bad.error'), /^invalid JSON: ./)
  for (const out of ['', '{}']) assert.deepEqual(sync(0, out), { ok: true, ...none, error: null })
})

test('the real runner reads large output and reports a missing gh', () => {
  const bin = tmp()
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nprintf '['; head -c 2000000 /dev/zero | tr '\\0' ' '; printf '{"url":"u-big","state":"MERGED"}]'\n`)
  chmodSync(join(bin, 'gh'), 0o755)
  const path = process.env['PATH']
  try {
    process.env['PATH'] = `${bin}:/usr/bin:/bin`
    assert.deepEqual(syncPrOutcomes(tmp()), { ok: true, added: 1, skipped: 0, total: 1, error: null })
    process.env['PATH'] = tmp()
    assert.deepEqual(syncPrOutcomes(tmp()), { ok: false, added: 0, skipped: 0, total: 0, error: 'gh pr list failed' })
  } finally { process.env['PATH'] = path }
})

test('scar vaccines validate flags and apply them to the negative control', () => {
  assert.equal(verifyScarVaccine(null).ok, false)
  const vaccine = { schema: 'siso.scar-vaccine/1', id: 'case', invariant: 'reject unsafe text',
    pattern: 'unsafe', brokenFixture: 'UNSAFE', fixedFixture: 'clean' }
  assert.equal(verifyScarVaccine(vaccine).brokenCaught, false)
  assert.deepEqual(verifyScarVaccine({ ...vaccine, flags: 'i' }), { ok: true, brokenCaught: true, fixedClean: true, errors: [] })
  for (const flags of ['z', 1]) {
    const result = verifyScarVaccine({ ...vaccine, flags })
    assert.equal(result.ok, false)
    assert.match(must(result.errors[0]), /^flags may only use stateless regex flags/)
  }
})
