import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { assertLoopback, checkFixture, fixtureOf, loadFixture, parseEvents, renderConfig, summarize, syntheticRecording, validateConfigText, type DoubleConfig } from './mediamtx-double.ts'

const dir = mkdtempSync(join(tmpdir(), 'mtx-unit-'))
after(() => { rmSync(dir, { recursive: true, force: true }) })
const CFG: DoubleConfig = { host: '127.0.0.1', rtmpPort: 11935, srtPort: 18890, apiPort: 19997, path: 'live' }

test('renderConfig: loopback-only, every protocol explicit, and it passes its own validator', () => {
  const y = renderConfig(CFG)
  assert.match(y, /^rtmpAddress: 127\.0\.0\.1:11935$/m)
  assert.match(y, /^srtAddress: 127\.0\.0\.1:18890$/m)
  for (const off of ['rtsp', 'hls', 'webrtc', 'metrics', 'pprof', 'playback']) assert.match(y, new RegExp(`^${off}: no$`, 'm'))
  assert.deepEqual(validateConfigText(y), [])
  assert.equal(renderConfig(CFG), y)
})

test('MUTANT non-loopback bind refused: 0.0.0.0, ::, localhost, empty, padded, LAN, public', () => {
  for (const host of ['0.0.0.0', '::', '::1', 'localhost', '', ' 127.0.0.1', '127.0.0.1 ', '127.0.0.2', '192.168.1.5', '10.0.0.1', '203.0.113.9']) {
    assert.throws(() => assertLoopback(host), /refused/, `host "${host}"`)
    assert.throws(() => renderConfig({ ...CFG, host }), /refused/)
  }
  assert.doesNotThrow(() => assertLoopback('127.0.0.1'))
})

test('config inputs are validated: ports, distinct TCP ports, path name', () => {
  for (const bad of [{ rtmpPort: 0 }, { srtPort: 70000 }, { apiPort: 1.5 }, { apiPort: 11935 }, { path: 'Live/../x' }, { path: '' }]) assert.throws(() => renderConfig({ ...CFG, ...bad }), /port|differ|path/, JSON.stringify(bad))
})

test('MUTANT hand-written configs: wildcard address, default-on protocol, exec hook, outward source, enabled-without-address are each refused', () => {
  const good = renderConfig(CFG)
  const cases: [string, RegExp][] = [
    [good.replace('127.0.0.1:11935', ':1935'), /rtmpAddress ":1935" is not 127\.0\.0\.1/],
    [good.replace('rtmpAddress: 127.0.0.1:11935', 'rtmpAddress: 0.0.0.0:1935'), /0\.0\.0\.0:1935/],
    [good.replace('hls: no\n', ''), /hls is not set and defaults to ON/],
    [good.replace('rtmpAddress: 127.0.0.1:11935\n', ''), /rtmp is on without an explicit rtmpAddress/],
    [`${good}    runOnReady: sh -c "echo hi"\n`, /runOnReady runs a command/],
    [`${good}    source: rtsp://203.0.113.5/feed\n`, /source "rtsp:\/\/203\.0\.113\.5\/feed" pulls from outside/],
    [good.replace('metrics: no', 'metrics: yes'), /metrics is on without an explicit metricsAddress/],
  ]
  for (const [yaml, re] of cases) assert.match(validateConfigText(yaml).join('|'), re)
  assert.deepEqual(validateConfigText(`${good}    source: publisher  # fine\n`), [])
})

test('fixtures: manifest matches; MUTANT wrong size, flipped byte, bad manifest and oversize all refused', () => {
  const data = syntheticRecording(7, 4096)
  const f = fixtureOf('clip-a.bin', 'rtmp', data)
  assert.deepEqual(checkFixture(data, f), [])
  assert.deepEqual(syntheticRecording(7, 4096), data); assert.notDeepEqual(syntheticRecording(8, 4096), data)
  assert.match(checkFixture(data.subarray(0, 4095), f).join('|'), /size 4095 != manifest 4096/)
  const flipped = Buffer.from(data); flipped[100] = (flipped[100] ?? 0) ^ 1
  assert.match(checkFixture(flipped, f).join('|'), /sha256 .* != manifest/)
  assert.match(checkFixture(data, { ...f, sha256: 'xyz' }).join('|'), /64 lowercase hex/)
  assert.match(checkFixture(data, { ...f, bytes: 99_999_999 }).join('|'), /bytes must be 1\.\./)
  assert.match(checkFixture(data, { ...f, name: '../etc' }).join('|'), /name must match/)
  assert.match(checkFixture(data, { ...f, protocol: 'rtsp' as never }).join('|'), /protocol/)
  const file = join(dir, 'clip-a.bin'); writeFileSync(file, data)
  assert.deepEqual(loadFixture(file, f), data)
  writeFileSync(file, flipped)
  assert.throws(() => loadFixture(file, f), /refused: sha256/)
})

const LOG = [
  '2026/01/01 00:00:00 INF [RTMP] listener opened on 127.0.0.1:1935 (TCP)',
  '2026/01/01 00:00:00 INF [SRT] listener opened on 127.0.0.1:8890 (UDP)',
  "2026/01/01 00:00:01 INF [RTMP] [conn 127.0.0.1:50000] is publishing to path 'live', 2 tracks (H264, MPEG-4 Audio)",
  '2026/01/01 00:00:01 INF [path live] stream is available and online, 2 tracks (H264, MPEG-4 Audio)',
  '2026/01/01 00:00:09 WRN [path live] 3 RTP packets lost',
  '2026/01/01 00:00:10 WRN [path live] 1 RTP packet lost',
  '2026/01/01 00:00:20 ERR [RTMP] [conn 127.0.0.1:50000] closed: timed out',
  '2026/01/01 00:00:20 INF [path live] stream is not available anymore',
  '2026/01/01 00:00:21 INF [SRT] [conn 127.0.0.1:50001] closed: terminated',
  'unrelated noise line',
].join('\n')

test('parseEvents reads real-format MediaMTX lines in order; summarize totals drops and stalls', () => {
  const ev = parseEvents(LOG)
  assert.deepEqual(ev.map((e) => e.type), ['listening', 'listening', 'publishing', 'ready', 'drop', 'drop', 'stall', 'unavailable', 'closed'])
  assert.equal(ev[3]?.path, 'live'); assert.equal(ev[2]?.proto, 'RTMP'); assert.equal(ev[0]?.addr, '127.0.0.1:1935')
  const s = summarize(ev)
  assert.deepEqual([s.ready, s.publishing, s.drops, s.stalls, s.healthy], [true, 1, 4, 1, false])
  assert.equal(summarize(ev, { maxDrops: 10 }).healthy, false)
  assert.equal(summarize(parseEvents(LOG.split('\n').slice(0, 4))).healthy, true)
})

test('MUTANT summaries: no ready, a drop, a stall or an announced wildcard listener each make it unhealthy', () => {
  const up = LOG.split('\n').slice(0, 4)
  assert.equal(summarize(parseEvents(up.slice(0, 3))).healthy, false)
  assert.equal(summarize(parseEvents([...up, '2026/01/01 WRN [path live] 2 RTP packets lost'])).healthy, false)
  assert.equal(summarize(parseEvents([...up, '2026/01/01 ERR [SRT] [conn 1.2.3.4:5] closed: timed out'])).stalls, 1)
  const wild = summarize(parseEvents([...up, '2026/01/01 INF [API] listener opened on :9997 (TCP)']))
  // mediamtx 1.22 words it differently, starts MoQ by itself and lists several addresses on one line
  const local = parseEvents('2026/12/22 INF [RTMP] started with listener on 127.0.0.1:1935 (TCP/RTMP)')
  assert.deepEqual(local.map((e) => [e.type, e.addr]), [['listening', '127.0.0.1:1935']])
  const moq = '2026/12/22 INF [MoQ] started with listeners on 127.0.0.1:8892 (TCP/HTTP2), :8892 (UDP/HTTP3), :8893 (UDP/QUIC)'
  assert.deepEqual(summarize(parseEvents([...up, moq])).nonLoopback, [':8892', ':8893'])
  assert.deepEqual(wild.nonLoopback, [':9997']); assert.equal(wild.healthy, false)
  assert.equal(summarize(parseEvents([...up, '2026/01/01 WRN [path live] 2 RTP packets lost']), { maxDrops: 2 }).healthy, true)
})
