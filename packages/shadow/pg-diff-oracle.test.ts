// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { test } from 'node:test'
import {
  compareObservations, leftovers, runPgDiffOracle, snapshotDelta, withOracleSandbox, withOutboundDouble, withPg16,
  type Observation, type OracleSide, type OutboundDouble,
} from './index.ts'

const clean = () => assert.deepEqual(leftovers(), { pids: [], dirs: [] })
const observation = (body: unknown): Observation => ({ status: 200, body, before: {}, after: {}, calls: [] })
const diff = (a: unknown, b: unknown) => compareObservations(observation(a), observation(b))

test('schema retains containers, nulls, missing paths and escaped pointer segments', () => {
  assert.deepEqual(diff({ 'a/b~': [], n: null, x: {} }, { 'a/b~': {}, n: false, x: { a: [] } }), [
    { category: 'schema', path: '/body/a~1b~0' },
    { category: 'schema', path: '/body/n' },
    { category: 'schema', path: '/body/x/a' },
  ])
  assert.deepEqual(diff([1], [1, 2]), [{ category: 'schema', path: '/body/1' }])
})

test('reordering by unique ID is harmless, swapping amounts or losing a duplicate is visible', () => {
  const rows = [{ id: 1, amountMinor: 12 }, { id: 2, amountMinor: 13 }]
  assert.deepEqual(diff(rows, rows.toReversed()), [])
  assert.deepEqual(diff(rows, [{ id: 2, amountMinor: 12 }, { id: 1, amountMinor: 13 }]), [
    { category: 'money', path: '/body/0/amountMinor' }, { category: 'money', path: '/body/1/amountMinor' },
  ])
  const duplicate = { id: 1, amountMinor: 12 }
  assert.deepEqual(diff([duplicate, duplicate], [duplicate, { id: 1, amountMinor: 11 }]),
    [{ category: 'money', path: '/body/1/amountMinor' }])
})

test('volatile strings normalize only outside money fields', () => {
  const a = 'abcdefghijklmnopqrstuvwx1234', b = 'zyxwvutsrqponmlkjihgfedc5678'
  assert.deepEqual(diff({ token: a }, { token: b }), [])
  for (const key of ['unitPrice', 'total', 'amount_minor', 'feeCents', 'taxRate', 'percentage', 'currency', 'sharePct']) {
    assert.deepEqual(diff({ [key]: a }, { [key]: b }), [{ category: 'money', path: `/body/${key}` }])
  }
})

test('outbound destinations, order and count stay visible even for long paths', () => {
  const first = { method: 'GET', path: '/v1/items/quarterly-report-1234', body: null }
  const last = { ...first, path: '/v1/items/quarterly-report-1235' }
  const base = { ...observation(null), calls: [first, last] }
  assert.deepEqual(compareObservations(base, { ...base, calls: [last, first] }), [
    { category: 'db', path: '/outbound/0/path' }, { category: 'db', path: '/outbound/1/path' },
  ])
  assert.deepEqual(compareObservations(base, { ...base, calls: [first] }), [{ category: 'db', path: '/outbound/1' }])
})

test('deleting the wrong seeded UUID fails even when the rows are otherwise identical', () => {
  const first = { id: '00000000-0000-4000-8000-000000000001' }
  const last = { id: '00000000-0000-4000-8000-000000000002' }
  const base = { ...observation(null), before: { t: [first, last] } }
  const a = { ...base, body: first, after: { t: [first] } }
  const b = { ...base, body: last, after: { t: [last] } }
  assert.deepEqual(compareObservations(a, b), [
    { category: 'value', path: '/body/id' }, { category: 'db', path: '/tables/t' },
  ])
})

test('raw row multisets preserve duplicates, deletions, table drops and updates with equal counts', () => {
  const row = { id: 3, details: { n: 1, active: true } }
  const reordered = { details: { active: true, n: 1 }, id: 3 }
  assert.equal(snapshotDelta({ t: [row, row] }, { t: [row, reordered] }).size, 0)
  assert.equal(snapshotDelta({ t: [row, row] }, { t: [row] }).get('t')?.removed.length, 1)
  assert.equal(snapshotDelta({ t: [] }, {}).get('t')?.table, -1)
  const base = { ...observation(null), before: { t: [row] } }
  const a = { ...base, after: { t: [{ ...row, id: 4 }] } }
  const b = { ...base, after: { t: [{ ...row, id: 5 }] } }
  assert.deepEqual(compareObservations(a, b), [{ category: 'db', path: '/tables/t' }])
  const before = { t: [{ at: '2026-03-10T00:00:00Z' }] }
  const after = { t: [{ at: '2026-03-11T00:00:00Z' }] }
  assert.deepEqual(compareObservations({ ...base, before, after: before }, { ...base, before, after }),
    [{ category: 'db', path: '/tables/t' }])
})

async function withServer(rewrite: boolean, outbound: OutboundDouble, run: (side: OracleSide) => Promise<void>): Promise<void> {
  const ledger: unknown[] = []
  const server = createServer((req, res) => {
    void (async () => {
      const fault = rewrite ? req.url : ''
      const at = rewrite ? '2026-06-02T00:00:00Z' : '2026-06-01T00:00:00Z'
      const requestId = rewrite ? '00000000-0000-4000-8000-000000000001' : '00000000-0000-4000-8000-000000000002'
      if (req.method === 'POST' || fault === '/write') ledger.push({ at, amountMinor: 100 })
      if (req.method === 'POST' || req.url === '/outbound') {
        const body = JSON.stringify({ action: fault === '/outbound' ? 'remove' : 'add' })
        const result = await fetch(`${outbound.url}/events`, { method: 'POST', body })
        await result.text()
      }
      const rows = [{ id: 7, amountMinor: fault === '/money' ? 101 : 100 }, { id: 8, amountMinor: 50 }]
      const label = fault === '/schema' ? {} : { label: fault === '/value' ? 'closed' : 'open' }
      res.writeHead(fault === '/status' ? 201 : 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ at, requestId, ...label, rows: rewrite ? rows.toReversed() : rows }))
    })()
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    await run({ url: `http://127.0.0.1:${address.port}`, outbound, snapshot: () => ({ ledger }) })
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

test('two HTTP servers agree on a write and isolate every planted fault on subsequent reads', async () => {
  await withOutboundDouble(left => withOutboundDouble(right =>
    withServer(false, left, a => withServer(true, right, async b => {
      assert.deepEqual(await runPgDiffOracle(a, b, { path: '/add', init: { method: 'POST' } }), [])
      assert.equal((await a.snapshot())['ledger']?.length, 1)
      assert.deepEqual(left.calls, [{ method: 'POST', path: '/events', body: { action: 'add' } }])
      assert.deepEqual(right.calls, left.calls)
      for (const [route, category, path] of [
        ['/status', 'status', '/status'],
        ['/schema', 'schema', '/body/label'],
        ['/money', 'money', '/body/rows/0/amountMinor'],
        ['/value', 'value', '/body/label'],
        ['/write', 'db', '/tables/ledger'],
        ['/outbound', 'db', '/outbound/0/body/action'],
      ] as const) {
        assert.deepEqual(await runPgDiffOracle(a, b, { path: route }), [{ category, path }], route)
      }
      assert.deepEqual(await runPgDiffOracle(a, b, { path: '/read' }), [])
      await assert.rejects(runPgDiffOracle(a, b, { path: '//example.invalid/' }), /loopback/)
    }))))
  clean()
})

test('failure tears down real child groups and temporary directories, including incomplete startup', async () => {
  let directory = '', pid = 0
  await assert.rejects(withOracleSandbox(async ({ dir, start }) => {
    directory = dir
    const child = start(process.execPath, ['-e', 'process.stdin.resume()'])
    await once(child, 'spawn')
    assert.ok(child.pid)
    pid = child.pid
    assert.deepEqual(leftovers(), { pids: [pid], dirs: [dir] })
    assert.ok(existsSync(dir))
    throw new Error('abort probe')
  }), /abort probe/)
  assert.equal(existsSync(directory), false)
  assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' })
  clean()
  await assert.rejects(withPg16(directory, '', async () => assert.fail('unexpected boot')), { code: 'ENOENT' })
  clean()
})

const pgBin = process.env['PG16_BIN']
if (pgBin) {
  test('PG16 clones share a seed and isolate changes across all user schemas', async () => {
    const seed = 'create schema extra; create table extra.items(amount_minor bigint); insert into extra.items values (9007199254740993);'
    await withPg16(pgBin, seed, async (a, b) => {
      const before = await a.snapshot()
      assert.deepEqual(before, { 'extra.items': [{ amount_minor: '9007199254740993' }] })
      assert.deepEqual(await b.snapshot(), before)
      await b.sql('update extra.items set amount_minor = amount_minor + 1;')
      assert.deepEqual(await a.snapshot(), before)
      assert.deepEqual(await b.snapshot(), { 'extra.items': [{ amount_minor: '9007199254740994' }] })
      await a.sql(`create table "Mixed.Name" (r jsonb); insert into "Mixed.Name" values ('1'), ('"1"');`)
      const values = (await a.snapshot())['public."Mixed.Name"']
      assert.equal(new Set(values?.map(row => JSON.stringify(row))).size, 2)
    })
    clean()
    await assert.rejects(withPg16(pgBin, 'select 1/0;', async () => assert.fail('seed should fail')), /Database command failed/)
    clean()
  })
}
