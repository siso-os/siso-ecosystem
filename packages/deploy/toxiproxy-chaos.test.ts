import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { must } from '../../test-support/support.ts'
import { apply, hostAllowed, plan, PRESETS, teardown, validateScenario, type Call, type Scenario } from './toxiproxy-chaos.ts'

test('presets validate and plan to the exact Toxiproxy admin calls (dry run)', () => {
  const calls = plan(PRESETS.rtmpDrop())
  assert.deepEqual(calls, [
    { atMs: 0, method: 'POST', path: '/proxies', body: { name: 'rtmp', listen: '127.0.0.1:1935', upstream: '127.0.0.1:19350', enabled: true } },
    { atMs: 2000, method: 'POST', path: '/proxies/rtmp/toxics', body: { name: 'reset_peer_0', type: 'reset_peer', stream: 'downstream', toxicity: 1, attributes: { timeout: 0 } } },
    { atMs: 8000, method: 'POST', path: '/proxies/rtmp', body: { enabled: false } },
  ])
  const pg = plan(PRESETS.pgSlow())
  assert.deepEqual(must(must(pg[1]).body)['attributes'], { latency: 300, jitter: 100 })
  assert.deepEqual(must(must(pg[2]).body)['attributes'], { rate: 8 })
  assert.deepEqual(must(plan(PRESETS.httpHang())[1]).body?.['attributes'], { timeout: 0 })
  assert.deepEqual(teardown(PRESETS.pgSlow()), [{ atMs: 0, method: 'DELETE', path: '/proxies/pg' }])
})

test('all six faults map to the right toxic type, stream and toxicity default', () => {
  const s: Scenario = { name: 'all', proxy: { name: 'x', protocol: 'http', listen: '127.0.0.1:1', upstream: '10.0.0.5:80' }, steps: [
    { fault: { kind: 'latency', latencyMs: 5 } }, { fault: { kind: 'bandwidth', kbPerSec: 1 } }, { fault: { kind: 'timeout', ms: 9 } },
    { fault: { kind: 'reset_peer', afterMs: 3 }, stream: 'upstream', toxicity: 0.5 }, { fault: { kind: 'slow_close', delayMs: 7 } }, { fault: { kind: 'down' } }] }
  const c = plan(s)
  assert.deepEqual(c.slice(1, 6).map((x) => x.body?.['type']), ['latency', 'bandwidth', 'timeout', 'reset_peer', 'slow_close'])
  assert.equal(must(must(c[4]).body)['stream'], 'upstream'); assert.equal(must(must(c[4]).body)['toxicity'], 0.5); assert.equal(must(must(c[1]).body)['stream'], 'downstream')
  assert.deepEqual(must(c[6]).body, { enabled: false })
})

test('planted bad scenarios are refused with the exact field name', () => {
  const bad = (mut: (s: Scenario) => unknown): string[] => validateScenario(mut(structuredClone(PRESETS.pgSlow()))).errors
  assert.deepEqual(bad((s) => ({ ...s, steps: [{ fault: { kind: 'latency', latencyMs: -1 } }] })), ['steps[0].fault.latencyMs: non-negative number'])
  assert.deepEqual(bad((s) => ({ ...s, steps: [{ fault: { kind: 'explode' } }] })), ['steps[0].fault.kind: latency | bandwidth | timeout | reset_peer | slow_close | down (got explode)'])
  assert.deepEqual(bad((s) => ({ ...s, steps: [{ fault: { kind: 'down' }, toxicity: 2 }] })), ['steps[0].toxicity: 0..1'])
  assert.deepEqual(bad((s) => ({ ...s, proxy: { ...s.proxy, protocol: 'smtp' } })), ['proxy.protocol: rtmp | http | pg'])
  assert.deepEqual(bad((s) => ({ ...s, steps: [] })), ['steps: at least one'])
  assert.deepEqual(bad(() => 7), ['scenario must be an object'])
  assert.throws(() => plan({ ...PRESETS.pgSlow(), name: 'Bad Name' }), /name: lowercase/)
})

test('walls: LIVE and public hosts are refused as upstream or listen; loopback, RFC1918 and dev.* pass', () => {
  for (const h of ['app.example.com:443', 'streaming.example.com:1935', 'models.example.com:443', '8.8.8.8:53', '172.32.0.1:80', '203.0.113.9:5432', 'dev.example.com.evil.com:80', 'example.com:80'])
    assert.ok(hostAllowed(h), `${h} must be refused`)
  for (const h of ['127.0.0.1:1935', 'localhost:5432', '[::1]:80', '10.1.2.3:80', '192.168.1.5:80', '172.16.0.1:80', 'dev.example.com:443', 'rtmp.dev.example.com:1935'])
    assert.equal(hostAllowed(h), null, h)
  assert.match(must(hostAllowed('nonsense')), /not host:port/)
  const live = { ...PRESETS.rtmpDrop(), proxy: { ...PRESETS.rtmpDrop().proxy, upstream: 'streaming.example.com:1935' } }
  assert.throws(() => plan(live), /proxy\.upstream: .*never touches LIVE/)
})

test('apply: runs the plan in time order through an injected fetch, sleeping the gaps, and stops at the first failure', async () => {
  const seen: string[] = [], slept: number[] = []
  const fake = (async (u: URL | string, init?: RequestInit) => { seen.push(`${init?.method} ${new URL(String(u)).pathname}`); return new Response('{}', { status: 200 }) }) as typeof fetch
  const st = await apply(plan(PRESETS.rtmpDrop()), { fetch: fake, sleep: async (ms) => { slept.push(ms) } })
  assert.deepEqual(st, [200, 200, 200]); assert.deepEqual(slept, [2000, 6000])
  assert.deepEqual(seen, ['POST /proxies', 'POST /proxies/rtmp/toxics', 'POST /proxies/rtmp'])
  let n = 0
  const failing = (async () => new Response('no', { status: ++n === 2 ? 409 : 200 })) as typeof fetch
  await assert.rejects(apply(plan(PRESETS.pgSlow()), { fetch: failing, sleep: async () => {} }), /-> 409/)
  assert.equal(n, 2)
  await assert.rejects(apply([] as Call[], { baseUrl: 'http://toxiproxy.example.com:8474' }), /admin API must be loopback/)
})

test('apply against a stub of the Toxiproxy admin API over real HTTP', async () => {
  const hits: Array<{ m: string; u: string; b: unknown }> = []
  const srv = createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d }); req.on('end', () => { hits.push({ m: req.method ?? '', u: req.url ?? '', b: b ? JSON.parse(b) : null }); res.writeHead(201, { 'content-type': 'application/json' }); res.end('{}') }) }).listen(0, '127.0.0.1')
  await new Promise((r) => { srv.once('listening', r) })
  try {
    const port = (srv.address() as { port: number }).port
    const sc = PRESETS.pgSlow()
    await apply(plan(sc), { baseUrl: `http://127.0.0.1:${port}`, sleep: async () => {} })
    await apply(teardown(sc), { baseUrl: `http://127.0.0.1:${port}` })
    assert.deepEqual(hits.map((h) => `${h.m} ${h.u}`), ['POST /proxies', 'POST /proxies/pg/toxics', 'POST /proxies/pg/toxics', 'DELETE /proxies/pg'])
    assert.equal((must(hits[0]).b as { upstream: string }).upstream, '127.0.0.1:15432')
  } finally { srv.close() }
})
