import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  checkTitheBudget,
  defaultFamiliarPolicy,
  loadPrOutcomes,
  probeControlObjectives,
  probeGithubIssues,
  probeVerifyFailures,
  renderFamiliarWorkflow,
  scanObjectives,
  shipFamiliarPr,
  snapshotOracles,
  syncPrOutcomes,
  verifyOracleMembrane,
  type ShipExec,
} from '../src/familiar.ts'
import { initTempGitRepo } from './familiar-policy.test.ts'
import { mkTmp } from './helpers.ts'
import { must } from '../src/must.ts'

test('oracle monotonicity: existing tests stay immutable, valid new regression tests pass, weak/skipped/hard-frozen new files fail', () => {
  const repo = initTempGitRepo()
  const snap = snapshotOracles(repo)

  // Valid new regression test with real assert passes when allowNewTests !== false
  writeFileSync(join(repo, 'test/regression-fix.test.ts'),
    'import test from "node:test"\nimport assert from "node:assert/strict"\ntest("fix", () => { assert.equal(1 + 1, 2) })\n')
  const ok = verifyOracleMembrane(repo, snap, ['test/regression-fix.test.ts'])
  assert.equal(ok.ok, true, JSON.stringify(ok.violations))
  assert.deepEqual(ok.acceptedNewTests, ['test/regression-fix.test.ts'])

  // allowNewTests: false rejects even valid new test files
  assert.equal(verifyOracleMembrane(repo, snap, ['test/regression-fix.test.ts'], snap.frozenPatterns, { allowNewTests: false }).ok, false)

  // New test with no assertion fails closed
  writeFileSync(join(repo, 'test/empty.test.ts'), 'import test from "node:test"\ntest("noop", () => { console.log("hi") })\n')
  assert.match(verifyOracleMembrane(repo, snap, ['test/empty.test.ts']).violations.map((v) => v.detail).join('\n'), /assert\/expect/)

  // New test with .skip() fails closed
  writeFileSync(join(repo, 'test/empty.test.ts'),
    'import test from "node:test"\nimport assert from "node:assert/strict"\ntest.skip("x", () => { assert.equal(1, 1) })\n')
  assert.match(verifyOracleMembrane(repo, snap, ['test/empty.test.ts']).violations.map((v) => v.detail).join('\n'), /\.skip/)

  // Hard-frozen new workflow file STILL fails closed
  mkdirSync(join(repo, '.github/workflows'), { recursive: true })
  writeFileSync(join(repo, '.github/workflows/evil.yml'), 'name: evil\n')
  const wfCheck = verifyOracleMembrane(repo, snap, ['.github/workflows/evil.yml'])
  assert.equal(wfCheck.ok, false)
  assert.ok(wfCheck.violations.some((v) => v.code === 'SELF_GUARD_TAMPER' && v.path === '.github/workflows/evil.yml'))
})

test('real engineering probes surface verify failures, GitHub issues, control-objectives, and open beads', () => {
  const repo = initTempGitRepo()
  const policy = defaultFamiliarPolicy({
    verifyCmds: [`${process.execPath} -e "console.error('AssertionError in src/app.ts'); process.exit(1)"`],
  })

  const vCands = probeVerifyFailures(repo, policy)
  assert.equal(vCands.length, 1)
  assert.equal(must(vCands[0]).category, 'verify-failure')
  assert.ok(must(vCands[0]).files.includes('src/app.ts'))

  const ghCands = probeGithubIssues(repo, policy, {
    exec: () => ({
      status: 0,
      stdout: JSON.stringify([{ number: 42, title: 'Fix null pointer in parser', body: 'See src/parser.ts for stack trace' }]),
      stderr: '',
    }),
  })
  assert.equal(ghCands.length, 1)
  assert.equal(must(ghCands[0]).id, 'gh-issue-42')
  assert.ok(must(ghCands[0]).files.includes('src/parser.ts'))

  mkdirSync(join(repo, '.siso'), { recursive: true })
  writeFileSync(join(repo, '.siso/control-objectives.json'), JSON.stringify([
    { id: 'c1', title: 'Tighten cache invalidation', files: ['src/cache.ts'], impact: 9 },
    { id: 'c2', title: 'Already done', status: 'done' },
  ]))
  mkdirSync(join(repo, '.beads'), { recursive: true })
  writeFileSync(join(repo, '.beads/issues.jsonl'), [
    JSON.stringify({ id: 'BD-1', title: 'Fix retry jitter', status: 'open', priority: 1, labels: ['familiar'] }),
    JSON.stringify({ id: 'BD-2', title: 'Closed item', status: 'closed', priority: 0, labels: ['familiar'] }),
  ].join('\n') + '\n')

  const ctrl = probeControlObjectives(repo, policy)
  assert.deepEqual(ctrl.map((c) => c.id), ['ctrl-c1', 'bead-BD-1'])

  const rad = scanObjectives(repo, policy, { includeGhIssues: false })
  assert.equal(rad.status, 'selected')
  assert.equal(rad.objective?.category, 'verify-failure')
})

test('shipFamiliarPr commits, pushes to a real bare remote, opens PR via gh port, records real spend, and fails closed on bad inputs', () => {
  const bare = mkTmp('siso-bare-')
  spawnSync('git', ['init', '--bare', '-b', 'main', bare], { encoding: 'utf8' })

  const mainRepo = initTempGitRepo()
  spawnSync('git', ['-C', mainRepo, 'remote', 'add', 'origin', bare], { encoding: 'utf8' })
  spawnSync('git', ['-C', mainRepo, 'push', '-u', 'origin', 'main'], { encoding: 'utf8' })

  const worktree = join(mkTmp('siso-wt-'), 'lane')
  spawnSync('git', ['-C', mainRepo, 'worktree', 'add', '-b', 'tmp-work', worktree, 'origin/main'], { encoding: 'utf8' })
  writeFileSync(join(worktree, 'src/app.ts'), 'export const fixed = true\n')

  // Refuses shipping directly from mainRepo
  const sameDir = shipFamiliarPr({
    worktreeDir: mainRepo, mainRepoDir: mainRepo, runId: 'run1', objectiveId: 'o1', objectiveTitle: 'Fix',
    objectiveCategory: 'verify-failure', authorVendor: 'openai', judgeVendor: 'anthropic',
    changedFiles: ['src/app.ts'], diffLoc: 1, verifyCmd: 'npm test', verifyOutput: 'ok', judgeSummary: 'clean', baseBranch: 'main',
  })
  assert.equal(sameDir.ok, false)

  // Refuses same-vendor report before touching git
  const sameVendor = shipFamiliarPr({
    worktreeDir: worktree, mainRepoDir: mainRepo, runId: 'run1', objectiveId: 'o1', objectiveTitle: 'Fix',
    objectiveCategory: 'verify-failure', authorVendor: 'openai', judgeVendor: 'codex',
    changedFiles: ['src/app.ts'], diffLoc: 1, verifyCmd: 'npm test', verifyOutput: 'ok', judgeSummary: 'clean', baseBranch: 'main',
  })
  assert.equal(sameVendor.ok, false)
  assert.match(sameVendor.error ?? '', /REPORT_REFUSED/)

  // Real git commit + push to bare remote, fake gh CLI capture
  const ghCalls: string[][] = []
  const hybridExec: ShipExec = (bin, args, cwd) => {
    if (bin === 'gh') {
      ghCalls.push(args)
      if (args[0] === 'pr' && args[1] === 'create') return { status: 0, stdout: 'https://github.com/example/repo/pull/99\n', stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    }
    const r = spawnSync(bin, args, { cwd, encoding: 'utf8' })
    return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
  }

  const shipped = shipFamiliarPr({
    worktreeDir: worktree, mainRepoDir: mainRepo, runId: 'run-abc12345', objectiveId: 'verify-fail-1',
    objectiveTitle: 'Fix failing check', objectiveCategory: 'verify-failure', authorVendor: 'openai', judgeVendor: 'anthropic',
    changedFiles: ['src/app.ts'], diffLoc: 5, verifyCmd: 'npm test', verifyOutput: '1/1 pass', judgeSummary: 'minimal scoped fix',
    baseBranch: 'main', tokens: 100_000, exec: hybridExec,
  })
  assert.equal(shipped.ok, true, shipped.error ?? '')
  assert.equal(shipped.prUrl, 'https://github.com/example/repo/pull/99')
  assert.equal(shipped.spendRecorded, true)
  assert.ok(shipped.branch?.startsWith('familiar/verify-fail-1-'))
  assert.ok(ghCalls.some((a) => a[0] === 'pr' && a[1] === 'create' && a.includes('--label') && a.includes('familiar')))

  // Bare remote genuinely received the pushed branch!
  const lsRemote = spawnSync('git', ['ls-remote', '--heads', bare, must(shipped.branch)], { encoding: 'utf8' })
  assert.ok(lsRemote.stdout.includes(must(shipped.commitSha)), 'bare remote missing pushed commit')

  // Spend ledger in mainRepo now unlocks tithe budget (no longer NO_WORK_BASELINE)!
  const tithe = checkTitheBudget(mainRepo, defaultFamiliarPolicy(), 4000)
  assert.equal(tithe.ok, true, tithe.reason ?? '')
})

test('syncPrOutcomes imports merged/closed PRs idempotently and rendered v1 workflow contains zero stubs', () => {
  const repo = initTempGitRepo()
  const mockGh: ShipExec = () => ({
    status: 0,
    stdout: JSON.stringify([
      { url: 'https://github.com/example/repo/pull/1', state: 'MERGED', headRefName: 'familiar/verify-fail-1-aa', labels: [{ name: 'cat:verify-failure' }] },
      { url: 'https://github.com/example/repo/pull/2', state: 'CLOSED', headRefName: 'familiar/doc-bs-bb', labels: [{ name: 'cat:doc-bullshit' }] },
      { url: 'https://github.com/example/repo/pull/3', state: 'OPEN', headRefName: 'familiar/gh-issue-4-cc', labels: [] },
    ]),
    stderr: '',
  })

  const s1 = syncPrOutcomes(repo, { exec: mockGh })
  assert.equal(s1.ok, true)
  assert.equal(s1.added, 2)
  assert.equal(loadPrOutcomes(repo).length, 2)

  const s2 = syncPrOutcomes(repo, { exec: mockGh })
  assert.equal(s2.added, 0)
  assert.equal(s2.skipped, 2)

  const rendered = renderFamiliarWorkflow({
    familiarBin: '/opt/siso/bin/siso-familiar.ts',
    spellBin: '/opt/siso/bin/siso-spell.ts',
    defaultRepo: repo,
    scratchBase: '/tmp/fam-scratch',
  })
  assert.equal(rendered.includes('ready-for-pr'), false, 'v0 ready-for-pr stub must be gone')
  assert.equal(rendered.includes('tithe-authorized'), false, 'v0 tithe-authorized stub must be gone')
  assert.ok(rendered.includes('ship-pr') && rendered.includes('ship-tithe-pr') && rendered.includes('sync-outcomes'))
  assert.ok(rendered.includes('tithe-author') && rendered.includes('tithe-judge') && rendered.includes('open-draft-pr'))

  const outFile = join(mkTmp('siso-wf-check-'), 'familiar.ts')
  writeFileSync(outFile, rendered)
  assert.equal(existsSync(outFile), true)
  const check = spawnSync(process.execPath, ['--check', outFile], { encoding: 'utf8' })
  assert.equal(check.status, 0, check.stderr)
})
