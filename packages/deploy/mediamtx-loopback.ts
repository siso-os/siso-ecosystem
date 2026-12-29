// mediamtx-loopback (U14): the process harness for mediamtx-double.ts. startHarness() runs the REAL `mediamtx` binary when one is
// on PATH (loopback config, announced listeners re-checked) and otherwise the deterministic loopback protocol double below, so CI
// never skips. Both emit MediaMTX-format log lines; replayFixture() plays a checksummed recording at either one.
// The double speaks the RTMP handshake over TCP and takes SRT-sized datagrams over UDP; it counts and hashes payload bytes, it is
// not a media server. A short stream becomes "N RTP packets lost", a silent one "closed: timed out".
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createSocket, type Socket as DatagramSocket } from 'node:dgram'
import { accessSync, constants, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { retry, RetryBudget } from '../contract/reliability.api.ts'
import { assertLoopback, checkFixture, LOOPBACK, parseEvents, renderConfig, SRT_PAYLOAD, summarize, validateConfigText, type Fixture, type MediaEvent, type Proto } from './mediamtx-double.ts'

export interface Stats { readonly rtmpBytes: number; readonly rtmpSha256: string; readonly srtBytes: number; readonly srtDatagrams: number; readonly srtSha256: string }
export interface Harness {
  readonly kind: 'real' | 'double'
  readonly host: string
  readonly rtmpPort: number
  readonly srtPort: number
  readonly path: string
  rtmpUrl(): string
  srtUrl(): string
  lines(): readonly string[]
  events(): MediaEvent[]
  /** Tell the double how many bytes the recording holds, so a short stream is reported as lost packets. No-op for the real binary. */
  expect(proto: Proto, bytes: number): void
  waitFor(re: RegExp, ms?: number): Promise<string>
  stats(): Stats
  stop(): Promise<void>
}
export interface HarnessOptions { readonly mode?: 'auto' | 'real' | 'double'; readonly binary?: string; readonly pathEnv?: string; readonly host?: string; readonly path?: string; readonly idleMs?: number; readonly startupMs?: number }

function makeLog() {
  const lines: string[] = []
  const waiters: { re: RegExp; resolve: (l: string) => void; reject: (e: Error) => void }[] = []
  const push = (l: string): void => {
    lines.push(l)
    for (const w of waiters.filter((x) => x.re.test(l))) { waiters.splice(waiters.indexOf(w), 1); w.resolve(l) }
  }
  const waitFor = (re: RegExp, ms = 5000): Promise<string> => new Promise<string>((resolve, reject) => {
    const hit = lines.find((l) => re.test(l))
    if (hit !== undefined) { resolve(hit); return }
    const w = { re, resolve: (l: string): void => { clearTimeout(timer); resolve(l) }, reject: (e: Error): void => { clearTimeout(timer); reject(e) } }
    const timer = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); reject(new Error(`timed out after ${ms} ms waiting for ${re}`)) }, ms)
    waiters.push(w)
  })
  const close = (e: Error): void => { for (const w of waiters.splice(0)) w.reject(e) }
  return { lines, push, waitFor, close }
}
function idleTimer(ms: number, onIdle: () => void): { arm(): void; clear(): void } {
  let t: NodeJS.Timeout | undefined
  const clear = (): void => { if (t !== undefined) clearTimeout(t); t = undefined }
  return { arm: () => { clear(); t = setTimeout(onIdle, ms) }, clear }
}
const closeServer = (s: { close(cb: () => void): unknown }): Promise<void> => new Promise<void>((res) => { s.close(() => { res() }) })

interface DoubleOptions { readonly host: string; readonly path: string; readonly idleMs: number }

/** The deterministic stand-in: fixed timestamps, fixed S1, no clock, no randomness. */
async function startLoopbackDouble(o: DoubleOptions): Promise<Harness> {
  assertLoopback(o.host)
  const L = makeLog()
  const emit = (lvl: 'INF' | 'WRN' | 'ERR', msg: string): void => { L.push(`2026/01/01 00:00:00 ${lvl} ${msg}`) }
  const want = { rtmp: 0, srt: 0 }
  const got = { rtmp: 0, srt: 0, datagrams: 0 }
  const hash = { rtmp: createHash('sha256'), srt: createHash('sha256') }
  const publish = (label: 'RTMP' | 'SRT', peer: string): void => {
    emit('INF', `[${label}] [conn ${peer}] is publishing to path '${o.path}', 1 track (H264)`)
    emit('INF', `[path ${o.path}] stream is available and online, 1 track (H264)`)
  }
  const finish = (proto: Proto, label: 'RTMP' | 'SRT', peer: string): void => {
    const missing = want[proto] - got[proto]
    if (want[proto] > 0 && missing > 0) emit('WRN', `[path ${o.path}] ${Math.ceil(missing / SRT_PAYLOAD)} RTP packets lost`)
    emit('INF', `[${label}] [conn ${peer}] closed: terminated`)
    emit('INF', `[path ${o.path}] stream is not available anymore`)
  }
  const timers = new Set<{ clear(): void }>()
  const s1 = Buffer.alloc(1536, 0); for (let i = 8; i < 1536; i++) s1[i] = i & 0xff

  const sockets = new Set<Socket>()
  const rtmp = createServer((sock) => {
    sockets.add(sock)
    const peer = `${sock.remoteAddress ?? '?'}:${sock.remotePort ?? 0}`
    emit('INF', `[RTMP] [conn ${peer}] opened`)
    let hs: Buffer = Buffer.alloc(0), shaken = false, done = false
    const t = idleTimer(o.idleMs, () => {
      if (done) return
      done = true; emit('ERR', `[RTMP] [conn ${peer}] closed: timed out`); emit('INF', `[path ${o.path}] stream is not available anymore`); sock.destroy()
    })
    timers.add(t)
    const payload = (b: Buffer): void => { got.rtmp += b.length; hash.rtmp.update(b); t.arm() }
    sock.on('data', (d) => {
      if (shaken) { payload(d); return }
      hs = Buffer.concat([hs, d])
      if (hs.length < 1537) return
      if (hs[0] !== 3) { done = true; emit('ERR', `[RTMP] [conn ${peer}] closed: unsupported version ${hs[0] ?? -1}`); sock.destroy(); return }
      sock.write(Buffer.concat([Buffer.from([3]), s1, hs.subarray(1, 1537)]))
      shaken = true; publish('RTMP', peer); t.arm()
      const rest = hs.subarray(1537)
      if (rest.length > 0) payload(rest)
    })
    sock.on('error', () => { sock.destroy() })
    sock.on('close', () => {
      t.clear(); sockets.delete(sock)
      if (done) return
      done = true
      if (shaken) finish('rtmp', 'RTMP', peer); else emit('INF', `[RTMP] [conn ${peer}] closed: terminated`)
    })
  })
  const udp = createSocket('udp4')
  let peer: string | null = null, ended = false
  const ut = idleTimer(o.idleMs, () => {
    if (ended) return
    ended = true; emit('ERR', `[SRT] [conn ${peer ?? '?'}] closed: timed out`); emit('INF', `[path ${o.path}] stream is not available anymore`)
  })
  timers.add(ut)
  udp.on('message', (msg, r) => {
    if (peer === null) { peer = `${r.address}:${r.port}`; ended = false; publish('SRT', peer) }
    if (msg.length === 0) { ut.clear(); if (!ended) finish('srt', 'SRT', peer); ended = false; peer = null; return }
    got.srt += msg.length; got.datagrams++; hash.srt.update(msg); ut.arm()
  })
  const rtmpPort = await listen(rtmp)
  let srtPort: number
  try { srtPort = await bind(udp) } catch (e) { await closeServer(rtmp); throw e }
  emit('INF', `[RTMP] listener opened on ${o.host}:${rtmpPort} (TCP)`)
  emit('INF', `[SRT] listener opened on ${o.host}:${srtPort} (UDP)`)
  return {
    kind: 'double', host: o.host, rtmpPort, srtPort, path: o.path,
    rtmpUrl: () => `rtmp://${o.host}:${rtmpPort}/${o.path}`, srtUrl: () => `srt://${o.host}:${srtPort}?streamid=publish:${o.path}`,
    lines: () => L.lines, events: () => parseEvents(L.lines), waitFor: L.waitFor,
    expect: (proto, bytes) => { want[proto] = bytes; got[proto] = 0; hash[proto] = createHash('sha256'); if (proto === 'srt') got.datagrams = 0 },
    stats: () => ({ rtmpBytes: got.rtmp, rtmpSha256: hash.rtmp.copy().digest('hex'), srtBytes: got.srt, srtDatagrams: got.datagrams, srtSha256: hash.srt.copy().digest('hex') }),
    stop: async () => {
      for (const t of timers) t.clear()
      for (const s of sockets) s.destroy()
      await Promise.all([closeServer(rtmp), closeServer(udp)])
    },
  }
}

/** Absolute path of an executable `mediamtx`, from an explicit path or from PATH; null when there is none. */
export function findBinary(explicit?: string, pathEnv: string = process.env['PATH'] ?? ''): string | null {
  const ok = (p: string): boolean => { try { accessSync(p, constants.X_OK); return statSync(p).isFile() } catch { return false } }
  if (explicit !== undefined) return ok(explicit) ? explicit : null
  for (const dir of pathEnv.split(delimiter)) if (dir !== '' && ok(join(dir, 'mediamtx'))) return join(dir, 'mediamtx')
  return null
}
async function listen(server: Server): Promise<number> {
  await new Promise<void>((res, rej) => { server.once('error', rej); server.listen(0, LOOPBACK, res) })
  const addr = server.address()
  if (addr === null || typeof addr === 'string') throw new Error('no tcp port')
  return addr.port
}
async function bind(socket: DatagramSocket): Promise<number> {
  await new Promise<void>((res, rej) => { socket.once('error', rej); socket.bind(0, LOOPBACK, res) })
  return socket.address().port
}

// MediaMTX takes port numbers, not open descriptors. Hold both TCP listeners through allocation.
async function reservePorts() {
  const reserve = () => createServer((socket) => { socket.destroy() })
  const rtmp = reserve(), api = reserve(), srt = createSocket('udp4')
  try {
    return { rtmpPort: await listen(rtmp), apiPort: await listen(api), srtPort: await bind(srt) }
  } finally {
    await Promise.all([closeServer(rtmp), closeServer(api), closeServer(srt)])
  }
}

class PortInUse extends Error {}
const portBudget = new RetryBudget()

async function startReal(binary: string, o: DoubleOptions & { readonly startupMs: number }): Promise<Harness> {
  const ports = await reservePorts()
  const cfg = renderConfig({ host: o.host, ...ports, path: o.path })
  const bad = validateConfigText(cfg)
  if (bad.length > 0) throw new Error(`generated config failed its own check: ${bad.join('; ')}`)
  const dir = mkdtempSync(join(tmpdir(), 'mtx-'))
  const L = makeLog()
  writeFileSync(join(dir, 'mediamtx.yml'), cfg)
  // From 1.22 the binary starts MoQ on every interface and writes a TLS key into its folder. An older one ignores the setting,
  // which its config file would refuse.
  const child = spawn(binary, [join(dir, 'mediamtx.yml')], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { MTX_MOQ: 'no' } })
  const exited = new Promise<void>((res) => {
    child.once('close', () => {
      const conflict = L.lines.find((line) => /EADDRINUSE|address already in use/i.test(line))
      L.close(conflict ? new PortInUse(conflict) : new Error('mediamtx exited before listener readiness'))
      res()
    })
  })
  for (const stream of [child.stdout, child.stderr]) {
    let buf = ''
    stream.setEncoding('utf8')
    stream.on('data', (c: string) => { buf += c; const parts = buf.split('\n'); buf = parts.pop() ?? ''; for (const p of parts) L.push(p) })
    stream.once('end', () => { if (buf) L.push(buf) })
  }
  const stop = async (): Promise<void> => {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      const t = setTimeout(() => { child.kill('SIGKILL') }, 3000)
      await exited
      clearTimeout(t)
    }
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    const failed = new Promise<never>((_, rej) => { child.once('error', rej) })
    const up = (proto: 'RTMP' | 'SRT' | 'API'): Promise<string> =>
      L.waitFor(new RegExp(`\\[${proto}\\] (?:listener opened|started with listener)`), o.startupMs)
    await Promise.race([Promise.all([up('RTMP'), up('SRT'), up('API')]), failed])
    const sum = summarize(parseEvents(L.lines))
    if (sum.nonLoopback.length > 0) throw new Error(`mediamtx announced a non-loopback listener (${sum.nonLoopback.join(', ')}): refused`)
  } catch (e) { await stop(); throw e }
  return {
    kind: 'real', host: o.host, rtmpPort: ports.rtmpPort, srtPort: ports.srtPort, path: o.path,
    rtmpUrl: () => `rtmp://${o.host}:${ports.rtmpPort}/${o.path}`, srtUrl: () => `srt://${o.host}:${ports.srtPort}?streamid=publish:${o.path}`,
    lines: () => L.lines, events: () => parseEvents(L.lines), waitFor: L.waitFor, expect: () => undefined,
    stats: () => ({ rtmpBytes: 0, rtmpSha256: '', srtBytes: 0, srtDatagrams: 0, srtSha256: '' }), stop,
  }
}

/** Real binary when one is found (mode auto|real), else the double (auto|double). A non-loopback host throws before anything starts. */
export async function startHarness(o: HarnessOptions = {}): Promise<Harness> {
  const host = o.host ?? LOOPBACK
  assertLoopback(host)
  const mode = o.mode ?? 'auto'
  const bin = mode === 'double' ? null : findBinary(o.binary, o.pathEnv)
  if (mode === 'real' && bin === null) throw new Error('mode real requested but no mediamtx binary was found')
  const base = { host, path: o.path ?? 'live', idleMs: o.idleMs ?? 300 }
  if (bin === null) return startLoopbackDouble(base)
  // A different process can win the handoff. Only a reported bind conflict gets fresh ports.
  return retry(() => startReal(bin, { ...base, startupMs: o.startupMs ?? 10_000 }), {
    budget: portBudget, maxAttempts: 3, baseMs: 10, capMs: 40, rng: Math.random, sleep: (ms) => delay(ms),
    classify: (e) => e instanceof PortInUse ? 'error' : 'fatal',
  })
}

export interface ReplayOptions { readonly chunkBytes?: number; readonly dropEveryNth?: number; readonly stallAfterBytes?: number }
export interface ReplayResult { readonly sentBytes: number; readonly sentChunks: number; readonly skippedChunks: number; close(): Promise<void> }

/** Play a checksummed recording at the harness. Refuses a fixture whose size or SHA-256 differs from its manifest before opening a socket. */
export async function replayFixture(h: Harness, f: Fixture, data: Uint8Array, o: ReplayOptions = {}): Promise<ReplayResult> {
  const errs = checkFixture(data, f)
  if (errs.length > 0) throw new Error(`fixture "${f.name}" refused: ${errs.join('; ')}`)
  h.expect(f.protocol, f.bytes)
  const size = o.chunkBytes ?? (f.protocol === 'srt' ? SRT_PAYLOAD : 4096)
  let skippedChunks = 0, sentBytes = 0
  const plan: Uint8Array[] = []
  let stalls = false
  for (let off = 0, n = 1; off < data.length && !stalls; off += size, n++) {
    if (o.dropEveryNth !== undefined && n % o.dropEveryNth === 0) { skippedChunks++; continue }
    const c = data.subarray(off, off + size)
    plan.push(c); sentBytes += c.length
    stalls = o.stallAfterBytes !== undefined && sentBytes >= o.stallAfterBytes && off + size < data.length
  }
  const done = { sentBytes, sentChunks: plan.length, skippedChunks }
  /** Strictly in order: each chunk is handed to the socket before the next. */
  const inOrder = (fn: (c: Uint8Array) => Promise<void>): Promise<void> => plan.reduce((p, c) => p.then(() => fn(c)), Promise.resolve())
  if (f.protocol === 'rtmp') {
    const sock = connect({ host: h.host, port: h.rtmpPort })
    await new Promise<void>((res, rej) => { sock.once('error', rej); sock.once('connect', () => { res() }) })
    const c1 = Buffer.alloc(1536); for (let i = 8; i < 1536; i++) c1[i] = (i * 7) & 0xff
    sock.write(Buffer.concat([Buffer.from([3]), c1]))
    let got: Buffer = Buffer.alloc(0)
    await new Promise<void>((res, rej) => {
      sock.once('error', rej)
      sock.on('data', function onData(d: Buffer) { got = Buffer.concat([got, d]); if (got.length >= 3073) { sock.off('data', onData); res() } })
    })
    if (got[0] !== 3 || !got.subarray(1 + 1536 + 8, 3073).equals(c1.subarray(8))) { sock.destroy(); throw new Error('RTMP handshake failed: S0/S2 do not match C0/C1') }
    await inOrder((c) => new Promise<void>((res) => { sock.write(c, () => { res() }) }))
    if (!stalls) await new Promise<void>((res) => { sock.once('close', () => { res() }); sock.end() })
    return { ...done, close: async () => { sock.destroy() } }
  }
  const udp = createSocket('udp4')
  const send = (b: Uint8Array): Promise<void> => new Promise<void>((res, rej) => { udp.send(b, h.srtPort, h.host, (e) => { if (e) rej(e); else res() }) })
  await inOrder(send)
  if (!stalls) { await send(Buffer.alloc(0)); await closeServer(udp) }
  return { ...done, close: async () => { if (stalls) await closeServer(udp) } }
}
