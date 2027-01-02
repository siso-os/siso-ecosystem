import assert from 'node:assert/strict'
import { test } from 'node:test'
import { flatten, parseTrace, shadowDiff } from './index.ts'
import type { Exchange } from './index.ts'

const U = (n: number): string => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`
type Statuses = [number, number, number]
const x = (route: string, a: unknown, b: unknown, c: unknown, status: Statuses = [200, 200, 200]): Exchange => ({
  route, a: { status: status[0], body: a }, b: { status: status[1], body: b }, c: { status: status[2], body: c },
})

test('flatten names every leaf by JSON pointer; empty containers stay visible', () => {
  const leaves = [...flatten({ a: { 'b/c': 1 }, l: [true], e: [] }).entries()]
  assert.deepEqual(leaves, [['/a/b~1c', 1], ['/l/0', true], ['/e', []]])
})

test('noise is learned where A and B disagree and masked; stable fields must match', () => {
  const r = shadowDiff([
    x('GET /me', { at: '2026-01-01T00:00:01Z', reqId: 'r1', took: 3, name: 'n' },
      { at: '2026-01-01T00:00:02Z', reqId: 'r2', took: 5, name: 'n' },
      { at: '2026-01-02T09:00:00Z', reqId: 'zz', took: 90, name: 'n' }),
  ])
  assert.equal(r.ok, true, JSON.stringify(r.findings))
  assert.deepEqual(r.masked, ['GET /me /at', 'GET /me /reqId', 'GET /me /took'])
  const bad = shadowDiff([x('GET /me', { at: 1, name: 'n' }, { at: 2, name: 'n' }, { at: 3, name: 'm' })])
  assert.deepEqual(bad.findings.map((f) => [f.path, f.kind]), [['/name', 'value']])
  const shape = shadowDiff([x('GET /me', { a: 1, b: 2 }, { a: 1, b: 2 }, { a: 1, c: 2 })])
  assert.deepEqual(shape.findings.map((f) => [f.path, f.kind]), [['/b', 'missing'], ['/c', 'extra']])
})

test('masked noise follows the field across array items', () => {
  const r = shadowDiff([x('GET /l', { items: [{ t: 1, v: 'a' }, { t: 2, v: 'b' }] },
    { items: [{ t: 7, v: 'a' }, { t: 2, v: 'b' }] }, { items: [{ t: 8, v: 'a' }, { t: 9, v: 'b' }] })])
  assert.equal(r.ok, true, JSON.stringify(r.findings))
})

test('status, money, authorization flags and error codes always fail, even when the baseline is volatile', () => {
  const status = shadowDiff([x('GET /a', {}, {}, {}, [200, 200, 201])])
  assert.deepEqual(status.findings.map((f) => f.kind), ['status'])
  const money = shadowDiff([x('GET /w', { balanceCents: 100, payout: 5 }, { balanceCents: 101, payout: 5 },
    { balanceCents: 102, payout: 6 })])
  assert.deepEqual(money.findings.map((f) => [f.path, f.kind]), [['/balanceCents', 'sacred'], ['/payout', 'sacred']])
  assert.deepEqual(money.masked, [], 'a money field is never learned as noise')
  const auth = shadowDiff([x('GET /c', { canStream: false, isAdmin: false }, { canStream: true, isAdmin: false },
    { canStream: true, isAdmin: true })])
  assert.deepEqual(auth.findings.map((f) => f.path), ['/canStream', '/isAdmin'])
  const code = shadowDiff([x('POST /p', { error: { code: 'E_LIMIT' } }, { error: { code: 'E_RATE' } },
    { error: { code: 'E_X' } })])
  assert.deepEqual(code.findings.map((f) => [f.path, f.kind]), [['/error/code', 'sacred']])
})

test('alpha-equivalence: regenerated ids pass when they form one 1-to-1 map over the trace', () => {
  const r = shadowDiff([
    x('POST /creators', { id: U(1) }, { id: U(2) }, { id: U(91) }),
    x('POST /creators', { id: U(3) }, { id: U(4) }, { id: U(92) }),
    x('POST /notes', { id: U(5), creatorId: U(1) }, { id: U(6), creatorId: U(2) }, { id: U(93), creatorId: U(91) }),
    x('GET /creators', { list: [U(1), U(3)] }, { list: [U(2), U(4)] }, { list: [U(91), U(92)] }),
  ])
  assert.equal(r.ok, true, JSON.stringify(r.findings))
  assert.equal(r.idPairs, 3)
})

test('alpha-equivalence: a swapped, leaked or collapsed id fails', () => {
  const swapped = shadowDiff([
    x('POST /creators', { id: U(1) }, { id: U(2) }, { id: U(91) }),
    x('POST /creators', { id: U(3) }, { id: U(4) }, { id: U(92) }),
    x('POST /notes', { creatorId: U(1) }, { creatorId: U(2) }, { creatorId: U(92) }),
  ])
  assert.deepEqual(swapped.findings.map((f) => [f.step, f.path, f.kind]), [[2, '/creatorId', 'alpha']])
  const collapsed = shadowDiff([
    x('POST /creators', { id: U(1) }, { id: U(2) }, { id: U(91) }),
    x('POST /creators', { id: U(3) }, { id: U(4) }, { id: U(91) }),
  ])
  assert.deepEqual(collapsed.findings.map((f) => f.kind), ['alpha'])
  assert.match(collapsed.findings[0]?.detail ?? '', /collapsed/)
})

test('parseTrace reads exchanges and refuses a malformed one', () => {
  const one = { route: 'GET /', a: { status: 200, body: 1 }, b: { status: 200 }, c: { status: 200 } }
  const t = parseTrace(JSON.stringify({ exchanges: [one] }))
  assert.deepEqual(t[0]?.b, { status: 200, body: null })
  assert.throws(() => parseTrace('{"exchanges":[{"route":"GET /","a":{}}]}'), /exchange 0/)
  assert.throws(() => parseTrace('[]'), /exchanges/)
})

test('an unchanged ID still binds later references across routes', () => {
  const response = (id: number) => ({ status: 200, body: { id: 'ix_' + String(id).padStart(10, '0') } })
  const pair = (route: string, left: number, right: number) =>
    ({ route, a: response(left), b: response(left + 10), c: response(right) })
  const first = pair('POST /item', 0, 0)
  const later = (left: number, right: number) =>
    shadowDiff([first, pair('GET /item', left, right)]).findings.map(f => [f.step, f.kind])
  assert.deepEqual(later(0, 0), [])
  assert.deepEqual(later(1, 2), [])
  assert.deepEqual(later(0, 1), [[1, 'alpha']])
  assert.deepEqual(later(1, 0), [[1, 'alpha']])
})
