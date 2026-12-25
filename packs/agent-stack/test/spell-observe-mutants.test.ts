// The observation ledger, evidence echoes and the steward wake gate.
import assert from 'node:assert/strict'
import { lstatSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import {
  coalesceObservations, emitEvidenceEcho, evaluateStewardWake, extractEvidencePointer, ObservationError, recordObservation,
} from '../src/spell-observe.ts'
import { mkTmp } from './helpers.ts'

const A64 = 'a'.repeat(64)
const lines = (s: string) => s.split('\n').filter(Boolean)
const throwsMsg = (fn: () => unknown, message: string) => assert.throws(fn, (e: Error) => e instanceof ObservationError && e.message === message)

test('evidence pointers accept only real scalar proof', () => {
  const rows: [unknown, unknown][] = [
    [null, null], ['x', null], [{}, null], [{ trace_sha: A64 }, { trace_sha: A64 }], [{ trace_sha: 'a' }, null], [{ trace_sha: `x${A64}` }, null],
    [{ trace_sha: `${A64}a` }, null], [{ exitCode: 1 }, { exitCode: 1 }], [{ exitCode: 255 }, { exitCode: 255 }], [{ exitCode: 0 }, null],
    [{ exitCode: 256 }, null], [{ exitCode: 1.5 }, null], [{ exitCode: '1' }, null], [{ correctionSha256: A64 }, { correctionSha256: A64 }],
    [{ correctionSha256: 'zz' }, null], [{ metricDelta: -2 }, { metricDelta: -2 }], [{ metricDelta: 0 }, null], [{ metricDelta: Number.NaN }, null],
    [{ metricDelta: '1' }, null],
  ]
  for (const [raw, want] of rows) assert.deepEqual(extractEvidencePointer(raw), want, JSON.stringify(raw))
})

test('echoes and observations are written exactly and refused with a reason', () => {
  const log = join(mkTmp('siso-obs-'), 'deep', 'log.jsonl'), now = new Date('2026-01-02T03:04:05.678Z'), ts = '2026-01-02T03:04:05Z'
  assert.deepEqual(emitEvidenceEcho(log, { id: 'a-b', severity: 'scar', exitCode: 2, now }), { id: 'a-b', severity: 'scar', exitCode: 2, ts })
  assert.deepEqual(emitEvidenceEcho(log, { id: 'c', severity: 'x' as 'scar', metricDelta: 1, now }), { id: 'c', severity: 'normal', metricDelta: 1, ts })
  throwsMsg(() => emitEvidenceEcho(log, { id: 'A', exitCode: 1 }), 'spell id "A" must be kebab-case')
  throwsMsg(() => emitEvidenceEcho(log, { id: 'a' }),
    'evidence-only echo requires valid trace_sha, exitCode (1..255), correctionSha256, or non-zero metricDelta')
  assert.equal(readFileSync(log, 'utf8'), `{"id":"a-b","severity":"scar","exitCode":2,"ts":"${ts}"}\n`
    + `{"id":"c","severity":"normal","metricDelta":1,"ts":"${ts}"}\n`)
  assert.equal(lstatSync(log).mode & 0o777, 0o600)

  const base = { spellId: 's', kind: 'reagent', evidence: ' one \n two ', proposedDelta: ' do\tit ', now }
  assert.deepEqual(recordObservation(log, base), { id: 's', severity: 'normal', ts, spellId: 's', kind: 'reagent', evidence: 'one two',
    proposedDelta: 'do it' })
  assert.deepEqual(recordObservation(log, { ...base, kind: 'scar', exitCode: 3 }), { id: 's', severity: 'scar', exitCode: 3, ts, spellId: 's',
    kind: 'scar', evidence: 'one two', proposedDelta: 'do it' })
  assert.equal(lines(readFileSync(log, 'utf8')).length, 4)
  throwsMsg(() => recordObservation(log, { ...base, spellId: 'A' }), 'spell id "A" must be kebab-case')
  throwsMsg(() => recordObservation(log, { ...base, kind: 'x' }), 'kind must be one of scar | shortcut | reagent | compression | cross-realm')
  throwsMsg(() => recordObservation(log, { ...base, evidence: '  ' }), 'evidence is required')
  throwsMsg(() => Reflect.apply(recordObservation, null, [log, { ...base, proposedDelta: 4 }]), 'delta is required')
  throwsMsg(() => recordObservation(log, { ...base, evidence: 'e'.repeat(501) }), 'evidence is 501 chars; keep it to 500')
  throwsMsg(() => recordObservation(log, { ...base, proposedDelta: 'd'.repeat(301) }), 'delta is 301 chars; keep it to 300')
  assert.equal(recordObservation(log, { ...base, evidence: 'e '.repeat(250), proposedDelta: 'd'.repeat(300) }).proposedDelta.length, 300)
  throwsMsg(() => recordObservation(log, { ...base, evidence: ['gh', 'p_', 'A'.repeat(36)].join('') }),
    'evidence trips the leak scan; log a path or command, not the secret')
  const dirLog = mkTmp('siso-obs-')
  throwsMsg(() => recordObservation(dirLog, base), `invalid observation ledger path: ${dirLog}`)
  const linked = join(mkTmp('siso-obs-'), 'l')
  symlinkSync(mkTmp('siso-obs-'), linked)
  throwsMsg(() => recordObservation(join(linked, 'x.jsonl'), base), `invalid observation ledger directory: ${linked}`)
})

test('coalesce batches by spell, skips bad rows and drops consumed ones', () => {
  const log = join(mkTmp('siso-obs-'), 'log.jsonl')
  assert.deepEqual(coalesceObservations(log), { batches: [], skipped: 0 })
  writeFileSync(log, ['', '  ', '{bad', '[1]', '{"spellId":"A B","kind":"scar"}', '{"spellId":"z","kind":"nope"}', '{"kind":"scar"}',
    '{"spellId":"z","kind":"reagent"}', '{"id":"b","exitCode":1,"severity":"scar"}', '{"id":"b","exitCode":1}',
    '{"spellId":"b","kind":"scar"}', '{"spellId":"b","kind":"scar","consumed":true}', '{"spellId":"a","id":"zz","kind":"reagent","severity":"scar"}'].join(
      '\n'))
  const { batches, skipped } = coalesceObservations(log)
  assert.equal(skipped, 5)
  assert.deepEqual(batches.map((b) => [b.spellId, b.count, b.kinds]), [['a', 1, { reagent: 1 }], ['b', 3, { scar: 2, shortcut: 1 }], ['z', 1, { reagent: 1 }]])
  assert.deepEqual(batches[0]?.observations, [{ spellId: 'a', id: 'a', kind: 'reagent', severity: 'scar' }])
  assert.deepEqual(batches[1]?.observations.map((o) => [o.id, o.spellId, o.kind, o.severity]),
    [['b', 'b', 'scar', 'scar'], ['b', 'b', 'shortcut', 'normal'], ['b', 'b', 'scar', 'scar']])
})

test('the steward wakes on a scar or enough fresh echoes after the cooldown', () => {
  const dir = mkTmp('siso-wake-'), log = join(dir, 'o.jsonl'), wakes = join(dir, 'w.jsonl'), DAY = 86_400_000
  const row = (extra: Record<string, unknown> = {}) => JSON.stringify({ id: 's', exitCode: 1, ...extra })
  const at = (rows: string[], w: string[] = []) => { writeFileSync(log, rows.join('\n')); writeFileSync(wakes, w.join('\n')) }
  const ev = (o: Parameters<typeof evaluateStewardWake>[3] = {}) => evaluateStewardWake(log, wakes, 's', { nowMs: 2 * DAY, ...o })
  assert.deepEqual(evaluateStewardWake(join(dir, 'none'), join(dir, 'none2'), 's'),
    { id: 's', echoes: 0, hasScar: false, wake: false, conserved: true, reason: 'too-few', count: 0 })
  at([row(), row(), '{torn', '', row({ consumed: true }), JSON.stringify({ id: 'other', exitCode: 1 }), JSON.stringify({ id: 's' })])
  assert.deepEqual(ev(), { id: 's', echoes: 2, hasScar: false, wake: false, conserved: true, reason: 'too-few', count: 2 })
  assert.equal(ev({ minEchoes: 2 }).wake, true)
  at([row(), row(), row()])
  assert.deepEqual(ev(), { id: 's', echoes: 3, hasScar: false, wake: true, conserved: true, reason: 'min-echoes', count: 3 })
  assert.deepEqual([ev({ depth: 1 }).wake, ev({ depth: 1 }).reason], [false, 'depth'])
  at([row(), row(), row(), row()], [JSON.stringify({ id: 's', at: DAY + 1, count: 1 })])
  assert.deepEqual([ev().wake, ev().reason, ev().echoes], [false, 'cooldown', 3])
  assert.equal(ev({ cooldownMs: DAY - 1 }).wake, true)
  at([row(), row(), row(), row()], [JSON.stringify({ id: 's', at: DAY, count: 1 })])
  assert.equal(ev().wake, true)
  at([row({ severity: 'scar' })], [JSON.stringify({ id: 's', at: 2 * DAY, count: 0 })])
  assert.deepEqual([ev().wake, ev().reason, ev().hasScar], [true, 'scar', true])
  assert.deepEqual([ev({ depth: 2 }).wake, ev({ depth: 2 }).reason], [false, 'depth'])
  at([row({ severity: 'scar' }), row(), row(), row()], [JSON.stringify({ id: 's', count: 1.9 })])
  assert.deepEqual([ev().echoes, ev().hasScar, ev().wake], [3, false, true])
  at([row(), row(), row()], [JSON.stringify({ id: 's', count: -2, at: 'x' })])
  assert.equal(ev().echoes, 3)
  at([row(), row(), row()], [JSON.stringify({ id: 's', count: 'x' })])
  assert.equal(ev().echoes, 3)

  const tok = (beforeTokens: number | undefined, afterTokens: number | undefined, capTokens?: number) =>
    ev({ beforeTokens, afterTokens, capTokens } as Parameters<typeof evaluateStewardWake>[3]).conserved
  assert.equal(tok(10, 10), true)
  assert.equal(tok(10, 11), false)
  assert.equal(tok(10, -1), false)
  assert.equal(tok(10, 0), true)
  assert.equal(tok(10, 1.5), false)
  assert.equal(tok(10, 9, 8), false)
  assert.equal(tok(10, 11, 20), false)
  assert.equal(tok(undefined, 11), true)
  assert.equal(tok(10, undefined), true)

  at([row(), row(), row()])
  ev()
  assert.equal(readFileSync(wakes, 'utf8'), '')
  ev({ record: true })
  assert.equal(readFileSync(wakes, 'utf8'), `{"id":"s","at":${2 * DAY},"count":3}\n`)
  ev({ record: true })
  assert.equal(lines(readFileSync(wakes, 'utf8')).length, 1)
})
