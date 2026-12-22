// swarm-and-shadow: four DEV-side multipliers. None of them reports green for a tool it could not run, and none of
// them can be pointed at LIVE.
//   swarm   mergiraf (syntax-aware merge driver) + jj (Jujutsu) for many agents on one repo. `swarm doctor` says
//           INSTALLED / MISSING / BROKEN per tool and exits 1 when a required one is not runnable; `swarm config`
//           writes the .gitattributes line, the git merge-driver stanza with every placeholder mergiraf documents
//           (merge.conflictStyle diff3), and jj's ui.conflict-marker-style = "git" (mergiraf needs git markers) with
//           ui.merge-editor = "mergiraf"; `swarm plan` prints one workspace per agent (jj workspace add / git worktree).
//   obi     OpenTelemetry eBPF Instrumentation (config v1 names) for Go and Node services and their Postgres client
//           calls: OTEL_EBPF_OPEN_PORT selection, W3C traceparent propagation (context_propagation: all), OTLP only to
//           a collector on 127.0.0.1, and that collector's redaction processor as an ALLOWLIST, so no db.query.text,
//           url.full/path/query, client.address, user agent, header or end-user id leaves the box (zero PII).
//   shadow  a read-only shadow mirror, NGINX `mirror` or a Cloudflare Worker with ctx.waitUntil. Structurally GET and
//           HEAD only; bodies, cookies and Authorization are never forwarded; the shadow target must be loopback or the
//           DEV host, so a LIVE (or unknown) target is refused when generating and by the validators. `shadow diff`
//           GETs both sides, suppresses timestamps, UUIDs and request ids, and fails on status, schema or money drift
//           (integer minor units: 1 cent is a failure).
//   fuzz    planNightlyFuzz: Schemathesis 4 (`st run`) and Bombadil (`bombadil browser test`), DEV only. Every URL goes
//           through the drill-origin guard (loopback or the DEV host; the 31 LIVE-lookalike vectors in the tests are
//           refused) and every creator must be a drill creator, or the whole plan is refused and nothing launches.
// Exit codes: 0 ok, 1 findings (drift, a required tool missing, a failed fuzz step), 2 usage or REFUSED.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, writeFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseJson, textOf } from '../contract/contract.api.ts'
import { probeTool, type ToolProbe } from '../host/index.ts'

export class Refused extends Error {}

// -------------------------------------------------------------------------------------------- the LIVE guard
/** LIVE is `apex` and every host under it, except `devHost` and the hosts under that. */
export interface HostPolicy { readonly apex: string; readonly devHost: string }
export const DEFAULT_POLICY: HostPolicy = { apex: 'acme.example', devHost: 'dev.acme.example' }
export type OriginKind = 'loopback' | 'dev' | 'live' | 'other' | 'invalid'
export interface Verdict { readonly allowed: boolean; readonly kind: OriginKind; readonly host: string; readonly reason: string }

/** Judged with the WHATWG URL parser on the host a client would really connect to: userinfo tricks, trailing dots,
 *  case, decimal/hex IPv4 and lookalike suffixes all resolve before the decision. */
export function classifyOrigin(raw: string, policy: HostPolicy = DEFAULT_POLICY): Verdict {
  let u: URL
  try { u = new URL(raw) } catch { return { allowed: false, kind: 'invalid', host: '', reason: `"${raw}" is not an absolute URL` } }
  const host = u.hostname.toLowerCase().replace(/\.+$/, '')
  const no = (kind: OriginKind, reason: string): Verdict => ({ allowed: false, kind, host, reason })
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return no('invalid', `protocol ${u.protocol} is not http(s)`)
  if (u.username !== '' || u.password !== '') return no('invalid', 'credentials in the URL are refused (userinfo can disguise the real host)')
  const apex = policy.apex.toLowerCase(), dev = policy.devHost.toLowerCase()
  if (host === apex || host.endsWith(`.${apex}`)) {
    if (host === dev || host.endsWith(`.${dev}`)) return { allowed: true, kind: 'dev', host, reason: 'DEV drill host' }
    return no('live', `${host} is LIVE (or a non-DEV host under ${apex})`)
  }
  if (/^127\.\d+\.\d+\.\d+$/.test(host) || host === 'localhost' || host.endsWith('.localhost') || host === '[::1]') return { allowed: true, kind: 'loopback', host, reason: 'loopback' }
  return no('other', `${host === '' ? '(empty host)' : host} is neither loopback nor ${dev}`)
}

export function assertDrillOrigin(raw: string, policy: HostPolicy = DEFAULT_POLICY): Verdict {
  const v = classifyOrigin(raw, policy)
  if (!v.allowed) throw new Refused(`REFUSED ${raw === '' ? '(empty)' : raw}: ${v.reason}`)
  return v
}

export const DRILL_CREATOR = /^drill-[a-z0-9][a-z0-9-]{0,40}$/
export function assertDrillCreator(id: string): void {
  if (!DRILL_CREATOR.test(id)) throw new Refused(`REFUSED creator "${id}": only drill creators (drill-<name>) may be fuzzed`)
}

// ------------------------------------------------------------------------------------------- swarm (mergiraf + jj)
export const MERGIRAF_DRIVER = 'mergiraf merge --git %O %A %B -s %S -x %X -y %Y -p %P -l %L'
export const GIT_MIN_FOR_MERGIRAF = [2, 44, 0] as const
export const SWARM_TOOLS = ['git', 'mergiraf', 'jj'] as const
export interface SwarmDoctor { readonly rows: readonly ToolProbe[]; readonly problems: readonly string[]; readonly ok: boolean }

const versionOf = (s: string | null): number[] | null => {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(s ?? '')
  return m === null ? null : [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)]
}
const atLeast = (v: readonly number[], min: readonly number[]): boolean => {
  for (let i = 0; i < min.length; i++) if ((v[i] ?? 0) !== (min[i] ?? 0)) return (v[i] ?? 0) > (min[i] ?? 0)
  return true
}

/** INSTALLED / MISSING / BROKEN for git, mergiraf and jj. A required tool that is not INSTALLED is a problem. */
export function swarmDoctor(require: readonly string[], env: NodeJS.ProcessEnv = process.env): SwarmDoctor {
  const rows = SWARM_TOOLS.map((t) => probeTool(t, { env }))
  const problems: string[] = []
  for (const r of rows) {
    if (require.includes(r.tool) && r.status !== 'INSTALLED') problems.push(`${r.tool} is required but ${r.status}: ${r.detail}`)
  }
  const git = rows.find((r) => r.tool === 'git')
  const gv = versionOf(git?.version ?? null)
  if (git?.status === 'INSTALLED' && gv !== null && !atLeast(gv, GIT_MIN_FOR_MERGIRAF) && require.includes('mergiraf')) {
    problems.push(`git ${gv.join('.')} is older than ${GIT_MIN_FOR_MERGIRAF.join('.')}, which mergiraf's merge driver needs`)
  }
  for (const want of require) if (!(SWARM_TOOLS as readonly string[]).includes(want)) problems.push(`unknown tool ${want} (known: ${SWARM_TOOLS.join(', ')})`)
  return { rows, problems, ok: problems.length === 0 }
}

/** The swarm configuration files. `languages` is `mergiraf languages --gitattributes` output when mergiraf is installed;
 *  without it the documented catch-all `* merge=mergiraf` is used (mergiraf falls back to a line merge). */
export function renderSwarmConfig(languages: string | null = null): Record<string, string> {
  const attrs = languages !== null && languages.trim() !== '' ? languages.trim() : '* merge=mergiraf'
  for (const line of attrs.split('\n')) {
    if (!/^\S+\s+merge=mergiraf$/.test(line.trim())) throw new Refused(`unexpected gitattributes line from mergiraf: ${line.slice(0, 80)}`)
  }
  return {
    'swarm/gitattributes': `# mergiraf: syntax-aware merges for parallel agents (append to .gitattributes)\n${attrs}\n`,
    'swarm/gitconfig': `# include from .git/config: [include] path = <this file>\n[merge "mergiraf"]\n\tname = mergiraf\n\tdriver = ${MERGIRAF_DRIVER}\n[merge]\n\tconflictStyle = diff3\n`,
    'swarm/jj-config.toml': '# jj: mergiraf reads git-style conflict markers; jj ships a mergiraf merge tool, used by `jj resolve`\n[ui]\nconflict-marker-style = "git"\nmerge-editor = "mergiraf"\n',
  }
}

export function validateSwarmConfig(files: Readonly<Record<string, string>>): string[] {
  const problems: string[] = []
  const cfg = files['swarm/gitconfig'] ?? ''
  if (!cfg.includes(`driver = ${MERGIRAF_DRIVER}\n`)) problems.push('gitconfig: the mergiraf driver line is not the documented one (all of %O %A %B %S %X %Y %P %L)')
  if (!/conflictStyle = diff3\n/.test(cfg)) problems.push('gitconfig: merge.conflictStyle must be diff3 (zdiff3 breaks mergiraf parsing; merge lacks the base)')
  if (!/^\S+\s+merge=mergiraf$/m.test(files['swarm/gitattributes'] ?? '')) problems.push('gitattributes: no merge=mergiraf line')
  const jj = files['swarm/jj-config.toml'] ?? ''
  if (!/^conflict-marker-style = "git"$/m.test(jj)) problems.push('jj: ui.conflict-marker-style must be "git" for mergiraf')
  if (!/^merge-editor = "mergiraf"$/m.test(jj)) problems.push('jj: ui.merge-editor is not mergiraf')
  return problems
}

/** One isolated workspace per agent (never run here: printed for the operator or the swarm runner). */
export function swarmPlan(agents: number, vcs: 'jj' | 'git', repoName: string, base: string): string[][] {
  if (!Number.isInteger(agents) || agents < 1 || agents > 64) throw new Refused('agents must be 1..64')
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(repoName) || !/^[A-Za-z0-9._/@^~-]{1,128}$/.test(base) || base.startsWith('-')) throw new Refused('repo name or base is not a plain name')
  return Array.from({ length: agents }, (_, i) => {
    const name = `agent-${i + 1}`
    return vcs === 'jj' ? ['jj', 'workspace', 'add', '--name', name, '-r', base, `../${repoName}-${name}`] : ['git', 'worktree', 'add', '-b', `swarm/${name}`, `../${repoName}-${name}`, base]
  })
}

// ------------------------------------------------------------------------------------------------- YAML out
const YAML_RESERVED = new Set(['y', 'n', 'yes', 'no', 'on', 'off', 'true', 'false', 'null', '~'])
const yamlKey = (k: string): string => (/^[A-Za-z_][A-Za-z0-9_./-]*$/.test(k) && !YAML_RESERVED.has(k.toLowerCase()) ? k : JSON.stringify(k))
const yamlScalar = (v: unknown): string => (typeof v === 'string' ? JSON.stringify(v) : typeof v === 'number' || typeof v === 'boolean' ? String(v) : 'null')
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Block YAML for plain data: every string double-quoted (JSON escapes are YAML escapes), reserved keys quoted. */
export function toYaml(v: unknown, indent = 0): string {
  const pad = ' '.repeat(indent)
  if (Array.isArray(v)) {
    if (v.length === 0) return `${pad}[]\n`
    return v.map((item) => {
      if (isObj(item) && Object.keys(item).length > 0) return `${pad}- ${toYaml(item, indent + 2).slice(indent + 2)}`
      if (Array.isArray(item) && item.length > 0) return `${pad}-\n${toYaml(item, indent + 2)}`
      return `${pad}- ${isObj(item) ? '{}' : Array.isArray(item) ? '[]' : yamlScalar(item)}\n`
    }).join('')
  }
  if (isObj(v)) {
    const keys = Object.keys(v)
    if (keys.length === 0) return `${pad}{}\n`
    return keys.map((k) => {
      const val = v[k]
      if ((isObj(val) && Object.keys(val).length > 0) || (Array.isArray(val) && val.length > 0)) return `${pad}${yamlKey(k)}:\n${toYaml(val, indent + 2)}`
      return `${pad}${yamlKey(k)}: ${isObj(val) ? '{}' : Array.isArray(val) ? '[]' : yamlScalar(val)}\n`
    }).join('')
  }
  return `${pad}${yamlScalar(v)}\n`
}

// ------------------------------------------------------------------------------------------------- OBI
export interface ObiService { readonly name: string; readonly lang: 'go' | 'node'; readonly port: number }
export interface ObiSpec {
  readonly services: readonly ObiService[]
  /** Route templates (e.g. /orders/{id}); anything unmatched is reported as a wildcard, never as the raw path. */
  readonly routes: readonly string[]
  /** Where the local collector sends redacted telemetry: an https OTLP/HTTP URL, a loopback URL, or 'none' (debug counts). */
  readonly upstream: string
}
/** Span and metric attributes that may identify a person or carry user data: never allowed out of the box. */
export const PII_KEYS = [
  'db.query.text', 'db.statement', 'url.full', 'url.path', 'url.query', 'url.original', 'client.address', 'client.port', 'source.address',
  'network.peer.address', 'user_agent.original', 'enduser.id', 'enduser.role', 'enduser.scope', 'user.id', 'user.email', 'user.name', 'user.full_name',
  'http.request.header', 'http.response.header', 'http.request.body', 'http.response.body',
] as const
/** The allowlist the collector keeps (OpenTelemetry semantic conventions, no user data). */
export const ALLOWED_KEYS = [
  'http.request.method', 'http.response.status_code', 'http.route', 'url.scheme', 'server.address', 'server.port', 'network.protocol.name',
  'network.protocol.version', 'network.transport', 'rpc.system', 'rpc.service', 'rpc.method', 'rpc.grpc.status_code', 'db.system', 'db.system.name',
  'db.operation', 'db.operation.name', 'db.collection.name', 'db.sql.table', 'db.namespace', 'db.response.status_code', 'error.type', 'otel.status_code',
] as const
/** Values masked even under an allowed key (RE2 syntax): emails, card-like digit runs, JWTs, bearer tokens. */
export const BLOCKED_VALUES = [
  '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}', '\\b(?:\\d[ -]?){13,19}\\b', 'eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+', '(?i)bearer\\s+[A-Za-z0-9._~+/-]+=*',
] as const
const COLLECTOR_HTTP = '127.0.0.1:4318'
const COLLECTOR_GRPC = '127.0.0.1:4317'

const isPiiKey = (k: string): boolean => PII_KEYS.some((p) => k === p || k.startsWith(`${p}.`))
const loopbackUrl = (raw: string): boolean => {
  try {
    const u = new URL(raw)
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.username === '' && u.password === '' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]')
  } catch { return false }
}

export interface ObiConfig { readonly env: Readonly<Record<string, string>>; readonly obi: Record<string, unknown>; readonly collector: Record<string, unknown> }

export function obiConfig(spec: ObiSpec): ObiConfig {
  const ports = spec.services.map((s) => s.port)
  const upstreamExporter: Record<string, unknown> = spec.upstream === 'none'
    ? { debug: { verbosity: 'basic' } }
    : { 'otlphttp/upstream': { endpoint: spec.upstream, compression: 'gzip' } }
  const pipeline = { receivers: ['otlp'], processors: ['memory_limiter', 'redaction/zero-pii', 'batch'], exporters: Object.keys(upstreamExporter) }
  return {
    env: {
      OTEL_EBPF_OPEN_PORT: ports.join(','),
      OTEL_EBPF_BPF_CONTEXT_PROPAGATION: 'all',
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://${COLLECTOR_HTTP}`,
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
      OTEL_EBPF_HTTP_ENRICHMENT_ENABLED: 'false',
    },
    obi: {
      discovery: { instrument: spec.services.map((s) => ({ open_ports: String(s.port) })) },
      ebpf: { context_propagation: 'all' },
      otel_traces_export: { endpoint: `http://${COLLECTOR_HTTP}`, protocol: 'http/protobuf' },
      routes: { patterns: [...spec.routes], unmatched: 'wildcard' },
    },
    collector: {
      receivers: { otlp: { protocols: { grpc: { endpoint: COLLECTOR_GRPC }, http: { endpoint: COLLECTOR_HTTP } } } },
      processors: {
        memory_limiter: { check_interval: '1s', limit_mib: 256, spike_limit_mib: 64 },
        'redaction/zero-pii': { allow_all_keys: false, allowed_keys: [...ALLOWED_KEYS], blocked_values: [...BLOCKED_VALUES], summary: 'info' },
        batch: {},
      },
      exporters: upstreamExporter,
      service: { pipelines: { traces: pipeline, metrics: pipeline } },
    },
  }
}

const get = (o: unknown, ...path: string[]): unknown => path.reduce<unknown>((acc, k) => (isObj(acc) ? acc[k] : undefined), o)
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

/** Zero-PII and locality rules over the generated (or a hand-edited) configuration. */
export function validateObi(c: ObiConfig): string[] {
  const p: string[] = []
  const ports = (c.env['OTEL_EBPF_OPEN_PORT'] ?? '').split(',')
  if (ports.length === 0 || ports.some((x) => !/^\d{1,5}$/.test(x) || Number(x) < 1 || Number(x) > 65535)) p.push('OTEL_EBPF_OPEN_PORT must list the service ports')
  if (new Set(ports).size !== ports.length) p.push('OTEL_EBPF_OPEN_PORT lists a port twice')
  if (c.env['OTEL_EBPF_BPF_CONTEXT_PROPAGATION'] !== 'all' || get(c.obi, 'ebpf', 'context_propagation') !== 'all') p.push('context propagation must be "all" (W3C traceparent across Go and Node)')
  for (const ep of [c.env['OTEL_EXPORTER_OTLP_ENDPOINT'] ?? '', textOf(get(c.obi, 'otel_traces_export', 'endpoint'))]) {
    if (!loopbackUrl(ep)) p.push(`OBI exports only to the local collector, not ${ep === '' ? '(unset)' : ep}`)
  }
  if (c.env['OTEL_EBPF_HTTP_ENRICHMENT_ENABLED'] !== 'false') p.push('HTTP header/body enrichment must stay off (PII)')
  for (const k of strs(get(c.obi, 'attributes', 'select', 'traces', 'include'))) if (isPiiKey(k)) p.push(`OBI must not select ${k} (PII)`)
  if (get(c.obi, 'routes', 'unmatched') !== 'wildcard') p.push('routes.unmatched must be wildcard: an unmatched raw path can hold an email or an id')
  for (const [proto, ep] of [['grpc', get(c.collector, 'receivers', 'otlp', 'protocols', 'grpc', 'endpoint')], ['http', get(c.collector, 'receivers', 'otlp', 'protocols', 'http', 'endpoint')]] as const) {
    if (ep !== undefined && !(typeof ep === 'string' && /^(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(ep))) p.push(`the collector's OTLP ${proto} receiver must bind loopback, not ${typeof ep === 'string' ? ep : JSON.stringify(ep)}`)
  }
  const redaction = get(c.collector, 'processors', 'redaction/zero-pii')
  if (!isObj(redaction)) p.push('the redaction/zero-pii processor is missing')
  else {
    if (redaction['allow_all_keys'] !== false) p.push('redaction must be an allowlist (allow_all_keys: false)')
    for (const k of strs(redaction['allowed_keys'])) if (isPiiKey(k)) p.push(`redaction allows ${k} (PII)`)
    if (!strs(redaction['blocked_values']).some((r) => r.includes('@'))) p.push('redaction must mask email-shaped values')
  }
  const pipelines = get(c.collector, 'service', 'pipelines')
  const exporters = get(c.collector, 'exporters')
  for (const [name, pl] of Object.entries(isObj(pipelines) ? pipelines : {})) {
    const procs = strs(get(pl, 'processors'))
    if (!procs.includes('redaction/zero-pii')) p.push(`pipeline ${name} does not run redaction/zero-pii`)
  }
  if (!isObj(pipelines) || !isObj(get(pipelines, 'traces'))) p.push('no traces pipeline')
  for (const [name, ex] of Object.entries(isObj(exporters) ? exporters : {})) {
    if (name.startsWith('debug') && get(ex, 'verbosity') !== 'basic') p.push(`exporter ${name} must stay at verbosity basic (detailed prints attributes)`)
    const ep = get(ex, 'endpoint')
    if (typeof ep === 'string' && !ep.startsWith('https://') && !loopbackUrl(ep)) p.push(`exporter ${name} sends over plain http to ${ep}`)
  }
  return p
}

export function renderObi(spec: ObiSpec): Record<string, string> {
  if (spec.services.length === 0) throw new Refused('no services to instrument')
  for (const s of spec.services) {
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(s.name) || (s.lang !== 'go' && s.lang !== 'node') || !Number.isInteger(s.port) || s.port < 1 || s.port > 65535) throw new Refused(`bad service ${JSON.stringify(s)}`)
  }
  for (const r of spec.routes) if (!/^\/[A-Za-z0-9._~/{}*-]*$/.test(r)) throw new Refused(`bad route pattern ${r}`)
  if (spec.upstream !== 'none' && !spec.upstream.startsWith('https://') && !loopbackUrl(spec.upstream)) throw new Refused(`upstream ${spec.upstream} must be https (or loopback, or none)`)
  const c = obiConfig(spec)
  const problems = validateObi(c)
  if (problems.length > 0) throw new Refused(problems.join('; '))
  const who = spec.services.map((s) => `${s.name} (${s.lang}) on :${s.port}`).join(', ')
  const head = `# OBI (OpenTelemetry eBPF Instrumentation), config v1 names. Instruments: ${who}; their Postgres client calls\n# become SQL spans with the statement text left out. Traceparent is propagated; export goes to the local collector only.\n`
  return {
    'obi/obi.env': `${head}${Object.entries(c.env).map(([k, v]) => `${k}=${v}`).join('\n')}\n`,
    'obi/obi.yml': `${head}${toYaml(c.obi)}`,
    'otelcol/collector.yaml': `# OpenTelemetry Collector (contrib: the redaction processor). Receives on loopback only; the allowlist below is the\n# only attribute set that leaves the box.\n${toYaml(c.collector)}`,
  }
}

// ------------------------------------------------------------------------------------------------ shadow mirror
export const MIRROR_METHODS = ['GET', 'HEAD'] as const
export interface ShadowSpec {
  /** NGINX listen address (host:port). */
  readonly listen: string
  /** The primary origin that keeps serving the response, or 'passthrough' (Worker: fetch(request) to the zone origin). */
  readonly primary: string
  /** The shadow origin that only receives copies: loopback or the DEV host, never LIVE. */
  readonly shadow: string
  readonly methods: readonly string[]
  readonly policy?: HostPolicy
}

/** The structural refusals every renderer shares. */
export function checkShadowSpec(s: ShadowSpec): { primary: URL | null; shadow: URL } {
  const policy = s.policy ?? DEFAULT_POLICY
  const bad = s.methods.filter((m) => !(MIRROR_METHODS as readonly string[]).includes(m))
  if (s.methods.length === 0 || bad.length > 0) throw new Refused(`REFUSED: a shadow mirror copies GET and HEAD only, never ${bad.join(', ') || '(no methods)'}`)
  assertDrillOrigin(s.shadow, policy)
  const shadow = new URL(s.shadow)
  if (shadow.pathname !== '/' || shadow.search !== '' || shadow.hash !== '') throw new Refused('the shadow must be a bare origin (scheme://host[:port])')
  if (s.primary === 'passthrough') return { primary: null, shadow }
  let primary: URL
  try { primary = new URL(s.primary) } catch { throw new Refused(`primary ${s.primary} is not a URL`) }
  if ((primary.protocol !== 'http:' && primary.protocol !== 'https:') || primary.username !== '' || primary.password !== '') throw new Refused('the primary must be a plain http(s) origin')
  if (primary.origin === shadow.origin) throw new Refused('REFUSED: the shadow is the primary; mirroring would double every request on it')
  if (!/^[A-Za-z0-9.[\]:-]+:\d{1,5}$/.test(s.listen)) throw new Refused(`listen ${s.listen} must be host:port`)
  return { primary, shadow }
}

const hostPort = (u: URL): string => `${u.hostname}:${u.port === '' ? (u.protocol === 'https:' ? '443' : '80') : u.port}`

export function renderNginxMirror(s: ShadowSpec): string {
  const { primary, shadow } = checkShadowSpec(s)
  if (primary === null) throw new Refused('NGINX needs an explicit primary origin')
  const tls = (u: URL, name: string): string[] => (u.protocol === 'https:' ? [`proxy_ssl_server_name on;`, `proxy_ssl_name ${name};`, 'proxy_ssl_verify on;', 'proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;'] : [])
  return [
    '# read-only shadow mirror (generated): GET and HEAD are copied to the shadow; the primary alone answers the client.',
    '# Bodies, cookies and Authorization never reach the shadow, and a slow or dead shadow cannot delay the client.',
    `upstream siso_primary { server ${hostPort(primary)}; keepalive 16; }`,
    `upstream siso_shadow { server ${hostPort(shadow)}; }`,
    'map $request_method $siso_shadow_allowed { GET 1; HEAD 1; default 0; }',
    'server {',
    `  listen ${s.listen};`,
    '  location / {',
    '    mirror /__siso_shadow;',
    '    mirror_request_body off;',
    `    proxy_pass ${primary.protocol}//siso_primary;`,
    `    proxy_set_header Host ${primary.host};`,
    ...tls(primary, primary.hostname).map((l) => `    ${l}`),
    '  }',
    '  location = /__siso_shadow {',
    '    internal;',
    '    if ($siso_shadow_allowed = 0) { return 204; }',
    `    proxy_pass ${shadow.protocol}//siso_shadow$request_uri;`,
    `    proxy_set_header Host ${shadow.host};`,
    '    proxy_pass_request_body off;',
    '    proxy_set_header Content-Length "";',
    '    proxy_set_header Cookie "";',
    '    proxy_set_header Authorization "";',
    '    proxy_set_header X-Shadow "1";',
    '    proxy_connect_timeout 250ms;',
    '    proxy_send_timeout 1s;',
    '    proxy_read_timeout 2s;',
    ...tls(shadow, shadow.hostname).map((l) => `    ${l}`),
    '  }',
    '}',
    '',
  ].join('\n')
}

/** Structural checks on an NGINX mirror config (generated or hand-edited). */
export function validateNginxMirror(text: string, policy: HostPolicy = DEFAULT_POLICY): string[] {
  const p: string[] = []
  const lines = text.split('\n').map((l) => l.replace(/#.*$/, '').trim()).filter((l) => l !== '')
  const mirrors = lines.filter((l) => /^mirror\s+\S+;$/.test(l)).map((l) => l.split(/\s+/)[1]?.replace(/;$/, '') ?? '')
  if (mirrors.length === 0) p.push('no mirror directive')
  if (!lines.includes('mirror_request_body off;') || lines.some((l) => /^mirror_request_body\s+on;$/.test(l))) p.push('mirror_request_body must be off (a body must never be copied)')
  const map = lines.find((l) => /^map\s+\$request_method\s+\$siso_shadow_allowed\s*\{/.test(l))
  if (map === undefined) p.push('no map from $request_method to $siso_shadow_allowed')
  else {
    const allowed = [...map.matchAll(/(\S+)\s+1;/g)].map((m) => m[1] ?? '')
    if (allowed.some((m) => m !== 'GET' && m !== 'HEAD') || !/default\s+0;/.test(map)) p.push(`the method map lets ${allowed.join(', ')} through (GET and HEAD only, default 0)`)
  }
  for (const uri of mirrors) {
    const start = lines.indexOf(`location = ${uri} {`)
    if (start < 0) { p.push(`mirror ${uri} has no exact internal location`); continue }
    const end = lines.indexOf('}', start)
    const body = lines.slice(start + 1, end < 0 ? lines.length : end)
    const need: readonly [string, string][] = [
      ['internal;', 'internal'], ['if ($siso_shadow_allowed = 0) { return 204; }', 'the GET/HEAD guard'], ['proxy_pass_request_body off;', 'proxy_pass_request_body off'],
      ['proxy_set_header Content-Length "";', 'an empty Content-Length'], ['proxy_set_header Cookie "";', 'cookies cleared'], ['proxy_set_header Authorization "";', 'Authorization cleared'],
    ]
    for (const [line, what] of need) if (!body.includes(line)) p.push(`${uri}: missing ${what}`)
    const read = body.map((l) => /^proxy_read_timeout\s+(\d+)(ms|s);$/.exec(l)).find((m) => m !== null)
    if (read === undefined || read === null || Number(read[1]) * (read[2] === 'ms' ? 1 : 1000) > 5000) p.push(`${uri}: proxy_read_timeout must be set, at most 5s`)
    if (body.some((l) => l.startsWith('proxy_method'))) p.push(`${uri}: proxy_method would rewrite the method`)
  }
  const servers = (name: string): string[] => [...text.matchAll(new RegExp(`upstream\\s+${name}\\s*\\{([^}]*)\\}`, 'g'))].flatMap((m) => [...(m[1] ?? '').matchAll(/server\s+([^;\s]+)/g)].map((s) => s[1] ?? ''))
  const shadowServers = servers('siso_shadow')
  if (shadowServers.length === 0) p.push('no upstream siso_shadow')
  for (const srv of shadowServers) {
    const v = classifyOrigin(`http://${srv}`, policy)
    if (!v.allowed) p.push(`the shadow upstream ${srv} is refused: ${v.reason}`)
  }
  const primaries = new Set(servers('siso_primary'))
  if (shadowServers.some((srv) => primaries.has(srv))) p.push('the shadow upstream is the primary')
  return p
}

export const SHADOW_TIMEOUT_MS = 2000
export const DROP_HEADERS = ['cookie', 'authorization', 'proxy-authorization', 'x-api-key', 'cf-access-jwt-assertion', 'host', 'content-length'] as const

/** A Cloudflare Worker (ES module) that answers from the primary and copies GET/HEAD to the shadow with ctx.waitUntil. */
export function renderShadowWorker(s: ShadowSpec): string {
  const { primary, shadow } = checkShadowSpec(s)
  const primaryLines = primary === null
    ? ['    const response = await fetch(request) // the zone origin answers, exactly as without this Worker']
    : [
      '    const primaryInit = { method: request.method, headers: request.headers, body: request.body, redirect: "manual" }',
      '    if (request.body !== null) primaryInit.duplex = "half"',
      '    const response = await fetch(new URL(incoming.pathname + incoming.search, PRIMARY_ORIGIN), primaryInit)',
    ]
  return [
    '// read-only shadow mirror (generated). The primary answers; GET and HEAD are copied to the shadow after the response,',
    '// with no body, no cookies, no Authorization and no redirects followed. A dead shadow changes nothing for the client.',
    `const PRIMARY_ORIGIN = ${JSON.stringify(primary === null ? null : primary.origin)}`,
    `const SHADOW_ORIGIN = ${JSON.stringify(shadow.origin)}`,
    'const MIRROR_METHODS = new Set(["GET", "HEAD"])',
    `const DROP_HEADERS = ${JSON.stringify(DROP_HEADERS)}`,
    `const SHADOW_TIMEOUT_MS = ${SHADOW_TIMEOUT_MS}`,
    '',
    'async function mirror(request, incoming) {',
    '  const target = new URL(incoming.pathname + incoming.search, SHADOW_ORIGIN)',
    '  const headers = new Headers(request.headers)',
    '  for (const h of DROP_HEADERS) headers.delete(h)',
    '  headers.set("x-shadow", "1")',
    '  const init = { method: request.method, headers, redirect: "manual", signal: AbortSignal.timeout(SHADOW_TIMEOUT_MS) }',
    '  try {',
    '    const r = await fetch(target, init)',
    '    await r.body?.cancel()',
    '  } catch {',
    "    // the shadow is best effort: its failures are never the client's",
    '  }',
    '}',
    '',
    'export default {',
    '  async fetch(request, env, ctx) {',
    '    const incoming = new URL(request.url)',
    ...primaryLines,
    '    if (MIRROR_METHODS.has(request.method) && incoming.origin !== SHADOW_ORIGIN) ctx.waitUntil(mirror(request, incoming))',
    '    return response',
    '  },',
    '}',
    '',
  ].join('\n')
}

export function validateShadowWorker(text: string, policy: HostPolicy = DEFAULT_POLICY): string[] {
  const p: string[] = []
  if (!/^const MIRROR_METHODS = new Set\(\["GET", "HEAD"\]\)$/m.test(text)) p.push('MIRROR_METHODS must be exactly GET and HEAD')
  const origin = /^const SHADOW_ORIGIN = ("[^"\n]*")$/m.exec(text)?.[1]
  if (origin === undefined) p.push('no SHADOW_ORIGIN constant')
  else {
    const v = classifyOrigin(String(parseJson(origin)), policy)
    if (!v.allowed) p.push(`SHADOW_ORIGIN is refused: ${v.reason}`)
  }
  const primary = /^const PRIMARY_ORIGIN = (null|"[^"\n]*")$/m.exec(text)?.[1]
  if (primary !== undefined && primary !== 'null' && origin !== undefined && primary === origin) p.push('the shadow is the primary')
  if (!/ctx\.waitUntil\(mirror\(request, incoming\)\)/.test(text)) p.push('the copy must run in ctx.waitUntil, after the response')
  if (!/^ {2}const init = \{ method: request\.method, headers, redirect: "manual", signal: AbortSignal\.timeout\(SHADOW_TIMEOUT_MS\) \}$/m.test(text)) p.push('the shadow request init must carry no body, follow no redirect and time out')
  for (const h of ['cookie', 'authorization']) if (!new RegExp(`const DROP_HEADERS = \\[[^\\]]*"${h}"`).test(text)) p.push(`${h} must be dropped before the copy`)
  return p
}

// ------------------------------------------------------------------------------------------ normalized JSON diff
export interface Sample { readonly status: number; readonly contentType: string; readonly body: string }
export type DriftKind = 'status' | 'schema' | 'money' | 'value'
export interface Drift { readonly kind: DriftKind; readonly path: string; readonly primary: string; readonly shadow: string }

const VOLATILE_KEY = /^(?:x[-_])?(?:request|req|trace|span|correlation|transaction|idempotency|message|event)[-_]?id$|^(?:etag|nonce|date|timestamp|ts|now|server[-_]?time|generated[-_]?at|created[-_]?at|updated[-_]?at|expires[-_]?at|issued[-_]?at|last[-_]?modified|duration[-_]?ms|took[-_]?ms)$/i
const MONEY_KEY = /(?:^|[_-])(?:cents|amount|amount[_-]?minor|minor[_-]?units|price|total|subtotal|tax|fee|fees|balance|refund|discount|payout|charge|cost)(?:[_-]|$)|(?:Cents|Amount|Price|Total|Subtotal|Tax|Fee|Balance|Refund|Discount|Payout|Cost)$/
const UUID_G = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const ISO_G = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?/g
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/
const PREFIXED_ID = /^(?:req|request|trace|span|evt|corr|idem)_[A-Za-z0-9]{8,}$/

export const isMoneyKey = (k: string): boolean => MONEY_KEY.test(k)

/** Volatile values become typed placeholders (so a type change still shows as schema drift). */
export function normalizeJson(v: unknown, key: string | null = null): unknown {
  if (Array.isArray(v)) return v.map((x) => normalizeJson(x, key))
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalizeJson(x, k)]))
  if (key !== null && VOLATILE_KEY.test(key)) return typeof v === 'number' ? 0 : typeof v === 'string' ? '<volatile>' : v
  if (typeof v === 'string') {
    if (ULID.test(v)) return '<ulid>'
    if (PREFIXED_ID.test(v)) return '<id>'
    return v.replace(UUID_G, '<uuid>').replace(ISO_G, '<timestamp>')
  }
  return v
}

const typeName = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v)
const show = (v: unknown): string => (typeof v === 'string' ? JSON.stringify(v) : isObj(v) || Array.isArray(v) ? typeName(v) : String(v))

function walk(a: unknown, b: unknown, path: string, key: string | null, out: Drift[]): void {
  const ta = typeName(a), tb = typeName(b)
  if (ta !== tb) { out.push({ kind: 'schema', path, primary: ta, shadow: tb }); return }
  if (isObj(a) && isObj(b)) {
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].toSorted()) {
      const p = `${path}.${k}`
      if (!(k in a)) out.push({ kind: 'schema', path: p, primary: 'absent', shadow: typeName(b[k]) })
      else if (!(k in b)) out.push({ kind: 'schema', path: p, primary: typeName(a[k]), shadow: 'absent' })
      else walk(a[k], b[k], p, k, out)
    }
    return
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push({ kind: 'value', path: `${path}.length`, primary: String(a.length), shadow: String(b.length) })
    for (let i = 0; i < Math.min(a.length, b.length); i++) walk(a[i], b[i], `${path}[${i}]`, key, out)
    return
  }
  const money = key !== null && isMoneyKey(key) && ta === 'number'
  if (money && (!Number.isInteger(a) || !Number.isInteger(b))) { out.push({ kind: 'money', path, primary: show(a), shadow: show(b) }); return }
  if (a !== b) out.push({ kind: money ? 'money' : 'value', path, primary: show(a), shadow: show(b) })
}

const isJson = (ct: string): boolean => /^application\/(?:[\w.+-]+\+)?json\b/i.test(ct.trim())

/** Compare one response pair. Failing drift: status, schema and money always; value drift only with strictValues. */
export function diffSamples(a: Sample, b: Sample, strictValues = false): { drifts: Drift[]; failing: Drift[] } {
  const drifts: Drift[] = []
  if (a.status !== b.status) drifts.push({ kind: 'status', path: '$', primary: String(a.status), shadow: String(b.status) })
  const ja = isJson(a.contentType), jb = isJson(b.contentType)
  if (ja !== jb) drifts.push({ kind: 'schema', path: '$', primary: a.contentType || '(none)', shadow: b.contentType || '(none)' })
  else if (ja) {
    let pa: unknown, pb: unknown
    try { pa = parseJson(a.body) } catch { pa = Symbol.for('invalid') }
    try { pb = parseJson(b.body) } catch { pb = Symbol.for('invalid') }
    if (typeof pa === 'symbol' || typeof pb === 'symbol') {
      if (typeof pa !== typeof pb) drifts.push({ kind: 'schema', path: '$', primary: typeof pa === 'symbol' ? 'invalid JSON' : 'JSON', shadow: typeof pb === 'symbol' ? 'invalid JSON' : 'JSON' })
    } else walk(normalizeJson(pa), normalizeJson(pb), '$', null, drifts)
  } else if (normalizeJson(a.body) !== normalizeJson(b.body)) drifts.push({ kind: 'value', path: '$', primary: `${a.body.length} bytes`, shadow: `${b.body.length} bytes` })
  return { drifts, failing: drifts.filter((d) => d.kind !== 'value' || strictValues) }
}

export interface ShadowDiffOptions {
  readonly primary: string
  readonly shadow: string
  readonly paths: readonly string[]
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
  readonly strictValues: boolean
  readonly allowLivePrimary: boolean
  readonly policy?: HostPolicy
  readonly timeoutMs?: number
}
export interface ShadowDiffReport { readonly results: readonly { readonly path: string; readonly drifts: readonly Drift[]; readonly failing: number }[]; readonly failing: number; readonly ok: boolean }

const MAX_BODY = 8 * 1024 * 1024
async function sample(origin: string, path: string, method: string, headers: Readonly<Record<string, string>>, timeoutMs: number): Promise<Sample> {
  const url = new URL(path, origin)
  if (url.origin !== new URL(origin).origin) throw new Refused(`path ${path} leaves ${origin}`)
  try {
    const r = await fetch(url, { method, headers: { ...headers }, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
    const buf = Buffer.from(await r.arrayBuffer())
    if (buf.length > MAX_BODY) return { status: r.status, contentType: 'application/x-too-large', body: '' }
    const loc = r.headers.get('location')
    return { status: r.status, contentType: r.headers.get('content-type') ?? '', body: buf.toString('utf8') + (loc === null ? '' : `\nlocation: ${loc}`) }
  } catch (e) {
    return { status: 0, contentType: '', body: `unreachable: ${(e as Error).message}` }
  }
}

/** GET (or HEAD) every path on both sides and diff. Refuses other methods, a non-drill shadow, and a LIVE primary
 *  unless allowLivePrimary (reading LIVE is a look, never a write). */
export async function shadowDiff(o: ShadowDiffOptions): Promise<ShadowDiffReport> {
  const policy = o.policy ?? DEFAULT_POLICY
  if (!(MIRROR_METHODS as readonly string[]).includes(o.method)) throw new Refused(`REFUSED: shadow diff sends GET or HEAD only, never ${o.method}`)
  assertDrillOrigin(o.shadow, policy)
  const pv = classifyOrigin(o.primary, policy)
  if (!pv.allowed && !(pv.kind === 'live' && o.allowLivePrimary)) throw new Refused(`REFUSED primary ${o.primary}: ${pv.reason}${pv.kind === 'live' ? ' (--allow-live-primary reads it with GET/HEAD only)' : ''}`)
  if (new URL(o.primary).origin === new URL(o.shadow).origin) throw new Refused('REFUSED: primary and shadow are the same origin')
  if (o.paths.length === 0) throw new Refused('REFUSED: no --path to compare: nothing would be checked, and a vacuous green is red')
  for (const p of o.paths) if (!/^\/(?!\/)[^\s#\\]*$/.test(p) || p.split('/').includes('..')) throw new Refused(`path ${p} must start with one / and stay on the origin`)
  for (const k of Object.keys(o.headers)) if (/^(?:cookie|authorization|proxy-authorization)$/i.test(k)) throw new Refused(`REFUSED header ${k}: shadow diffs never carry credentials`)
  // One path at a time (never a burst at either origin): each path's pair is sampled together, then the next.
  const results = []
  for (const path of o.paths) {
    const [a, b] = await Promise.all([sample(o.primary, path, o.method, o.headers, o.timeoutMs ?? 10_000), sample(o.shadow, path, o.method, o.headers, o.timeoutMs ?? 10_000)])
    const d = diffSamples(a, b, o.strictValues)
    results.push({ path, drifts: d.drifts, failing: d.failing.length })
  }
  const failing = results.reduce((n, r) => n + r.failing, 0)
  return { results, failing, ok: failing === 0 }
}

// ------------------------------------------------------------------------------------------------ nightly fuzz
export interface FuzzTarget { readonly name: string; readonly base: string; readonly schema: string; readonly ui: string | null }
export interface FuzzInput {
  readonly targets: readonly FuzzTarget[]
  readonly creators: readonly string[]
  readonly seed: number
  readonly reportDir: string
  readonly policy?: HostPolicy
  readonly timeLimit?: string
  readonly maxExamples?: number
  readonly creatorHeader?: string
  readonly spec?: string | null
}
export interface FuzzStep { readonly tool: 'schemathesis' | 'bombadil'; readonly target: string; readonly creator: string; readonly argv: readonly string[] }

/** DEV-only nightly plan. Any URL that is not loopback or the DEV host, or any creator that is not a drill creator,
 *  refuses the WHOLE plan (no partial run). */
export function planNightlyFuzz(i: FuzzInput): FuzzStep[] {
  const policy = i.policy ?? DEFAULT_POLICY
  if (i.targets.length === 0) throw new Refused('REFUSED: no targets')
  if (i.creators.length === 0) throw new Refused('REFUSED: no drill creator given; fuzzing writes, so it must write as a drill creator')
  for (const c of i.creators) assertDrillCreator(c)
  const header = i.creatorHeader ?? 'X-Drill-Creator'
  if (!/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(header) || /^(?:cookie|authorization)$/i.test(header)) throw new Refused(`bad creator header ${header}`)
  const t = /^(\d{1,4})([smh])$/.exec(i.timeLimit ?? '20m')
  if (t === null || Number(t[1]) * (t[2] === 'h' ? 3600 : t[2] === 'm' ? 60 : 1) > 2 * 3600 || Number(t[1]) === 0) throw new Refused(`time limit ${i.timeLimit ?? ''} must be like 20m, at most 2h`)
  const examples = i.maxExamples ?? 100
  if (!Number.isInteger(examples) || examples < 1 || examples > 10_000) throw new Refused('max examples must be 1..10000')
  if (!Number.isInteger(i.seed) || i.seed < 0) throw new Refused('seed must be a non-negative integer (nightly runs are reproducible)')
  const names = new Set<string>()
  for (const tg of i.targets) {
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(tg.name) || names.has(tg.name)) throw new Refused(`target name ${tg.name} must be unique, lowercase`)
    names.add(tg.name)
    assertDrillOrigin(tg.base, policy)
    if (/^[a-z]+:/i.test(tg.schema)) assertDrillOrigin(tg.schema, policy)
    else if (tg.schema === '' || tg.schema.startsWith('-')) throw new Refused(`schema ${tg.schema} must be a DEV URL or a file path`)
    if (tg.ui !== null) assertDrillOrigin(tg.ui, policy)
  }
  const steps: FuzzStep[] = []
  for (const tg of i.targets) {
    for (const c of i.creators) {
      steps.push({
        tool: 'schemathesis', target: tg.name, creator: c,
        argv: ['st', 'run', tg.schema, '--url', tg.base, '--phases', 'examples,coverage,fuzzing,stateful', '--max-examples', String(examples), '--seed', String(i.seed), '--workers', '1', '--request-timeout', '10', '--max-response-time', '5', '--report', 'junit', '--report-dir', join(i.reportDir, `${tg.name}-${c}`), '--header', `${header}: ${c}`],
      })
      if (tg.ui !== null) {
        steps.push({
          tool: 'bombadil', target: tg.name, creator: c,
          argv: ['bombadil', 'browser', 'test', '--headless', '--exit-on-violation', `--time-limit=${t[1] ?? ''}${t[2] ?? ''}`, '--output-path', join(i.reportDir, `${tg.name}-${c}.trace`), '--header', `${header}=${c}`, tg.ui, ...(i.spec === undefined || i.spec === null ? [] : [i.spec])],
        })
      }
    }
  }
  return steps
}

// ------------------------------------------------------------------------------------------------------- CLI
export interface CliIo { out(s: string): void; err(s: string): void }
const realIo: CliIo = { out: (s) => { process.stdout.write(`${s}\n`) }, err: (s) => { process.stderr.write(`${s}\n`) } }
const USAGE = `usage: swarm-and-shadow.ts <command>
  swarm doctor [--require git,mergiraf,jj] [--json]
  swarm config --out DIR                       (refuses a non-empty DIR)
  swarm plan --agents N [--vcs jj|git] [--repo NAME] [--base REV]
  obi config --out DIR --service NAME:go|node:PORT... [--route /orders/{id}]... [--upstream https://...|none]
  shadow nginx|worker --primary URL|passthrough --shadow URL [--listen HOST:PORT] [--method GET]... [--out FILE]
  shadow diff --primary URL --shadow URL --path /p... [--method GET|HEAD] [--header K:V]... [--strict-values] [--allow-live-primary] [--json]
  fuzz plan --target name=N,base=URL,schema=URL|FILE[,ui=URL] --creator drill-x... --seed N [--time-limit 20m]
            [--max-examples N] [--report-dir DIR] [--spec FILE] [--run] [--json]
policy: --apex DOMAIN --dev-host HOST (default acme.example / dev.acme.example) or SISO_LIVE_APEX / SISO_DEV_HOST`

interface Args { readonly pos: string[]; readonly vals: Map<string, string[]>; readonly flags: Set<string> }
const VALUE_FLAGS = new Set(['--require', '--out', '--agents', '--vcs', '--repo', '--base', '--service', '--route', '--upstream', '--primary', '--shadow', '--listen', '--method', '--path', '--header', '--target', '--creator', '--seed', '--time-limit', '--max-examples', '--report-dir', '--spec', '--apex', '--dev-host'])
const BOOL_FLAGS = new Set(['--json', '--strict-values', '--allow-live-primary', '--run'])
function parse(argv: readonly string[]): Args {
  const pos: string[] = [], vals = new Map<string, string[]>(), flags = new Set<string>()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (VALUE_FLAGS.has(a)) {
      const v = argv[i + 1]
      if (v === undefined) throw new Refused(`${a} needs a value`)
      vals.set(a, [...(vals.get(a) ?? []), v])
      i++
    } else if (BOOL_FLAGS.has(a)) flags.add(a)
    else if (a.startsWith('-')) throw new Refused(`unknown flag ${a}`)
    else pos.push(a)
  }
  return { pos, vals, flags }
}
const one = (a: Args, f: string, fallback?: string): string => {
  const v = a.vals.get(f)
  if (v !== undefined && v.length > 1) throw new Refused(`${f} given twice`)
  const x = v?.[0] ?? fallback
  if (x === undefined) throw new Refused(`${f} is required`)
  return x
}
const many = (a: Args, f: string): string[] => a.vals.get(f) ?? []

function writeFresh(dir: string, files: Readonly<Record<string, string>>): string[] {
  if (existsSync(dir) && readdirSync(dir).length > 0) throw new Refused(`${dir} is not empty; refusing to overwrite`)
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, body, { flag: 'wx' })
  }
  return Object.keys(files).toSorted()
}

export async function main(argv: readonly string[], io: CliIo = realIo, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  try {
    const [group = '', cmd = '', ...rest] = argv
    const a = parse(rest)
    const policy: HostPolicy = { apex: one(a, '--apex', env['SISO_LIVE_APEX'] ?? DEFAULT_POLICY.apex), devHost: one(a, '--dev-host', env['SISO_DEV_HOST'] ?? DEFAULT_POLICY.devHost) }
    if (!policy.devHost.endsWith(`.${policy.apex}`)) throw new Refused('the DEV host must sit under the LIVE apex')
    const json = a.flags.has('--json')
    if (group === 'swarm' && cmd === 'doctor') {
      const d = swarmDoctor(many(a, '--require').flatMap((s) => s.split(',')).filter((s) => s !== ''), env)
      if (json) io.out(JSON.stringify(d, null, 2))
      else {
        for (const r of d.rows) io.out(`${r.tool.padEnd(10)} ${r.status.padEnd(9)} ${r.status === 'INSTALLED' ? r.version ?? '' : r.detail}`)
        for (const p of d.problems) io.out(`PROBLEM ${p}`)
        io.out(d.ok ? 'swarm: ready for the required tools' : 'swarm: NOT ready')
      }
      return d.ok ? 0 : 1
    }
    if (group === 'swarm' && cmd === 'config') {
      const mergiraf = probeTool('mergiraf', { env })
      const langs = mergiraf.status === 'INSTALLED' ? spawnSync(mergiraf.path ?? 'mergiraf', ['languages', '--gitattributes'], { encoding: 'utf8', env }).stdout : null
      const files = renderSwarmConfig(langs)
      const problems = validateSwarmConfig(files)
      if (problems.length > 0) throw new Refused(problems.join('; '))
      for (const f of writeFresh(resolve(one(a, '--out')), files)) io.out(`wrote ${f}`)
      io.out(`mergiraf ${mergiraf.status}${mergiraf.status === 'INSTALLED' ? ': gitattributes from `mergiraf languages --gitattributes`' : ': the catch-all gitattributes line was written; run `swarm doctor --require mergiraf` before relying on it'}`)
      return 0
    }
    if (group === 'swarm' && cmd === 'plan') {
      const vcs = one(a, '--vcs', 'jj')
      if (vcs !== 'jj' && vcs !== 'git') throw new Refused('--vcs is jj or git')
      for (const c of swarmPlan(Number(one(a, '--agents')), vcs, one(a, '--repo', 'repo'), one(a, '--base', vcs === 'jj' ? 'trunk()' : 'HEAD'))) io.out(c.join(' '))
      return 0
    }
    if (group === 'obi' && cmd === 'config') {
      const services = many(a, '--service').map((s) => {
        const [name = '', lang = '', port = ''] = s.split(':')
        if (lang !== 'go' && lang !== 'node') throw new Refused(`--service ${s}: the language is go or node`)
        return { name, lang, port: Number(port) } as const
      })
      const files = renderObi({ services, routes: many(a, '--route'), upstream: one(a, '--upstream', 'none') })
      for (const f of writeFresh(resolve(one(a, '--out')), files)) io.out(`wrote ${f}`)
      io.out('obi: UNVERIFIED until run under OBI with CAP_BPF/CAP_SYS_ADMIN and otelcol-contrib (`otelcol-contrib validate --config collector.yaml`)')
      return 0
    }
    if (group === 'shadow' && (cmd === 'nginx' || cmd === 'worker')) {
      const spec: ShadowSpec = { listen: one(a, '--listen', '127.0.0.1:8080'), primary: one(a, '--primary'), shadow: one(a, '--shadow'), methods: many(a, '--method').length > 0 ? many(a, '--method') : ['GET', 'HEAD'], policy }
      const text = cmd === 'nginx' ? renderNginxMirror(spec) : renderShadowWorker(spec)
      const problems = cmd === 'nginx' ? validateNginxMirror(text, policy) : validateShadowWorker(text, policy)
      if (problems.length > 0) throw new Refused(problems.join('; '))
      const out = a.vals.get('--out')?.[0]
      if (out === undefined) io.out(text)
      else { writeFileSync(resolve(out), text, { flag: 'wx' }); io.out(`wrote ${out}`) }
      return 0
    }
    if (group === 'shadow' && cmd === 'diff') {
      const headers: Record<string, string> = {}
      for (const h of many(a, '--header')) {
        const at = h.indexOf(':')
        if (at < 1) throw new Refused(`--header ${h} must be Name: value`)
        headers[h.slice(0, at).trim()] = h.slice(at + 1).trim()
      }
      const r = await shadowDiff({ primary: one(a, '--primary'), shadow: one(a, '--shadow'), paths: many(a, '--path'), method: one(a, '--method', 'GET'), headers, strictValues: a.flags.has('--strict-values'), allowLivePrimary: a.flags.has('--allow-live-primary'), policy })
      if (r.results.length === 0) throw new Refused('give at least one --path')
      if (json) io.out(JSON.stringify(r, null, 2))
      else {
        for (const res of r.results) {
          if (res.drifts.length === 0) io.out(`SAME     ${res.path}`)
          for (const d of res.drifts) io.out(`${(d.kind === 'value' && !a.flags.has('--strict-values') ? 'note' : 'DRIFT').padEnd(8)} ${res.path}  ${d.kind.padEnd(6)} ${d.path}: primary ${d.primary}, shadow ${d.shadow}`)
        }
        io.out(r.ok ? 'shadow diff: no status, schema or money drift' : `shadow diff: ${r.failing} failing drift(s)`)
      }
      return r.ok ? 0 : 1
    }
    if (group === 'fuzz' && cmd === 'plan') {
      const targets = many(a, '--target').map((s) => {
        const kv = new Map(s.split(',').map((p) => { const at = p.indexOf('='); return [p.slice(0, at), p.slice(at + 1)] as const }))
        return { name: kv.get('name') ?? '', base: kv.get('base') ?? '', schema: kv.get('schema') ?? '', ui: kv.get('ui') ?? null }
      })
      const reportDir = resolve(one(a, '--report-dir', 'fuzz-reports'))
      const steps = planNightlyFuzz({
        targets, creators: many(a, '--creator'), seed: Number(one(a, '--seed')), reportDir, policy, timeLimit: one(a, '--time-limit', '20m'),
        maxExamples: Number(one(a, '--max-examples', '100')), spec: a.vals.get('--spec')?.[0] ?? null,
      })
      if (!a.flags.has('--run')) {
        if (json) io.out(JSON.stringify(steps, null, 2))
        else for (const s of steps) io.out(s.argv.join(' '))
        return 0
      }
      const needed = [...new Set(steps.map((s) => s.argv[0] ?? ''))]
      const probes = needed.map((b) => probeTool(b, { env }))
      const missing = probes.filter((p) => p.status !== 'INSTALLED')
      for (const p of missing) io.err(`${p.tool} is ${p.status}: ${p.detail} (nothing was run; the nightly fuzz is NOT green)`)
      if (missing.length > 0) return 1
      mkdirSync(reportDir, { recursive: true })
      let failed = 0
      for (const s of steps) {
        const r = spawnSync(s.argv[0] ?? '', s.argv.slice(1), { stdio: 'inherit', env, timeout: 3 * 3600_000 })
        const code = r.error !== undefined ? 127 : r.status ?? 1
        io.out(`${code === 0 ? 'PASS' : 'FAIL'} ${s.tool} ${s.target} as ${s.creator} (exit ${code})`)
        if (code !== 0) failed++
      }
      return failed === 0 ? 0 : 1
    }
    io.err(USAGE)
    return 2
  } catch (e) {
    if (e instanceof Refused) { io.err(e.message); return 2 }
    throw e
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { process.exitCode = await main(process.argv.slice(2)) } catch (e: unknown) { process.stderr.write(`swarm-and-shadow: ${String(e)}\n`); process.exitCode = 2 }
}
