// The trace and spend ledgers and the tithe budget.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkTitheBudget, findCantripCandidates, recordCycleSpend, recordTraceStep } from '../src/familiar-tithe.ts'
import { defaultFamiliarPolicy } from '../src/familiar-policy.ts'
import { mkTmp } from './helpers.ts'

const tmp = () => mkTmp('siso-ledger-')
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const NOW = new Date('2026-05-10T12:00:00.500Z')
const read = (root: string, rel: string) => readFileSync(join(root, rel), 'utf8')
const nowMs = NOW.getTime()
const WEEK = 7 * 86_400_000
const policy = (tithe: Record<string, unknown> = {}) => defaultFamiliarPolicy({ tithe: { ...defaultFamiliarPolicy().tithe, ...tithe } })
const row = (o: Record<string, unknown> = {}) => ({ ts: new Date(nowMs - 1000).toISOString(), cycleId: 'w', kind: 'work', tokens: 1000, selfPrOpened: false,
  ...o })
const ledger = (...rows: (Record<string, unknown> | string)[]) => {
  const root = tmp()
  mkdirSync(join(root, '.familiar'))
  writeFileSync(join(root, '.familiar/tithe-ledger.jsonl'), rows.map((r) => typeof r === 'string' ? r : JSON.stringify(r)).join('\n'))
  return root
}

const zero = { trailingWorkTokens: 0, trailingTitheTokens: 0, allowedTitheTokens: 0, remainingTitheTokens: 0, selfPrsThisWeek: 0, maxSelfPrsPerWeek: 1 }
const refused = (reason: string) => ({ ok: false, reason, ...zero })

test('a trace step is trimmed, digested, clamped and appended', () => {
  const root = tmp()
  const row = recordTraceStep(root, { runId: ' r ', step: ' s ', tool: ' t ', args: 'A', output: 'O', sideEffect: 'reversible', exitCode: 2, durationMs: 4.6,
    now: NOW })
  assert.deepEqual(row, { runId: 'r', ts: '2026-05-10T12:00:00Z', step: 's', tool: 't', argsDigest: sha('A'), outputDigest: sha('O'),
    sideEffect: 'reversible', exitCode: 2, durationMs: 5 })
  assert.equal(read(root, '.familiar/traces.jsonl'), `${JSON.stringify(row)}\n`)
  const base = { runId: 'r', step: 's', tool: 't', sideEffect: 'none' as const, exitCode: 0 }
  for (const [durationMs, want] of [[undefined, 0], [-5, 0], [Number.NaN, 0], [Infinity, 0]] as const) {
    const r = recordTraceStep(root, { ...base, ...(durationMs === undefined ? {} : { durationMs }) })
    assert.deepEqual([r.durationMs, r.argsDigest, r.outputDigest], [want, sha(''), sha('')])
  }
  for (const k of ['runId', 'step', 'tool']) assert.throws(() => recordTraceStep(root, { ...base, [k]: ' ' }),
    { message: 'runId, step, and tool are required' })
  assert.throws(() => recordTraceStep(root, { ...base, sideEffect: 'x' as never }), { message: 'sideEffect must be none | reversible | irreversible' })
  assert.throws(() => recordTraceStep(root, { ...base, exitCode: 1.5 }), { message: 'exitCode must be an integer' })
  assert.equal(recordTraceStep(root, { ...base, sideEffect: 'irreversible' }).sideEffect, 'irreversible')
})

test('ledger writes refuse symlinked folders, non-files and leaks', () => {
  const spend = { cycleId: 'c', kind: 'work' as const, tokens: 1 }
  const linked = tmp()
  mkdirSync(join(linked, 'real'))
  symlinkSync(join(linked, 'real'), join(linked, '.familiar'))
  assert.throws(() => recordCycleSpend(linked, spend), { message: `refused: ledger directory ${join(linked, '.familiar')} is not a real directory` })
  const odd = tmp()
  const file = join(odd, '.familiar/tithe-ledger.jsonl')
  mkdirSync(file, { recursive: true })
  assert.throws(() => recordCycleSpend(odd, spend), { message: `refused: ${file} is not a regular file` })
  const leak = tmp()
  assert.throws(() => recordCycleSpend(leak, { ...spend, cycleId: ['AKIA', 'ABCDEFGHIJKLMNOP'].join('') }),
    { message: `refused: ledger row for ${join(leak, '.familiar/tithe-ledger.jsonl')} tripped leak scan` })
})

test('a spend entry is validated and appended exactly', () => {
  const root = tmp()
  const e = recordCycleSpend(root, { cycleId: ' c1 ', kind: 'tithe', tokens: 0, selfPrOpened: true, now: NOW })
  assert.deepEqual(e, { ts: '2026-05-10T12:00:00Z', cycleId: 'c1', kind: 'tithe', tokens: 0, selfPrOpened: true })
  assert.equal(recordCycleSpend(root, { cycleId: 'c2', kind: 'work', tokens: 3 }).selfPrOpened, false)
  assert.equal(read(root, '.familiar/tithe-ledger.jsonl').split('\n')[0], JSON.stringify(e))
  assert.throws(() => recordCycleSpend(root, { cycleId: ' ', kind: 'work', tokens: 1 }), { message: 'cycleId is required' })
  assert.throws(() => recordCycleSpend(root, { cycleId: 'x', kind: 'y' as never, tokens: 1 }), { message: 'kind must be work | tithe' })
  for (const tokens of [-1, 1.5, 2 ** 60]) {
    assert.throws(() => recordCycleSpend(root, { cycleId: 'x', kind: 'work', tokens }), { message: 'tokens must be a non-negative safe integer' })
  }
})

test('cantrips are recurring all-green step sequences, most frequent first', () => {
  const step = (runId: string, name: string, exitCode = 0) => JSON.stringify({ runId, ts: 't', step: name, tool: 'x', sideEffect: 'none', exitCode })
  const root = tmp()
  assert.deepEqual(findCantripCandidates(root), [])
  mkdirSync(join(root, '.familiar'))
  const good = JSON.parse(step('z', 'a'))
  const invalid = ['runId', 'ts', 'step', 'tool', 'exitCode'].flatMap((k) => ['q1', 'q2', 'q3'].map((runId) => JSON.stringify({ ...good, runId, [k]: null })))
  writeFileSync(join(root, '.familiar/traces.jsonl'), [
    '', 'junk', ...invalid,
    ...['1', '2', '3'].flatMap((r) => [step(`b${r}`, 'b'), step(`b${r}`, 'c')]),
    ...['1', '2', '3'].map((r) => step(`a${r}`, 'a')),
    ...['1', '2', '3', '4'].map((r) => step(`m${r}`, 'm')),
    ...['1', '2'].map((r) => step(`two${r}`, 'two')),
    ...['1', '2', '3'].map((r) => step(`red${r}`, 'red', 1)),
  ].join('\n'))
  const m = { signature: 'm:x:none', runs: 4, steps: ['m:x:none'] }
  const a = { signature: 'a:x:none', runs: 3, steps: ['a:x:none'] }
  const b = { signature: 'b:x:none -> c:x:none', runs: 3, steps: ['b:x:none', 'c:x:none'] }
  assert.deepEqual(findCantripCandidates(root), [m, a, b])
  assert.deepEqual(findCantripCandidates(root, 4), [m])
})

test('a disabled tithe, a bad request and a corrupt ledger are refused with zeroed stats', () => {
  const root = ledger(row())
  assert.deepEqual(checkTitheBudget(root, policy({ enabled: false }), 1, { nowMs }), refused('TITHE_DISABLED'))
  for (const n of [-1, 1.5]) assert.deepEqual(checkTitheBudget(root, policy(), n, { nowMs }), refused('INVALID_REQUEST_TOKENS'))
  const check = (r: string) => checkTitheBudget(r, policy(), 0, { nowMs })
  const folder = tmp()
  mkdirSync(join(folder, '.familiar/tithe-ledger.jsonl'), { recursive: true })
  assert.deepEqual(check(folder), refused('CORRUPT_TITHE_LEDGER: ledger path is not a regular file'))
  const linked = ledger(row())
  const other = tmp()
  mkdirSync(join(other, '.familiar'))
  symlinkSync(join(linked, '.familiar/tithe-ledger.jsonl'), join(other, '.familiar/tithe-ledger.jsonl'))
  assert.deepEqual(check(other), refused('CORRUPT_TITHE_LEDGER: ledger path is not a regular file'))
  assert.deepEqual(check(ledger(row(), '{')), refused('CORRUPT_TITHE_LEDGER: invalid JSON at line 2'))
  for (const raw of ['null', '[]', '1']) assert.deepEqual(check(ledger(raw)), refused('CORRUPT_TITHE_LEDGER: non-object row at line 1'))
  for (const bad of [{ cycleId: 1 }, { cycleId: ' ' }, { kind: 'x' }, { tokens: '1' }, { tokens: 1.5 }, { tokens: -1 }, { selfPrOpened: 1 }, { ts: 'no' },
    { ts: 1 }]) {
    assert.deepEqual(check(ledger('', row(bad))), refused('CORRUPT_TITHE_LEDGER: invalid field at line 2'), JSON.stringify(bad))
  }
  assert.deepEqual(check(ledger(row({ ts: new Date(nowMs + 300_001).toISOString() }))), refused('CORRUPT_TITHE_LEDGER: future timestamp at line 1'))
  assert.equal(check(ledger(row({ ts: new Date(nowMs + 300_000).toISOString(), tokens: 0 }))).trailingWorkTokens, 0)
})

test('only the trailing week counts, once per kind and cycle, and the share is capped', () => {
  const at = (ms: number) => new Date(ms).toISOString()
  const root = ledger(
    row({ cycleId: 'edge', ts: at(nowMs - WEEK), tokens: 1000 }),
    row({ cycleId: 'old', ts: at(nowMs - WEEK - 1), tokens: 9999 }),
    row({ cycleId: 'w', tokens: 1019 }), row({ cycleId: 'w', tokens: 5000 }),
    row({ cycleId: 'w', kind: 'tithe', tokens: 30 }), row({ cycleId: 'pr', kind: 'tithe', tokens: 10, selfPrOpened: true }),
    row({ cycleId: 'workpr', tokens: 0, selfPrOpened: true }),
  )
  const stats = { trailingWorkTokens: 2019, trailingTitheTokens: 40, allowedTitheTokens: 100, remainingTitheTokens: 60, selfPrsThisWeek: 1 }
  assert.deepEqual(checkTitheBudget(root, policy({ maxSelfPrsPerWeek: 2 }), 60, { nowMs }), { ok: true, reason: null, ...stats, maxSelfPrsPerWeek: 2 })
  assert.deepEqual(checkTitheBudget(root, policy({ maxSelfPrsPerWeek: 2 }), 61, { nowMs }), {
    ok: false, reason: 'TITHE_EXHAUSTED: requested 61 exceeds remaining 60 (5% of 2019 trailing work tokens)', ...stats, maxSelfPrsPerWeek: 2,
  })
  assert.deepEqual(checkTitheBudget(root, policy(), 1, { nowMs }),
    { ok: false, reason: 'SELF_PR_CAP: 1 self-PR(s) opened in last 7d >= cap 1', ...stats, maxSelfPrsPerWeek: 1 })
  assert.equal(checkTitheBudget(root, policy(), 1, { nowMs, willOpenSelfPr: false }).ok, true)
  assert.equal(checkTitheBudget(root, policy({ maxSharePct: 3, maxSelfPrsPerWeek: 2 }), 0, { nowMs }).allowedTitheTokens, 60)
  assert.equal(checkTitheBudget(root, policy({ maxSharePct: 50, hardCeilingPct: 2 }), 0, { nowMs }).allowedTitheTokens, 40)
  assert.equal(checkTitheBudget(root, policy({ maxSharePct: 50, hardCeilingPct: 50 }), 0, { nowMs }).allowedTitheTokens, 201)
  assert.equal(checkTitheBudget(root, policy({ maxSharePct: 1, maxSelfPrsPerWeek: 2 }), 0, { nowMs }).remainingTitheTokens, 0)
  assert.deepEqual(checkTitheBudget(tmp(), policy(), 0, { nowMs }),
    { ok: false, reason: 'NO_WORK_BASELINE: zero trailing 7-day work tokens; tithe cannot run before real work lands', ...zero })
  const now = ledger(row({ ts: new Date().toISOString() }))
  assert.equal(checkTitheBudget(now, policy(), 1).ok, true)
})
