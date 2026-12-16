import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { main } from '../../bin/siso-contract-lock.ts'
import { compileLock, diffLocks, readLock, renderLock } from './lockfile.ts'

type Obj = Record<string, unknown>
interface Side { type: string; properties: Obj; required: string[]; additionalProperties?: boolean }
interface Route {
  method: string; path: string; status: number; strict?: boolean; request: Side; response: Side; description?: string
}
const S = { type: 'string' }, I = { type: 'integer' }
const base = (): Route => ({ method: 'post', path: '/tips', status: 201,
  request: { type: 'object', properties: { amountCents: I, note: S, kind: { type: 'string', enum: ['tip', 'gift'] } },
    required: ['amountCents'] },
  response: { type: 'object', properties: { id: S, amountCents: I, state: { type: 'string', enum: ['held', 'paid'] } },
    required: ['id', 'amountCents'] } })
const OTHER = { method: 'get', path: '/other', response: S }
const lock = (...routes: Obj[]): ReturnType<typeof compileLock> => compileLock({ routes })
const edit = (f: (r: Route) => void): Route => {
  const r = base()
  f(r)
  return r
}
const kinds = (now: Route): [string, string[]] => {
  const d = diffLocks(lock({ ...base() }), lock({ ...now }))
  return [d.class, d.changes.map((c) => `${c.class} ${c.path} ${c.kind}`)]
}

test('the lock is sorted, canonical and fingerprinted: key order and descriptions never move it', () => {
  const a = lock({ method: 'get', path: '/b', response: S }, { ...base() })
  const doc = edit((r) => { r.description = 'docs only' })
  const b = lock({ ...doc }, { method: 'GET', path: '/b', response: { ...S, description: 'x' } })
  assert.deepEqual(a.routes.map((r) => r.id), ['GET /b', 'POST /tips'])
  assert.equal(renderLock(a), renderLock(b))
  assert.match(a.sha256, /^[0-9a-f]{64}$/)
  assert.deepEqual(readLock(JSON.parse(renderLock(a))), a, 'a lock file reads back to the same lock')
  assert.throws(() => readLock({ ...JSON.parse(renderLock(a)), sha256: '0'.repeat(64) }), /does not match/)
  assert.throws(() => lock({ ...base() }, { ...base() }), /listed twice/)
  assert.deepEqual(diffLocks(a, b), { class: 'SAFE', changes: [] })
})

test('every breaking transition is BREAKING with its route, json path and kind', () => {
  const removed = diffLocks(lock({ ...base() }, OTHER), lock({ ...base() }))
  const seen = removed.changes.map((c) => `${c.route} ${c.kind}`)
  assert.deepEqual([removed.class, seen], ['BREAKING', ['GET /other route-removed']])
  const cases: [Route, string][] = [
    [edit((r) => { r.status = 200 }), 'BREAKING #status status-changed'],
    [edit((r) => { delete r.response.properties['state'] }), 'BREAKING $response/state response-key-removed'],
    [edit((r) => { r.response.properties['state'] = { type: 'string', enum: ['held'] } }),
      'BREAKING $response/state response-type-narrowed'],
    [edit((r) => { r.response.properties['amountCents'] = S }), 'BREAKING $response/amountCents response-type-changed'],
    [edit((r) => { r.response.required = ['id'] }), 'BREAKING $response/amountCents response-key-optional'],
    [edit((r) => { r.request.required = ['amountCents', 'note'] }), 'BREAKING $request/note request-key-required'],
    [edit((r) => { r.request.properties['room'] = S; r.request.required = ['amountCents', 'room'] }),
      'BREAKING $request/room request-key-required'],
    [edit((r) => { r.request.properties['kind'] = { type: 'string', enum: ['tip'] } }),
      'BREAKING $request/kind request-type-narrowed'],
    [edit((r) => { r.strict = true; r.response.properties['extra'] = S }),
      'BREAKING $response/extra response-strict-extra-key'],
    [edit((r) => { r.response.additionalProperties = false; r.response.properties['x'] = S }),
      'BREAKING $response/x response-strict-extra-key'],
    [edit((r) => { r.request.additionalProperties = false }), 'BREAKING $request request-strict-extra-key'],
  ]
  for (const [now, want] of cases) assert.deepEqual(kinds(now), ['BREAKING', [want]], want)
})

test('additive transitions are ADDITIVE: a new route, optional request key, widened request, new response key', () => {
  const add = (want: string): [string, string[]] => ['ADDITIVE', [`ADDITIVE ${want}`]]
  assert.deepEqual(kinds(edit((r) => { r.request.properties['tag'] = S })), add('$request/tag request-key-added'))
  assert.deepEqual(kinds(edit((r) => { r.request.properties['kind'] = S })), add('$request/kind request-type-widened'))
  assert.deepEqual(kinds(edit((r) => { r.response.properties['at'] = S })), add('$response/at response-key-added'))
  const d = diffLocks(lock({ ...base() }), lock({ ...base() }, OTHER))
  assert.deepEqual([d.class, d.changes.map((c) => c.kind)], ['ADDITIVE', ['route-added']])
  const dropped = kinds(edit((r) => { delete r.request.properties['note'] }))
  assert.deepEqual(dropped, ['SAFE', ['SAFE $request/note request-key-removed']])
})

test('the CLI compiles, checks and exits 1 on a breaking diff, 0 on an additive one, 2 on usage', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-bedrock-lock-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const w = (f: string, v: unknown): string => {
    writeFileSync(join(dir, f), JSON.stringify(v))
    return join(dir, f)
  }
  const m1 = w('m1.json', { routes: [base()] })
  const m2 = w('m2.json', { routes: [edit((r) => { delete r.response.properties['state'] })] })
  const m3 = w('m3.json', { routes: [base(), OTHER] })
  const l = (m: string, out: string): string => {
    assert.equal(main(['compile', m, '--out', join(dir, out)]), 0)
    return join(dir, out)
  }
  const [l1, l2, l3] = [l(m1, 'l1.json'), l(m2, 'l2.json'), l(m3, 'l3.json')]
  assert.equal(main(['check', m1, l1]), 0)
  assert.equal(main(['check', m2, l1]), 1)
  assert.equal(main(['diff', l1, l2, '--json']), 1)
  assert.equal(main(['diff', l1, l3, '--json']), 0)
  assert.equal(main(['diff', l1]), 2)
  assert.equal(main(['nope', l1, l2]), 2)
})
