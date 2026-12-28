// cap-proxy: the phantom-credential capability proxy. It runs OUTSIDE a sandbox and listens on one Unix socket; the
// sandboxed child holds only opaque phantom tokens (PHANTOM_CAP_<hex>) and the socket path, never a real secret.
// A request is an absolute-form HTTP request (`GET https://api.example/v1/x`) carrying one phantom token in any
// header. It is forwarded only when a declared rule grants it: same scheme, host and port, a listed method, a path
// matching the rule's segment-bounded prefix (no matrix params, dot/empty segments, malformed % or encoded slashes),
// and a resolved address that is public (private and loopback only when allowPrivate is set; link-local and cloud
// metadata never). Only then is the phantom header replaced by the real one. Everything else is answered 403 with a
// reason and no secret. Upstream is forced to accept-encoding: identity, compressed responses fail closed 502, and
// echoed secrets (raw, URL-encoded, or 3-phase Base64/Base64URL) are redacted from headers and bodies.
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
const MIN_B64_NEEDLE = 8
const REDACTED = Buffer.from('[REDACTED]')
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

const rawPathOf = (target: string): string => {
  const schemeEnd = target.indexOf('://')
  const afterAuth = schemeEnd >= 0 ? target.indexOf('/', schemeEnd + 3) : -1
  if (afterAuth < 0) return '/'
  const rest = target.slice(afterAuth)
  const cut = rest.search(/[?#]/)
  return cut < 0 ? rest : rest.slice(0, cut)
}

const prefixMatches = (pathname: string, prefix: string): boolean => {
  if (prefix === '/') return pathname.startsWith('/')
  if (prefix.endsWith('/')) return pathname.startsWith(prefix)
  return pathname === prefix || pathname.startsWith(`${prefix}/`)
}

const pathAllowed = (target: string, pathname: string, prefix: string): boolean => {
  if (/%2e|%2f|%5c|%00|\\|\0/i.test(target)) return false
  const raw = rawPathOf(target)
  if (/;|%3b/i.test(raw) || /%(?![0-9a-f]{2})/i.test(raw)) return false
  if (raw.includes('//') || /(?:^|\/)\.\.?(?:\/|$)/.test(raw)) return false
  return prefixMatches(pathname, prefix)
}

const b64Interior = (raw: Buffer, pad: number, encoding: 'base64' | 'base64url'): string => {
  const full = Buffer.concat([Buffer.alloc(pad), raw]).toString(encoding).replace(/=+$/, '')
  const start = pad === 0 ? 0 : pad + 1
  const end = (pad + raw.length) % 3 === 0 ? full.length : full.length - 1
  return end > start ? full.slice(start, end) : ''
}

const secretNeedles = (secret: string): Buffer[] => {
  if (secret.length === 0) return []
  const raw = Buffer.from(secret, 'utf8')
  const seen = new Set<string>([secret])
  const enc = encodeURIComponent(secret)
  const rfc3986 = enc.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  for (const v of [enc, rfc3986]) {
    seen.add(v)
    seen.add(v.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()))
  }
  if (raw.length >= 6) {
    for (const encoding of ['base64', 'base64url'] as const) {
      const exact = raw.toString(encoding).replace(/=+$/, '')
      if (exact.length >= MIN_B64_NEEDLE) seen.add(exact)
      for (const pad of [0, 1, 2]) {
        const inner = b64Interior(raw, pad, encoding)
        if (inner.length >= MIN_B64_NEEDLE) seen.add(inner)
      }
    }
  }
  return [...seen].filter((s) => s.length > 0).map((s) => Buffer.from(s, 'utf8')).toSorted((a, b) => b.length - a.length)
}

const hasAmbiguousFraming = (rawHeaders: readonly string[]): boolean => {
  let cl = 0, te = 0
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = (rawHeaders[i] ?? '').toLowerCase()
    if (name === 'content-length') cl++
    else if (name === 'transfer-encoding') te++
  }
  return cl > 1 || te > 1 || (cl > 0 && te > 0)
}

const connectionHopHeaders = (h: IncomingHttpHeaders | OutgoingHttpHeaders): Set<string> => {
  const extra = new Set<string>()
  const raw = h['connection']
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
  for (const item of list) {
    for (const token of item.split(',')) {
      const name = token.trim().toLowerCase()
      if (name) extra.add(name)
    }
  }
  return extra
}

const isCompressed = (h: IncomingHttpHeaders | OutgoingHttpHeaders): boolean => {
  const raw = h['content-encoding']
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
  for (const item of list) {
    for (const token of item.split(',')) {
      const enc = token.trim().toLowerCase()
      if (enc && enc !== 'identity') return true
    }
  }
  return false
}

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
  if (!pathAllowed(target, url.pathname, rule.pathPrefix)) {
    return { ok: false, reason: `path ${url.pathname} not granted` }
  }
  return { ok: true, rule, url }
}

/** Every occurrence of `secret` (raw, URL-encoded, or 3-phase Base64/Base64URL) in `buf` replaced by [REDACTED]. */
export function redact(buf: Buffer, secret: string): Buffer {
  const needles = secretNeedles(secret)
  if (needles.length === 0 || buf.length === 0) return buf
  const parts: Buffer[] = []
  let from = 0
  while (from < buf.length) {
    let bestAt = -1
    let bestLen = 0
    for (const needle of needles) {
      const at = buf.indexOf(needle, from)
      if (at >= 0 && (bestAt < 0 || at < bestAt || (at === bestAt && needle.length > bestLen))) {
        bestAt = at
        bestLen = needle.length
      }
    }
    if (bestAt < 0) break
    parts.push(buf.subarray(from, bestAt), REDACTED)
    from = bestAt + bestLen
  }
  return parts.length ? Buffer.concat([...parts, buf.subarray(from)]) : buf
}

const redactText = (text: string, secret: string): string => redact(Buffer.from(text, 'utf8'), secret).toString('utf8')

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
      headers: { ...headers, host: v.url.host, 'accept-encoding': 'identity', 'content-length': body.length },
      signal: AbortSignal.timeout(15_000) }, (res) => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (c: Buffer) => {
        size += c.length
        if (size > MAX_BODY) { res.destroy(new Error('upstream response over the cap')); return }
        chunks.push(c)
      })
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
    const deny = (reason: string, status = 403, rule: string | null = null): void => reply(
      status, rule, reason, { 'content-type': 'application/json' },
      Buffer.from(JSON.stringify({ error: 'cap-denied', reason })))
    if (hasAmbiguousFraming(req.rawHeaders)) { req.resume(); deny('ambiguous framing headers'); return }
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
      const reqHop = connectionHopHeaders(req.headers)
      const out: OutgoingHttpHeaders = {}
      for (const [k, val] of Object.entries(req.headers)) {
        if (!HOP.has(k) && !reqHop.has(k) && k !== header.toLowerCase() && !String(val).match(PHANTOM)) out[k] = val
      }
      out[header.toLowerCase()] = `${prefix}${secret}`
      const up = await forward(v, address, method, out, body)
      if (isCompressed(up.headers)) return deny('upstream returned compressed response', 502, v.rule.id)
      const resHop = connectionHopHeaders(up.headers)
      const scrubbed: OutgoingHttpHeaders = {}
      for (const [k, val] of Object.entries(up.headers)) {
        if (HOP.has(k) || resHop.has(k) || val === undefined) continue
        scrubbed[k] = Array.isArray(val) ? val.map((x) => redactText(x, secret)) : redactText(String(val), secret)
      }
      return reply(up.status, v.rule.id, 'granted', scrubbed, redact(up.body, secret))
    }
    run().catch((error: unknown) => {
      const why = error instanceof Error ? error.message : String(error)
      deny(`upstream failed: ${redactText(why, secret)}`)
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
