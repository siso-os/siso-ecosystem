// cap-proxy: the phantom-credential capability proxy. It runs OUTSIDE a sandbox and listens on one Unix socket; the
// sandboxed child holds only opaque phantom tokens (PHANTOM_CAP_<hex>) and the socket path, never a real secret.
// A request is an absolute-form HTTP request (`GET https://api.example/v1/x`) carrying one phantom token in any
// header. It is forwarded only when a declared rule grants it: same scheme, host and port, a listed method, a path
// under the rule's prefix (no encoded dots or slashes), and a resolved address that is public (private and loopback
// only when the rule says allowPrivate; link-local and cloud metadata never). Only then is the phantom header
// replaced by the real one. Everything else is answered 403 with a reason and no secret. The real secret is also
// redacted from any response the upstream echoes (accept-encoding is dropped, so it is plain), never seen by the child.
import { randomBytes } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { rmSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'

export interface CapRule {
  readonly id: string; readonly scheme?: 'http' | 'https'; readonly host: string; readonly port?: number
  readonly methods: readonly string[]; readonly pathPrefix: string
  readonly inject: { readonly header: string; readonly prefix?: string; readonly secret: string }
  readonly allowPrivate?: boolean
}
export type Verdict = { readonly ok: true; readonly rule: CapRule; readonly url: URL }
  | { readonly ok: false; readonly reason: string }
export interface CapLogEntry {
  readonly rule: string | null; readonly method: string; readonly target: string
  readonly status: number; readonly reason: string
}
export interface CapProxy {
  readonly socketPath: string; readonly tokens: Readonly<Record<string, string>>; readonly log: readonly CapLogEntry[]
  close(): Promise<void>
}

export const PHANTOM = /PHANTOM_CAP_[0-9a-f]{32}/g
const MAX_BODY = 8 * 1024 * 1024
const HOP = new Set(['connection', 'keep-alive', 'proxy-authorization', 'proxy-connection', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'host', 'content-length', 'accept-encoding'])
const METADATA_HOSTS = new Set(['metadata', 'metadata.google.internal', 'instance-data', 'metadata.azure.internal'])

// Address ranges matched on the parsed bytes, so no spelling of an address slips past (`::ffff:a9fe:a9fe` is 169.254.169.254).
// BlockList already reads an IPv4-mapped address as IPv4; the NAT64 prefix is added here, because an IPv6-only network
// turns 64:ff9b::a9fe:a9fe into a real call to the metadata service. Ranges compared with T3 Code's hostClassification.ts.
const ranges = (v4: readonly string[], v6: readonly string[]): BlockList => {
  const list = new BlockList()
  const add = (cidr: string, extra: number, before: string, family: 'ipv4' | 'ipv6'): void => {
    const [net = '', bits = ''] = cidr.split('/')
    list.addSubnet(before + net, Number(bits) + extra, family)
  }
  for (const c of v4) { add(c, 0, '', 'ipv4'); add(c, 96, '64:ff9b::', 'ipv6') }
  for (const c of v6) add(c, 0, '', 'ipv6')
  return list
}
const METADATA_RANGES = ranges(['169.254.0.0/16'], ['fe80::/10', 'fd00:ec2::254/128'])
/** Loopback, RFC 1918, CGNAT, benchmark, multicast; then ::/96 (unspecified, ::1), local NAT64, 6to4, unique-local, site-local. */
const PRIVATE_RANGES = ranges(
  ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/3'],
  ['::/96', '64:ff9b:1::/48', '2002::/16', 'fc00::/7', 'fec0::/10', 'ff00::/8'])

/** public, private (anything not routed on the internet, and anything that is not an address) or metadata (link-local). */
export function addressClass(ip: string): 'public' | 'private' | 'metadata' {
  const address = ip.replace(/%.*$/, '')
  const version = isIP(address)
  if (version === 0) return 'private'
  const family = version === 4 ? 'ipv4' : 'ipv6'
  if (METADATA_RANGES.check(address, family)) return 'metadata'
  return PRIVATE_RANGES.check(address, family) ? 'private' : 'public'
}

const headerText = (h: IncomingHttpHeaders): string => Object.values(h).flat().join('\n')

/** The policy decision for one request, before DNS: token, scheme, host, port, method and path. */
export function decide(rules: readonly CapRule[], tokens: ReadonlyMap<string, string>, method: string, target: string,
  headers: IncomingHttpHeaders): Verdict {
  const found = new Set(headerText(headers).match(PHANTOM) ?? [])
  if (found.size > 1) return { ok: false, reason: 'more than one phantom token' }
  if (found.size === 0) return { ok: false, reason: 'no phantom capability token' }
  const rule = rules.find((r) => r.id === tokens.get([...found][0] ?? ''))
  if (!rule) return { ok: false, reason: 'unknown phantom token' }
  let url: URL
  try { url = new URL(target) } catch { return { ok: false, reason: 'the request target must be an absolute URL' } }
  const scheme = rule.scheme ?? 'https'
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
  if (url.protocol !== `${scheme}:` || url.username || url.password) {
    return { ok: false, reason: `scheme ${url.protocol} not granted` }
  }
  if (url.hostname.toLowerCase() !== rule.host.toLowerCase() || METADATA_HOSTS.has(url.hostname.toLowerCase())) {
    return { ok: false, reason: `host ${url.hostname} not granted` }
  }
  if (port !== (rule.port ?? (scheme === 'https' ? 443 : 80))) return { ok: false, reason: `port ${port} not granted` }
  if (!rule.methods.map((m) => m.toUpperCase()).includes(method.toUpperCase())) {
    return { ok: false, reason: `method ${method} not granted` }
  }
  if (/%2e|%2f|%5c|\\/i.test(target) || !url.pathname.startsWith(rule.pathPrefix)) {
    return { ok: false, reason: `path ${url.pathname} not granted` }
  }
  return { ok: true, rule, url }
}

/** Every occurrence of `secret` in `buf` replaced by [REDACTED]. */
export function redact(buf: Buffer, secret: string): Buffer {
  const needle = Buffer.from(secret)
  if (needle.length === 0) return buf
  const parts: Buffer[] = []
  let from = 0
  for (let at = buf.indexOf(needle); at >= 0; at = buf.indexOf(needle, from)) {
    parts.push(buf.subarray(from, at), Buffer.from('[REDACTED]'))
    from = at + needle.length
  }
  return parts.length ? Buffer.concat([...parts, buf.subarray(from)]) : buf
}

const readBody = (req: IncomingMessage): Promise<Buffer | null> => new Promise((done) => {
  const chunks: Buffer[] = []
  let size = 0
  req.on('data', (c: Buffer) => { size += c.length; if (size <= MAX_BODY) chunks.push(c) })
  req.on('end', () => done(size > MAX_BODY ? null : Buffer.concat(chunks)))
  req.on('error', () => done(null))
})

interface Upstream { readonly status: number; readonly headers: OutgoingHttpHeaders; readonly body: Buffer }
function forward(v: { rule: CapRule; url: URL }, address: string, method: string, headers: OutgoingHttpHeaders,
  body: Buffer): Promise<Upstream> {
  const send = v.url.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise((done, fail) => {
    const req = send({ host: address, port: v.url.port || undefined, servername: v.url.hostname, method,
      path: `${v.url.pathname}${v.url.search}`,
      headers: { ...headers, host: v.url.host, 'content-length': body.length },
      signal: AbortSignal.timeout(15_000) }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => done({ status: res.statusCode ?? 502, headers: res.headers, body: Buffer.concat(chunks) }))
      res.on('error', fail)
    })
    req.on('error', fail)
    req.end(body)
  })
}

/** Start the proxy on `socketPath`: one fresh phantom token per rule, in `tokens` by rule id. */
export function startCapProxy(socketPath: string, rules: readonly CapRule[]): Promise<CapProxy> {
  const tokens: Record<string, string> = {}
  for (const r of rules) tokens[r.id] = `PHANTOM_CAP_${randomBytes(16).toString('hex')}`
  const byToken = new Map(Object.entries(tokens).map(([id, t]) => [t, id]))
  const log: CapLogEntry[] = []
  const server = createServer((req, res) => {
    const method = req.method ?? 'GET', target = req.url ?? ''
    const reply = (status: number, rule: string | null, reason: string, h: OutgoingHttpHeaders, body: Buffer): void => {
      log.push({ rule, method, target: target.replace(PHANTOM, 'PHANTOM_CAP_*'), status, reason })
      res.writeHead(status, { ...h, 'content-length': body.length }).end(body)
    }
    const deny = (reason: string): void => reply(403, null, reason, { 'content-type': 'application/json' },
      Buffer.from(JSON.stringify({ error: 'cap-denied', reason })))
    const v = decide(rules, byToken, method, target, req.headers)
    if (!v.ok) { req.resume(); deny(v.reason); return }
    const { secret, header, prefix = '' } = v.rule.inject
    const run = async (): Promise<void> => {
      const body = await readBody(req)
      if (body === null) return deny('request body over the cap')
      const host = v.url.hostname.replace(/^\[|\]$/g, '')
      const address = isIP(host) ? host : (await lookup(host)).address
      const cls = addressClass(address)
      if (cls === 'metadata' || (cls === 'private' && v.rule.allowPrivate !== true)) {
        return deny(`address ${address} is ${cls}`)
      }
      const out: OutgoingHttpHeaders = {}
      for (const [k, val] of Object.entries(req.headers)) {
        if (!HOP.has(k) && k !== header.toLowerCase() && !String(val).match(PHANTOM)) out[k] = val
      }
      out[header.toLowerCase()] = `${prefix}${secret}`
      const up = await forward(v, address, method, out, body)
      const scrubbed = Object.fromEntries(Object.entries(up.headers).filter(([k]) => !HOP.has(k))
        .map(([k, val]) => [k, String(val).replaceAll(secret, '[REDACTED]')]))
      return reply(up.status, v.rule.id, 'granted', scrubbed, redact(up.body, secret))
    }
    run().catch((error: unknown) => {
      const why = error instanceof Error ? error.message : String(error)
      deny(`upstream failed: ${why.replaceAll(secret, '[REDACTED]')}`)
    })
  })
  return new Promise((done, fail) => {
    server.once('error', fail)
    server.listen(socketPath, () => done({
      socketPath, tokens, log,
      close: () => new Promise((closed) => {
        server.close(() => { rmSync(socketPath, { force: true }); closed() })
        server.closeAllConnections()
      }),
    }))
  })
}
