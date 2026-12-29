import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { mapBounded } from '../contract/contract.api.ts'
import { fixtureOf, sha256Hex, summarize, syntheticRecording, type Proto } from './mediamtx-double.ts'
import { findBinary, replayFixture, startHarness, type Harness } from './mediamtx-loopback.ts'

const dir = mkdtempSync(join(tmpdir(), 'mtx-loop-'))
after(() => { rmSync(dir, { recursive: true, force: true }) })
const open: Harness[] = []
const double = async (idleMs = 200): Promise<Harness> => { const h = await startHarness({ mode: 'double', idleMs }); open.push(h); return h }
after(async () => { for (const h of open) await h.stop() })
const rec = (proto: Proto, seed: number, bytes: number) => { const data = syntheticRecording(seed, bytes); return { data, f: fixtureOf(`clip-${seed}.bin`, proto, data) } }

test('double: RTMP replay of a recorded fixture -> handshake, publishing, ready, bytes and SHA-256 intact, healthy', async () => {
  const h = await double()
  assert.equal(h.kind, 'double'); assert.equal(h.host, '127.0.0.1')
  assert.match(h.rtmpUrl(), /^rtmp:\/\/127\.0\.0\.1:\d+\/live$/)
  const { data, f } = rec('rtmp', 1, 60_000)
  const r = await replayFixture(h, f, data)
  await h.waitFor(/stream is not available anymore/)
  assert.equal(r.sentBytes, 60_000); assert.equal(r.skippedChunks, 0)
  assert.equal(h.stats().rtmpBytes, 60_000); assert.equal(h.stats().rtmpSha256, sha256Hex(data))
  const s = summarize(h.events()); assert.deepEqual([s.ready, s.publishing, s.drops, s.stalls, s.healthy], [true, 1, 0, 0, true])
})

test('double: SRT replay in 1316-byte datagrams -> every byte and the digest arrive, end marker closes the stream', async () => {
  const h = await double()
  const { data, f } = rec('srt', 2, 40 * 1316 + 77)
  const r = await replayFixture(h, f, data)
  await h.waitFor(/stream is not available anymore/)
  assert.equal(r.sentChunks, 41)
  assert.deepEqual([h.stats().srtBytes, h.stats().srtDatagrams, h.stats().srtSha256], [data.length, 41, sha256Hex(data)])
  assert.equal(summarize(h.events()).healthy, true)
})

test('MUTANT drop: every 4th chunk never sent -> "N packets lost" parsed on RTMP and SRT, unhealthy, hash differs', async () => {
  for (const proto of ['rtmp', 'srt'] as const) {
    const h = await double()
    const { data, f } = rec(proto, 3, 40_000)
    const r = await replayFixture(h, f, data, { dropEveryNth: 4 })
    await h.waitFor(/stream is not available anymore/)
    assert.ok(r.skippedChunks > 0, proto)
    const s = summarize(h.events())
    assert.ok(s.drops > 0, `${proto} drops`); assert.equal(s.healthy, false)
    assert.equal(summarize(h.events(), { maxDrops: 1000 }).healthy, true)
    assert.notEqual(proto === 'rtmp' ? h.stats().rtmpSha256 : h.stats().srtSha256, sha256Hex(data))
  }
})

test('MUTANT stall: sender goes silent mid-stream on RTMP and SRT -> "closed: timed out" parsed as a stall', async () => {
  for (const proto of ['rtmp', 'srt'] as const) {
    const h = await double(120)
    const { data, f } = rec(proto, 4, 30_000)
    const r = await replayFixture(h, f, data, { stallAfterBytes: 8000 })
    await h.waitFor(/closed: timed out/)
    const s = summarize(h.events()); assert.equal(s.stalls, 1, proto); assert.equal(s.healthy, false)
    assert.ok(r.sentBytes < data.length)
    await r.close()
  }
})

test('MUTANT corrupt fixture: replay refuses a flipped byte and a truncated file before any connection exists', async () => {
  const h = await double()
  const { data, f } = rec('rtmp', 5, 5000)
  const flipped = Buffer.from(data); flipped[10] = (flipped[10] ?? 0) ^ 0xff
  await assert.rejects(() => replayFixture(h, f, flipped), /refused: sha256/)
  await assert.rejects(() => replayFixture(h, f, data.subarray(0, 4999)), /refused: size 4999 != manifest 5000/)
  assert.equal(h.lines().filter((l) => /opened$|publishing/.test(l)).length, 0)
})

test('MUTANT bad handshake: wrong RTMP version byte is refused by the double and leaves no stream', async () => {
  const h = await double()
  const { connect } = await import('node:net')
  const sock = connect({ host: h.host, port: h.rtmpPort })
  await new Promise<void>((res) => { sock.once('connect', () => { res() }) })
  sock.write(Buffer.concat([Buffer.from([9]), Buffer.alloc(1536)]))
  await h.waitFor(/unsupported version 9/)
  sock.destroy()
  assert.equal(summarize(h.events()).ready, false)
})

test('MUTANT non-loopback harness host refused before any socket or process (double and real paths)', async () => {
  // a harness that wrongly starts is stopped before the assertion fails, so a broken guard is a red test, never a hung one
  for (const mode of ['double', 'real', 'auto'] as const) await assert.rejects(async () => { const h = await startHarness({ mode, host: '0.0.0.0' }); await h.stop() }, /refused/, mode)
})

const fakeBinary = (name: string, rtmpHost: string, conflicts = 0): string => {
  const file = join(dir, name)
  const body = `#!${process.execPath}
const fs = require('node:fs'), net = require('node:net')
const cfg = fs.readFileSync(process.argv[2], 'utf8')
const port = (key) => Number(new RegExp('^' + key + 'Address: 127[.]0[.]0[.]1:([0-9]+)$', 'm').exec(cfg)[1])
const rtmp = port('rtmp'), api = port('api'), srt = port('srt')
const host = '127.0.0.1'
if (rtmp === api) throw Error('duplicate TCP ports')
net.createServer().listen(rtmp, host, () => {
  console.log('INF [RTMP] listener opened on ' + ${JSON.stringify(rtmpHost)} + ':' + rtmp + ' (TCP)')
  require('node:dgram').createSocket('udp4').bind(srt, host, () => {
    console.error('INF [SRT] listener opened on ' + host + ':' + srt + ' (UDP)')
    const attempts = __filename + '.attempts'
    fs.appendFileSync(attempts, 'x')
    const collide = fs.statSync(attempts).size <= ${conflicts}
    net.createServer().listen(collide ? rtmp : api, host, () => {
      console.log('INF [API] listener opened on ' + host + ':' + api + ' (TCP)')
    })
  })
})
`
  writeFileSync(file, body, 'utf8'); chmodSync(file, 0o755)
  return file
}

test('25 parallel starts bind distinct RTMP and API listeners and keep the double bound', async () => {
  const binary = fakeBinary('mediamtx-parallel', '127.0.0.1')
  const doubles = await mapBounded(Array.from({ length: 25 }), 25, () => double())
  assert.equal(new Set(doubles.map((h) => h.rtmpPort)).size, 25)
  assert.equal(new Set(doubles.map((h) => h.srtPort)).size, 25)
  await mapBounded(doubles, 4, async () => {
    const h = await startHarness({ mode: 'real', binary })
    try {
      const api = /\[API\] listener opened on 127\.0\.0\.1:(\d+)/.exec(h.lines().join('\n'))
      assert.ok(api)
      assert.notEqual(Number(api[1]), h.rtmpPort)
    } finally { await h.stop() }
  })
})

test('a late API bind conflict gets fresh ports, persistent conflicts stop after three attempts', async () => {
  const once = fakeBinary('mediamtx-once', '127.0.0.1', 1)
  const h = await startHarness({ mode: 'real', binary: once })
  await h.stop()
  assert.equal(readFileSync(once + '.attempts', 'utf8'), 'xx')
  const always = fakeBinary('mediamtx-busy', '127.0.0.1', 3)
  await assert.rejects(() => startHarness({ mode: 'real', binary: always }), /EADDRINUSE/)
  assert.equal(readFileSync(always + '.attempts', 'utf8'), 'xxx')
})

test('real-binary path (fake mediamtx that announces its listeners): config handed over, loopback verified, process stopped', async () => {
  const bin = fakeBinary('mediamtx-ok', '127.0.0.1')
  assert.equal(findBinary(bin), bin); assert.equal(findBinary(join(dir, 'nope')), null)
  assert.equal(findBinary(undefined, dir), null)
  const h = await startHarness({ mode: 'real', binary: bin, startupMs: 5000 })
  assert.equal(h.kind, 'real')
  assert.match(h.lines().join('\n'), /\[RTMP\] listener opened on 127\.0\.0\.1:/)
  assert.equal(summarize(h.events()).nonLoopback.length, 0)
  await h.stop()
})

test('the real binary runs in its own temp folder with MoQ off: its generated TLS key never lands in the caller\'s checkout', async () => {
  const file = join(dir, 'mediamtx-where')
  writeFileSync(file, [`#!${process.execPath}`, "console.log('where ' + process.cwd() + ' moq=' + process.env['MTX_MOQ'])",
    "console.log('INF [RTMP] started with listener on 127.0.0.1:1935 (TCP/RTMP)')",
    "console.log('INF [API] started with listener on 127.0.0.1:9997 (TCP/HTTP)')",
    "console.log('INF [SRT] started with listener on 127.0.0.1:8890 (UDP/SRT)')",
    'setInterval(() => {}, 1000)', ''].join('\n'), 'utf8')
  chmodSync(file, 0o755)
  const h = await startHarness({ mode: 'real', binary: file, startupMs: 5000 })
  const where = h.lines().find((l) => l.startsWith('where ')) ?? ''
  await h.stop()
  assert.match(where, /mtx-\S+ moq=no$/)
})

test('MUTANT real binary that opens a wildcard listener is refused and killed; a missing binary in mode real throws', async () => {
  await assert.rejects(() => startHarness({ mode: 'real', binary: fakeBinary('mediamtx-wild', '0.0.0.0'), startupMs: 5000 }), /non-loopback listener/)
  await assert.rejects(() => startHarness({ mode: 'real', binary: join(dir, 'missing') }), /no mediamtx binary/)
  const dead = join(dir, 'mediamtx-silent'); writeFileSync(dead, `#!${process.execPath}\nsetInterval(() => {}, 1000)\n`); chmodSync(dead, 0o755)
  await assert.rejects(() => startHarness({ mode: 'real', binary: dead, startupMs: 300 }), /timed out after 300 ms/)
})

test('auto mode never skips: it yields the real binary when PATH has one, else the double, and both start and stop clean', async () => {
  const h = await startHarness({ mode: 'auto' })
  assert.ok(h.kind === 'real' || h.kind === 'double')
  assert.equal(h.host, '127.0.0.1')
  await h.stop()
  const forced = await startHarness({ mode: 'auto', pathEnv: dir })
  assert.equal(forced.kind, 'double'); await forced.stop()
})
