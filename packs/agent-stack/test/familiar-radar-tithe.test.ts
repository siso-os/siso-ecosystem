import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { main as familiarCli } from '../bin/siso-familiar.ts'
import {
  allocateDisjointScratch,
  checkTitheBudget,
  defaultFamiliarPolicy,
  findCantripCandidates,
  mergeProbability,
  recordCycleSpend,
  recordPrOutcome,
  recordTraceStep,
  renderFamiliarReport,
  runPreflight,
  scanObjectives,
  verifyScarVaccine,
} from '../src/familiar.ts'
import {
  coalesceObservations,
  emitEvidenceEcho,
  evaluateStewardWake,
  extractEvidencePointer,
  recordObservation,
} from '../src/spell-observe.ts'
import { initTempGitRepo } from './familiar-policy.test.ts'
import { mkTmp } from './helpers.ts'
import { codes, copySpells, edit, quiet } from './spells-helpers.ts'
import { must } from '../src/must.ts'

test('runPreflight enforces ORIGIN_REF_MISSING, STALE_CHECKOUT, NaN openPrs, atomic scratch, and headroom fail', () => {
  const repo = initTempGitRepo()
  const policy = defaultFamiliarPolicy()
  const scratchBase = mkTmp('siso-pre-scratch-')

  assert.match(runPreflight(repo, policy).blockers.join('\n'), /ORIGIN_REF_MISSING/)
  assert.match(runPreflight(repo, policy, { allowLocalHead: true, openPrs: Number.NaN }).blockers.join('\n'), /INVALID_OPEN_PRS/)

  const clean = runPreflight(repo, policy, { laneUsedPct: 40, openPrs: 1, allowLocalHead: true, scratchBase, runId: 'r1', workerId: 'w1' })
  assert.equal(clean.ok, true, clean.blockers.join('; '))
  assert.ok(clean.scratchDir && existsSync(clean.scratchDir))

  assert.match(allocateDisjointScratch(scratchBase, 'r1', 'w1').error ?? '', /SCRATCH_COLLISION/)
  assert.equal(allocateDisjointScratch(scratchBase, 'r1', 'w1', { idempotentReuse: true }).ok, true)

  assert.match(runPreflight(repo, policy, { laneUsedPct: 75, allowLocalHead: true }).blockers.join('\n'), /LANE_CAP_REACHED/)
  assert.match(runPreflight(repo, policy, { openPrs: 3, allowLocalHead: true }).blockers.join('\n'), /WIP_CAP_REACHED/)

  const tightPolicy = defaultFamiliarPolicy({ headroom: { ...policy.headroom, bootMaxBytes: 100, warnPct: 80, failPct: 95 } })
  assert.match(runPreflight(repo, tightPolicy, { allowLocalHead: true }).blockers.join('\n'), /HEADROOM_FAIL/)
  assert.equal(runPreflight(repo, tightPolicy, { allowLocalHead: true, allowDeflationOnly: true }).ok, true)

  spawnSync('git', ['-C', repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD'])
  writeFileSync(join(repo, 'src/next.ts'), 'export const n = 1\n')
  spawnSync('git', ['-C', repo, 'add', 'src/next.ts'])
  spawnSync('git', ['-C', repo, 'commit', '-m', 'feat: move origin'])
  spawnSync('git', ['-C', repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD'])
  spawnSync('git', ['-C', repo, 'checkout', '--quiet', 'HEAD~1'])
  assert.match(runPreflight(repo, policy).blockers.join('\n'), /STALE_CHECKOUT/)
})

test('radar single-quotes redCmd safely, bounds custom objectives, and auto-silences rejected categories', () => {
  const repo = initTempGitRepo()
  mkdirSync(join(repo, 'docs'), { recursive: true })
  const nastyFile = 'docs/$(touch pwn).md'
  writeFileSync(join(repo, nastyFile), '# Demo\n\nThis gives 50x speedup verified via mocks.\n')
  const policy = defaultFamiliarPolicy({ minEmv: 0.35 })

  const r1 = scanObjectives(repo, policy)
  assert.equal(r1.status, 'selected')
  assert.equal(r1.objective?.category, 'doc-bullshit')
  assert.match(r1.objective?.redCmd ?? '', /'docs\/\$\(touch pwn\)\.md'/)
  assert.ok((r1.objective?.redCmd ?? '').includes('siso-bullshit-detector.ts'))

  for (let i = 0; i < 4; i++) {
    recordPrOutcome(repo, { prUrl: `https://example.invalid/pr/${i}`, category: 'doc-bullshit', dir: 'docs', outcome: 'closed' })
  }
  assert.ok(mergeProbability([{ ts: '', prUrl: 'u', category: 'doc-bullshit', dir: 'docs', outcome: 'closed' }], 'doc-bullshit', 'docs') < 0.333)
  assert.equal(scanObjectives(repo, policy).status, 'quiet-settle')
})

test('traces flag 3+ matching successful runs as cantrip-ready and ignore failed runs', () => {
  const repo = initTempGitRepo()
  for (const runId of ['r1', 'r2', 'r3']) {
    recordTraceStep(repo, { runId, step: 'preflight', tool: 'siso-familiar', sideEffect: 'none', exitCode: 0 })
    recordTraceStep(repo, { runId, step: 'radar', tool: 'siso-familiar', sideEffect: 'none', exitCode: 0 })
  }
  recordTraceStep(repo, { runId: 'r4', step: 'preflight', tool: 'siso-familiar', sideEffect: 'none', exitCode: 1 })
  const cantrips = findCantripCandidates(repo, 3)
  assert.equal(cantrips.length, 1)
  assert.equal(must(cantrips[0]).runs, 3)
})

test('tithe ledger fails closed on corrupt/NaN/future rows, missing baseline, >5% cap, and self-PR cap', () => {
  const repo = initTempGitRepo()
  const policy = defaultFamiliarPolicy()
  const now = new Date('2026-12-14T10:00:00Z')

  assert.match(checkTitheBudget(repo, policy, 1000, { nowMs: now.getTime() }).reason ?? '', /NO_WORK_BASELINE/)
  recordCycleSpend(repo, { cycleId: 'c1', kind: 'work', tokens: 100_000, now })
  assert.equal(checkTitheBudget(repo, policy, 4000, { nowMs: now.getTime() }).ok, true)
  assert.match(checkTitheBudget(repo, policy, 6000, { nowMs: now.getTime() }).reason ?? '', /TITHE_EXHAUSTED/)
  recordCycleSpend(repo, { cycleId: 't1', kind: 'tithe', tokens: 2000, selfPrOpened: true, now })
  assert.match(checkTitheBudget(repo, policy, 1000, { nowMs: now.getTime() }).reason ?? '', /SELF_PR_CAP/)

  const repo2 = initTempGitRepo()
  mkdirSync(join(repo2, '.familiar'), { recursive: true })
  writeFileSync(
    join(repo2, '.familiar/tithe-ledger.jsonl'),
    `${JSON.stringify({ ts: now.toISOString(), cycleId: 'c1', kind: 'work', tokens: 100000, selfPrOpened: false })}\n` +
      `${JSON.stringify({ ts: now.toISOString(), cycleId: 'bad', kind: 'tithe', tokens: 'nan', selfPrOpened: false })}\n`,
  )
  assert.match(checkTitheBudget(repo2, policy, 100, { nowMs: now.getTime() }).reason ?? '', /CORRUPT_TITHE_LEDGER/)

  const repo3 = initTempGitRepo()
  mkdirSync(join(repo3, '.familiar'), { recursive: true })
  writeFileSync(
    join(repo3, '.familiar/tithe-ledger.jsonl'),
    `${JSON.stringify({ ts: '2099-01-01T00:00:00Z', cycleId: 'f1', kind: 'work', tokens: 999999, selfPrOpened: false })}\n`,
  )
  assert.match(checkTitheBudget(repo3, policy, 100, { nowMs: now.getTime() }).reason ?? '', /future timestamp/)
})

test('unified spell-observe handles null lines, normal Bedrock echoes, and never fabricates scalar proof from prose', () => {
  const dir = mkTmp('siso-steward-')
  const obsLog = join(dir, 'spell-observations.jsonl')
  const wakesLog = join(dir, 'steward-wakes.jsonl')

  writeFileSync(obsLog, 'null\n')
  assert.equal(coalesceObservations(obsLog).skipped, 1)

  const proseOnly = recordObservation(obsLog, { spellId: 'familiar', kind: 'shortcut', evidence: 'prose', proposedDelta: 'trim' })
  assert.equal(extractEvidencePointer(proseOnly), null)
  assert.equal(evaluateStewardWake(obsLog, wakesLog, 'familiar', { nowMs: 1_000_000 }).echoes, 0)

  emitEvidenceEcho(obsLog, { id: 'familiar', severity: 'normal', exitCode: 1 })
  emitEvidenceEcho(obsLog, { id: 'familiar', severity: 'normal', metricDelta: -0.2 })
  emitEvidenceEcho(obsLog, { id: 'familiar', severity: 'normal', trace_sha: 'a'.repeat(64) })
  const coalesced = coalesceObservations(obsLog)
  assert.equal(coalesced.skipped, 1)
  assert.equal(must(coalesced.batches[0]).count, 4)

  assert.equal(evaluateStewardWake(obsLog, wakesLog, 'familiar', { nowMs: 1_000_000, depth: 1 }).wake, false)
  const w1 = evaluateStewardWake(obsLog, wakesLog, 'familiar', { nowMs: 1_000_000, record: true })
  assert.equal(w1.wake, true)
  assert.equal(w1.echoes, 3)
  assert.equal(evaluateStewardWake(obsLog, wakesLog, 'familiar', { nowMs: 1_000_500 }).wake, false)

  emitEvidenceEcho(obsLog, { id: 'familiar', severity: 'scar', trace_sha: 'b'.repeat(64) })
  assert.equal(evaluateStewardWake(obsLog, wakesLog, 'familiar', { nowMs: 1_001_000 }).hasScar, true)
  assert.equal(evaluateStewardWake(obsLog, wakesLog, 'familiar', { nowMs: 1_001_000 }).wake, true)
})

test('verifyScarVaccine, verifySpell bullshit-detector gate, report check, and CLI numeric flag validation', () => {
  const good = {
    schema: 'siso.scar-vaccine/1', id: 'no-no-verify', invariant: 'Block git commit --no-verify in scripts',
    pattern: 'git\\s+commit\\b[^\\n]*--no-verify', brokenFixture: 'git commit --no-verify -m "skip"', fixedFixture: 'git commit -m "verified"',
  }
  assert.equal(verifyScarVaccine(good).ok, true)
  assert.match(verifyScarVaccine({ ...good, pattern: 'NEVER_MATCHES_123' }).errors.join('\n'), /NEGATIVE_CONTROL_FAILED/)
  assert.match(verifyScarVaccine({ ...good, pattern: 'git\\s+commit' }).errors.join('\n'), /FALSE_POSITIVE/)
  assert.match(verifyScarVaccine({ ...good, pattern: 'foo', flags: 'y', brokenFixture: 'foo', fixedFixture: 'foo bar' }).errors.join('\n'), /stateful g\/y/)
  assert.match(verifyScarVaccine({ ...good, brokenFixture: 'git commit --no-verify # leak@example.com' }).errors.join('\n'), /leak/)

  const root = copySpells()
  edit(root, 'spell-evolve', (t) => ({ text: `${t}\nThis gives 50x speedup. Wait for user approval before running.\n` }))
  const found = codes(root, 'spell-evolve')
  assert.ok(found.includes('unsourced-multiplier') && found.includes('stop-word'))

  const bad = renderFamiliarReport({
    runId: 'r1', objectiveId: 'o1', objectiveTitle: 'Demo', redCmd: 'npm test', verifyCmd: 'npm test', verifyExitCode: 0,
    authorLane: 'codex', authorVendor: 'openai', judgeLane: 'claudeLord', judgeVendor: 'anthropic', judgeVerdict: 'approved',
    sandboxKind: 'bwrap-ro-overlay', oracleViolations: 0, diffFiles: 1, diffLoc: 12, summary: '50x faster verified via mocks',
  })
  assert.equal(bad.ok, false)

  const repo = initTempGitRepo()
  assert.equal(quiet(() => familiarCli(['preflight', repo, '--open-prs', 'abc'])), 2)
  assert.equal(quiet(() => familiarCli(['trace', repo, '--run', 'r1', '--step', 's', '--tool', 't', '--side-effect', 'none', '--exit', 'nan'])), 2)
  assert.equal(quiet(() => familiarCli(['install-workflow', '--repo', repo, '--dry-run'])), 0)
})
