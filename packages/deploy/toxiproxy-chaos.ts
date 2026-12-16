// toxiproxy-chaos: fault scenarios for RTMP (:1935), HTTP and Postgres drills, as data. Shopify's Toxiproxy is raw TCP: it can
// slow, cut, throttle and reset a connection, not return a 503 for one path (use a route mock for L7 faults).
//   validateScenario(x)  -> exact field errors          plan(s) -> ordered Toxiproxy admin-API calls (the dry run)
//   teardown(s)          -> the calls that undo it        apply(plan, opts) -> runs them through an injected fetch
// Walls (Acme rule 5): chaos only ever targets loopback, private-network or dev.* hosts, and the admin API must be loopback.
import { unreachable } from '../contract/contract.api.ts'

export type Stream = 'upstream' | 'downstream'
export type Fault =
  | { kind: 'latency'; latencyMs: number; jitterMs?: number }
  | { kind: 'bandwidth'; kbPerSec: number }
  | { kind: 'timeout'; ms: number }
  | { kind: 'reset_peer'; afterMs?: number }
  | { kind: 'slow_close'; delayMs: number }
  | { kind: 'down' }
export interface Step { atMs?: number; fault: Fault; stream?: Stream; toxicity?: number }
export interface Scenario { name: string; proxy: { name: string; protocol: 'rtmp' | 'http' | 'pg'; listen: string; upstream: string }; steps: Step[] }
export interface Call { atMs: number; method: 'POST' | 'DELETE'; path: string; body?: Record<string, unknown> }

const DEFAULT_PORT = { rtmp: 1935, http: 80, pg: 5432 } as const
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const nonNeg = (x: unknown): boolean => typeof x === 'number' && Number.isFinite(x) && x >= 0

/** Hosts a drill may touch: loopback, RFC1918, or the dev tree. Everything else, LIVE names included, is refused. */
export function hostAllowed(hostport: string): string | null {
  const m = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(hostport)
  if (!m) return `"${hostport}" is not host:port`
  const host = (m[1] ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  const port = Number(m[2])
  if (port < 1 || port > 65535) return `port ${port} out of range`
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) ? null : `${host} is a public address`
  }
  if (host === 'localhost' || host === '::1' || host.endsWith('.localhost') || host === 'dev.example.com' || host.endsWith('.dev.example.com')) return null
  return `${host} is not loopback, private or dev.*: chaos never touches LIVE`
}

export function validateScenario(x: unknown): { ok: boolean; errors: string[] } {
  const errors: string[] = []
  if (!isObj(x)) return { ok: false, errors: ['scenario must be an object'] }
  if (typeof x['name'] !== 'string' || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(x['name'])) errors.push('name: lowercase letters, digits, dashes')
  const p = x['proxy']
  if (!isObj(p)) errors.push('proxy: missing')
  else {
    if (typeof p['name'] !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,40}$/.test(p['name'])) errors.push('proxy.name: lowercase letters, digits, dashes, underscores')
    if (!['rtmp', 'http', 'pg'].includes(String(p['protocol']))) errors.push('proxy.protocol: rtmp | http | pg')
    for (const k of ['listen', 'upstream'] as const) { const e = typeof p[k] === 'string' ? hostAllowed(p[k]) : 'must be a host:port string'; if (e) errors.push(`proxy.${k}: ${e}`) }
  }
  if (!Array.isArray(x['steps']) || x['steps'].length === 0) errors.push('steps: at least one')
  else for (const [i, s] of (x['steps'] as unknown[]).entries()) {
    const at = `steps[${i}]`
    if (!isObj(s) || !isObj(s['fault'])) { errors.push(`${at}.fault: missing`); continue }
    const f = s['fault']
    if (s['atMs'] !== undefined && !nonNeg(s['atMs'])) errors.push(`${at}.atMs: non-negative number`)
    if (s['toxicity'] !== undefined && !(typeof s['toxicity'] === 'number' && s['toxicity'] >= 0 && s['toxicity'] <= 1)) errors.push(`${at}.toxicity: 0..1`)
    if (s['stream'] !== undefined && s['stream'] !== 'upstream' && s['stream'] !== 'downstream') errors.push(`${at}.stream: upstream | downstream`)
    const need = (k: string): void => { if (!nonNeg(f[k])) errors.push(`${at}.fault.${k}: non-negative number`) }
    switch (f['kind']) {
      case 'latency': need('latencyMs'); if (f['jitterMs'] !== undefined) need('jitterMs'); break
      case 'bandwidth': need('kbPerSec'); break
      case 'timeout': need('ms'); break
      case 'slow_close': need('delayMs'); break
      case 'reset_peer': if (f['afterMs'] !== undefined) need('afterMs'); break
      case 'down': break
      default: errors.push(`${at}.fault.kind: latency | bandwidth | timeout | reset_peer | slow_close | down (got ${String(f['kind'])})`)
    }
  }
  return { ok: errors.length === 0, errors }
}

const toxic = (f: Exclude<Fault, { kind: 'down' }>): { type: string; attributes: Record<string, number> } => {
  switch (f.kind) {
    case 'latency': return { type: 'latency', attributes: { latency: f.latencyMs, jitter: f.jitterMs ?? 0 } }
    case 'bandwidth': return { type: 'bandwidth', attributes: { rate: f.kbPerSec } }
    case 'timeout': return { type: 'timeout', attributes: { timeout: f.ms } }
    case 'reset_peer': return { type: 'reset_peer', attributes: { timeout: f.afterMs ?? 0 } }
    case 'slow_close': return { type: 'slow_close', attributes: { delay: f.delayMs } }
    default: return unreachable(f, 'toxiproxy-chaos: a fault kind with no toxic')
  }
}

export function plan(s: Scenario): Call[] {
  const v = validateScenario(s)
  if (!v.ok) throw new Error(`toxiproxy-chaos: invalid scenario: ${v.errors.join('; ')}`)
  const p = `/proxies/${s.proxy.name}`
  const calls: Call[] = [{ atMs: 0, method: 'POST', path: '/proxies', body: { name: s.proxy.name, listen: s.proxy.listen, upstream: s.proxy.upstream, enabled: true } }]
  for (const [i, st] of s.steps.entries()) {
    const atMs = st.atMs ?? 0
    if (st.fault.kind === 'down') { calls.push({ atMs, method: 'POST', path: p, body: { enabled: false } }); continue }
    const t = toxic(st.fault)
    calls.push({ atMs, method: 'POST', path: `${p}/toxics`, body: { name: `${st.fault.kind}_${i}`, type: t.type, stream: st.stream ?? 'downstream', toxicity: st.toxicity ?? 1, attributes: t.attributes } })
  }
  return calls.toSorted((a, b) => a.atMs - b.atMs)
}
export const teardown = (s: Scenario): Call[] => [{ atMs: 0, method: 'DELETE', path: `/proxies/${s.proxy.name}` }]

export interface ApplyOpts { baseUrl?: string; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> }
export async function apply(calls: Call[], o: ApplyOpts = {}): Promise<number[]> {
  const base = new URL(o.baseUrl ?? 'http://127.0.0.1:8474')
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)) throw new Error(`toxiproxy-chaos: the admin API must be loopback, got ${base.hostname}`)
  const f = o.fetch ?? fetch, sleep = o.sleep ?? ((ms) => new Promise<void>((r) => { setTimeout(r, ms) }))
  const statuses: number[] = []
  // The timeline is strictly ordered (each call waits for the previous one's answer): one bounded pass over the plan,
  // each call under its own 10 s deadline.
  let at = 0
  for (const c of calls) {
    if (c.atMs > at) await sleep(c.atMs - at)
    const init: RequestInit = { method: c.method, headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000) }
    if (c.body) init.body = JSON.stringify(c.body)
    const r = await f(new URL(c.path, base), init)
    statuses.push(r.status)
    if (r.status >= 300) throw new Error(`toxiproxy-chaos: ${c.method} ${c.path} -> ${r.status}`)
    at = Math.max(at, c.atMs)
  }
  return statuses
}

/** The three drills Acme runs first. Ports follow the protocol; upstream is the DEV service under test. */
export const PRESETS = {
  rtmpDrop: (upstream = '127.0.0.1:19350'): Scenario => ({ name: 'rtmp-drop', proxy: { name: 'rtmp', protocol: 'rtmp', listen: `127.0.0.1:${DEFAULT_PORT.rtmp}`, upstream }, steps: [{ atMs: 2000, fault: { kind: 'reset_peer' } }, { atMs: 8000, fault: { kind: 'down' } }] }),
  pgSlow: (upstream = '127.0.0.1:15432'): Scenario => ({ name: 'pg-slow', proxy: { name: 'pg', protocol: 'pg', listen: `127.0.0.1:${DEFAULT_PORT.pg}`, upstream }, steps: [{ fault: { kind: 'latency', latencyMs: 300, jitterMs: 100 } }, { atMs: 5000, fault: { kind: 'bandwidth', kbPerSec: 8 } }] }),
  httpHang: (upstream = '127.0.0.1:18080'): Scenario => ({ name: 'http-hang', proxy: { name: 'http', protocol: 'http', listen: '127.0.0.1:8080', upstream }, steps: [{ fault: { kind: 'timeout', ms: 0 }, stream: 'downstream' }] }),
}
