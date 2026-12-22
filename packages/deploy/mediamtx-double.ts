// mediamtx-double (U14): the contract for testing RTMP/SRT ingest against MediaMTX (or a stand-in) with RECORDED media.
//   assertLoopback(host)            -> only 127.0.0.1 is ever bound; anything else throws before a socket or process exists
//   renderConfig(cfg) / validateConfigText(yaml) -> a loopback-only mediamtx.yml, and the check a hand-written one must pass
//   checkFixture(bytes, fixture)    -> recorded-media size and SHA-256 must match its manifest, or the replay never starts
//   parseEvents(log) / summarize(e) -> MediaMTX log lines -> ready / publishing / drop / stall / listening events and a verdict
// The same events come from the real `mediamtx` binary and from the loopback double (mediamtx-loopback.ts), so one test body runs both.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const LOOPBACK = '127.0.0.1'
const MAX_FIXTURE_BYTES = 8 * 1024 * 1024
export const SRT_PAYLOAD = 1316
export type Proto = 'rtmp' | 'srt'

/** Only the literal IPv4 loopback address. "localhost", 0.0.0.0, ::, empty and padded strings are all refused. */
export function assertLoopback(host: string, what = 'bind address'): void {
  if (host !== LOOPBACK) throw new Error(`${what} "${host}" refused: the MediaMTX double binds ${LOOPBACK} only`)
}
const assertPort = (p: number, what: string): void => { if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`${what} ${p} is not a port`) }

export interface DoubleConfig { readonly host: string; readonly rtmpPort: number; readonly srtPort: number; readonly apiPort: number; readonly path: string }

/** A mediamtx.yml with exactly RTMP, SRT and the API on loopback; every other protocol is switched off explicitly (several default to ON). */
export function renderConfig(cfg: DoubleConfig): string {
  assertLoopback(cfg.host)
  for (const [k, v] of [['rtmpPort', cfg.rtmpPort], ['srtPort', cfg.srtPort], ['apiPort', cfg.apiPort]] as const) assertPort(v, k)
  if (new Set([cfg.rtmpPort, cfg.apiPort]).size < 2) throw new Error('rtmpPort and apiPort must differ (both are TCP)')
  if (!/^[a-z0-9_-]{1,64}$/.test(cfg.path)) throw new Error(`path "${cfg.path}" must match [a-z0-9_-]{1,64}`)
  const a = (p: number): string => `${cfg.host}:${p}`
  return ['logLevel: info', 'rtsp: no', 'hls: no', 'webrtc: no', 'metrics: no', 'pprof: no', 'playback: no',
    'api: yes', `apiAddress: ${a(cfg.apiPort)}`, 'rtmp: yes', `rtmpAddress: ${a(cfg.rtmpPort)}`, 'srt: yes', `srtAddress: ${a(cfg.srtPort)}`,
    'paths:', `  ${cfg.path}:`, ''].join('\n')
}

const DEFAULT_ON = ['rtsp', 'rtmp', 'hls', 'webrtc', 'srt']
const SWITCHES = [...DEFAULT_ON, 'api', 'metrics', 'pprof', 'playback']
/** Errors in a mediamtx.yml (empty = safe): a non-loopback or wildcard *Address, a protocol left at its default-on, an exec hook, or an outward source. */
export function validateConfigText(yaml: string): string[] {
  const errs: string[] = []
  const kv = new Map<string, string>()
  for (const [i, raw] of yaml.split('\n').entries()) {
    const m = /^(\s*)([A-Za-z][A-Za-z0-9]*)\s*:\s*(.*?)\s*(?:#.*)?$/.exec(raw)
    if (!m) continue
    const [, indent = '', key = '', value = ''] = m
    const v = value.replace(/^["']|["']$/g, '')
    if (indent === '') kv.set(key, v)
    if (key.endsWith('Address') && !new RegExp(`^${LOOPBACK.replaceAll('.', '\\.')}:\\d{1,5}$`).test(v)) errs.push(`line ${i + 1}: ${key} "${v}" is not ${LOOPBACK}:<port>`)
    if (key.startsWith('runOn')) errs.push(`line ${i + 1}: ${key} runs a command; the double never execs`)
    if (key === 'source' && v !== 'publisher') errs.push(`line ${i + 1}: source "${v}" pulls from outside; only "publisher" is allowed`)
  }
  for (const s of SWITCHES) {
    const on = kv.get(s)
    if (on === undefined) { if (DEFAULT_ON.includes(s)) errs.push(`${s} is not set and defaults to ON (all interfaces); write "${s}: no"`); continue }
    if (/^(?:yes|true)$/i.test(on) && !kv.has(`${s}Address`)) errs.push(`${s} is on without an explicit ${s}Address (default binds every interface)`)
  }
  return errs
}

export interface Fixture { readonly name: string; readonly protocol: Proto; readonly bytes: number; readonly sha256: string }
export const sha256Hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')
/** Manifest for a recording (use once when capturing; commit the manifest with the file). */
export const fixtureOf = (name: string, protocol: Proto, data: Uint8Array): Fixture => ({ name, protocol, bytes: data.byteLength, sha256: sha256Hex(data) })

/** Every reason a recording cannot be replayed (empty = good): bad manifest, wrong size, wrong checksum. Checked before any socket opens. */
export function checkFixture(data: Uint8Array, f: Fixture): string[] {
  const errs: string[] = []
  if (!/^[a-z0-9._-]{1,64}$/.test(f.name)) errs.push('fixture name must match [a-z0-9._-]{1,64}')
  if (f.protocol !== 'rtmp' && f.protocol !== 'srt') errs.push('fixture protocol must be rtmp or srt')
  if (!Number.isInteger(f.bytes) || f.bytes < 1 || f.bytes > MAX_FIXTURE_BYTES) errs.push(`manifest bytes must be 1..${MAX_FIXTURE_BYTES}`)
  if (!/^[0-9a-f]{64}$/.test(f.sha256)) errs.push('manifest sha256 must be 64 lowercase hex')
  if (data.byteLength !== f.bytes) errs.push(`size ${data.byteLength} != manifest ${f.bytes}`)
  else if (errs.length === 0 && sha256Hex(data) !== f.sha256) errs.push(`sha256 ${sha256Hex(data).slice(0, 12)}... != manifest ${f.sha256.slice(0, 12)}...`)
  return errs
}
export function loadFixture(file: string, f: Fixture): Buffer {
  const data = readFileSync(file)
  const errs = checkFixture(data, f)
  if (errs.length > 0) throw new Error(`fixture "${f.name}" refused: ${errs.join('; ')}`)
  return data
}

export type EventType = 'listening' | 'publishing' | 'ready' | 'unavailable' | 'drop' | 'stall' | 'closed'
export interface MediaEvent { readonly type: EventType; readonly line: number; readonly proto: string | null; readonly path: string | null; readonly addr: string | null; readonly count: number; readonly text: string }
const RULES: readonly { readonly type: EventType; readonly re: RegExp }[] = [
  { type: 'listening', re: /\[(\w+)\] (?:listener opened|started with listeners?) on (.+)$/ }, // any protocol: a wildcard one is refused
  { type: 'publishing', re: /\[(RTMP|SRT)\] \[conn [^\]]+\] is publishing to path '([^']+)'/ },
  { type: 'ready', re: /\[path ([^\]]+)\] stream is available and online/ },
  { type: 'unavailable', re: /\[path ([^\]]+)\] stream is not available anymore/ },
  { type: 'drop', re: /(?:\[path ([^\]]+)\] )?(\d+) (?:RTP )?packets? (?:lost|dropped)/i },
  { type: 'stall', re: /\[(RTMP|SRT)\] \[conn [^\]]+\] closed: (?:timed out|deadline exceeded|write queue is full)/ },
  { type: 'closed', re: /\[(RTMP|SRT)\] \[conn [^\]]+\] closed/ },
]
/** One event per recognised line, in order; unrecognised lines are ignored. */
export function parseEvents(log: string | readonly string[]): MediaEvent[] {
  const lines = typeof log === 'string' ? log.split('\n') : log
  const out: MediaEvent[] = []
  for (const [i, text] of lines.entries()) {
    for (const { type, re } of RULES) {
      const m = re.exec(text)
      if (!m) continue
      const g1 = m[1] ?? null, g2 = m[2] ?? null
      const e = (over: Partial<MediaEvent>): MediaEvent => ({ type, line: i + 1, proto: null, path: null, addr: null, count: 0, text, ...over })
      if (type === 'listening') for (const a of (g2 ?? '').split(', ')) out.push(e({ proto: g1, addr: a.split(' ')[0] ?? null }))
      else if (type === 'publishing') out.push(e({ proto: g1, path: g2 }))
      else if (type === 'ready' || type === 'unavailable') out.push(e({ path: g1 }))
      else if (type === 'drop') out.push(e({ path: g1, count: Number(g2) }))
      else out.push(e({ proto: g1 }))
      break
    }
  }
  return out
}

export interface Summary { readonly ready: boolean; readonly publishing: number; readonly drops: number; readonly stalls: number; readonly nonLoopback: readonly string[]; readonly healthy: boolean }
/** Healthy = a stream came up, drops within budget, no stall, and every listener the process announced is on loopback. */
export function summarize(events: readonly MediaEvent[], opts: { readonly maxDrops?: number } = {}): Summary {
  const drops = events.reduce((n, e) => n + (e.type === 'drop' ? e.count : 0), 0)
  const stalls = events.filter((e) => e.type === 'stall').length
  const nonLoopback = events.filter((e) => e.type === 'listening' && !(e.addr ?? '').startsWith(`${LOOPBACK}:`)).map((e) => e.addr ?? '?')
  const ready = events.some((e) => e.type === 'ready')
  return { ready, publishing: events.filter((e) => e.type === 'publishing').length, drops, stalls, nonLoopback, healthy: ready && drops <= (opts.maxDrops ?? 0) && stalls === 0 && nonLoopback.length === 0 }
}

/** Deterministic pseudo-recording (xorshift32): same seed, same bytes. Stand-in for a captured session in tests and CI. */
export function syntheticRecording(seed: number, bytes: number): Buffer {
  const out = Buffer.alloc(bytes)
  let x = (seed >>> 0) || 1
  for (let i = 0; i < bytes; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; out[i] = x & 0xff }
  return out
}
