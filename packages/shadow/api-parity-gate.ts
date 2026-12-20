// api-parity-gate: wire-contract & OpenAPI fuzz gate on two real tools, no recorded traffic.
//   node api-parity-gate.ts oasdiff <old.json> <new.json>              breaking spec change (type, removed path) -> 1
//   node api-parity-gate.ts fuzz <spec.json> <v2-url> <v3-url> [--max-examples=N] [--seed=N] [--header=K:V] [--crash-dir=D]
//   node api-parity-gate.ts fuzz-single <spec.json> <url> [--max-examples=N] [--seed=N] [--stateful] [--header=K:V] [--crash-dir=D]
// `fuzz` runs Schemathesis on generated GET cases against v2 and replays each at v3 (schemathesis-diff-hook.py):
// status, shape and value drift each fail by kind, naming a JSON path, never a value.
// `fuzz-single` fuzzes one loopback app against its own OpenAPI spec (5xx, status & response schema conformance).
// Exit: 0 clean over >0 checked items, 1 a finding, 2 the tool is missing, unreadable input or 0 items checked.
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isRecord, parseJson } from '../contract/contract.api.ts'

export type GateExit = 0 | 1 | 2
export interface GateResult { readonly exit: GateExit; readonly tool: string; readonly checked: number; readonly findings: readonly string[] }
const HOOK = join(dirname(fileURLToPath(import.meta.url)), 'schemathesis-diff-hook.py')
const METHODS = new Set(['get', 'put', 'post', 'delete', 'patch', 'head', 'options', 'trace'])

/** ENOENT: the binary is not installed (the gate then fails closed, exit 2). */
const notInstalled = (e: unknown): boolean => typeof e === 'object' && e !== null && 'code' in e && e.code === 'ENOENT'
const fail2 = (tool: string, why: string): GateResult => ({ exit: 2, tool, checked: 0, findings: [why] })

/** Operations (path x method) in an OpenAPI JSON document; null when it is not one. */
export function countOperations(specPath: string): number | null {
  if (!existsSync(specPath)) return null
  let doc: unknown
  try { doc = parseJson(readFileSync(specPath, 'utf8')) } catch { return null }
  const paths = isRecord(doc) ? doc['paths'] : undefined
  if (!isRecord(paths)) return null
  return Object.values(paths).reduce<number>((n, ops) => n + (isRecord(ops) ? Object.keys(ops).filter((m) => METHODS.has(m)).length : 0), 0)
}

interface Ran { readonly status: number | null; readonly out: string; readonly missing: boolean }
function spawnTool(bin: string, args: readonly string[], env: NodeJS.ProcessEnv): Ran {
  const r = spawnSync(bin, args, { encoding: 'utf8', env, timeout: 120_000, maxBuffer: 32 << 20 })
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`, missing: notInstalled(r.error) }
}

/** The async twin: the event loop stays free, so a loopback server in this same process keeps answering. */
function spawnToolAsync(bin: string, args: readonly string[], env: NodeJS.ProcessEnv, cwd: string, timeoutMs: number): Promise<Ran> {
  return new Promise((done) => {
    const p = spawn(bin, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    const timer = setTimeout(() => { out += `\nKILLED after ${timeoutMs} ms`; p.kill('SIGKILL') }, timeoutMs) // cleared on every end
    const end = (r: Ran): void => { clearTimeout(timer); done(r) }
    p.stdout.on('data', (d: Buffer) => { out += d.toString() })
    p.stderr.on('data', (d: Buffer) => { out += d.toString() })
    p.on('error', (e) => end({ status: null, out: `${out}${e.message}`, missing: notInstalled(e) }))
    p.on('close', (status) => end({ status, out, missing: false }))
  })
}

/** `oasdiff breaking <old> <new> --fail-on ERR`: 1 on any breaking (ERR) change, 0 on an identical or additive spec. */
export function runOasDiff(oldSpec: string, newSpec: string, opts: { bin?: string; env?: NodeJS.ProcessEnv } = {}): GateResult {
  const tool = 'oasdiff', checked = countOperations(oldSpec)
  if (checked === null || countOperations(newSpec) === null) return fail2(tool, `unreadable OpenAPI JSON: ${oldSpec} or ${newSpec}`)
  if (checked === 0) return fail2(tool, `${oldSpec} has 0 operations: nothing would be checked`)
  const r = spawnTool(opts.bin ?? 'oasdiff', ['breaking', oldSpec, newSpec, '--fail-on', 'ERR', '--format', 'text'], opts.env ?? process.env)
  if (r.missing) return fail2(tool, 'oasdiff is MISSING: install it (brew install oasdiff); this gate never passes unrun')
  if (r.status === 0) return { exit: 0, tool, checked, findings: [] }
  const findings = r.out.split('\n').filter((l) => /^error\s|^\s+(?:in API|the |API )/.test(l)).map((l) => l.trim())
  return r.status === 1 && findings.length > 0 ? { exit: 1, tool, checked, findings } : fail2(tool, `oasdiff exited ${r.status}: ${r.out.slice(-400)}`)
}

/** True only for an http(s) URL whose host is loopback: generated cases must never reach a real system. */
export function isLoopbackUrl(raw: string): boolean {
  let u: URL
  try { u = new URL(raw) } catch { return false }
  if (u.username || u.password || (u.protocol !== 'http:' && u.protocol !== 'https:')) return false
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(u.hostname) || u.hostname === 'localhost' || u.hostname === '[::1]'
}

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const SENSITIVE_VCR_LIST_RE = /^(\s*["']?(?:authorization|cookie|set-cookie|x-api-key|proxy-authorization)["']?\s*:\s*\n\s*-\s+)([^\n]+)$/gim
const SENSITIVE_VCR_INLINE_RE = /^(\s*["']?(?:authorization|cookie|set-cookie|x-api-key|proxy-authorization)["']?\s*:\s+)([^\n]+)$/gim

/** Normalize `--header` (`Name:Value` or `Name=Value`) into `Name: Value` for Schemathesis `-H`; fail closed on bad input. */
export function normalizeSchemathesisHeaders(raw?: readonly string[]): { readonly args: readonly string[]; readonly values: readonly string[] } | { readonly error: string } {
  const args: string[] = [], values: string[] = []
  for (const h of raw ?? []) {
    if (/[\r\n]/.test(h)) return { error: 'invalid --header: CR/LF characters are not allowed' }
    const colon = h.indexOf(':'), eq = h.indexOf('=')
    const sep = colon >= 0 && (eq < 0 || colon < eq) ? colon : eq
    if (sep <= 0) return { error: 'invalid --header: expected Name:Value or Name=Value' }
    const name = h.slice(0, sep).trim(), value = h.slice(sep + 1).trim()
    if (!HEADER_NAME_RE.test(name)) return { error: `invalid --header name "${name}"` }
    args.push('-H', `${name}: ${value}`)
    if (value !== '') values.push(value)
  }
  return { args, values }
}

/** Save a redacted VCR replay cassette out of tmpdir into `crashDir` when a fuzz finding fires. */
function persistRedactedCassette(tmpVcr: string, crashDir: string, headerValues: readonly string[]): string | null {
  if (!existsSync(tmpVcr)) return null
  const dir = resolve(crashDir)
  mkdirSync(dir, { recursive: true })
  let redacted = readFileSync(tmpVcr, 'utf8')
    .replace(SENSITIVE_VCR_LIST_RE, '$1"[REDACTED]"')
    .replace(SENSITIVE_VCR_INLINE_RE, '$1"[REDACTED]"')
  for (const v of headerValues) redacted = redacted.replaceAll(v, '[REDACTED]')
  const dest = join(dir, 'schemathesis-replay.yaml')
  writeFileSync(dest, redacted, 'utf8')
  if (process.platform !== 'win32' && headerValues.length > 0) chmodSync(dest, 0o600)
  return dest
}

export interface SchemathesisDiffOptions {
  readonly specPath: string; readonly baseUrl: string; readonly shadowUrl: string
  readonly maxExamples?: number | undefined; readonly seed?: number | undefined
  readonly headers?: readonly string[] | undefined; readonly crashDir?: string | undefined
  readonly bin?: string; readonly env?: NodeJS.ProcessEnv
}

/** Schemathesis with the differential hook: v2 at baseUrl is the oracle, v3 at shadowUrl the candidate. */
export async function runSchemathesisDiff(o: SchemathesisDiffOptions): Promise<GateResult> {
  const tool = 'schemathesis'
  for (const u of [o.baseUrl, o.shadowUrl]) if (!isLoopbackUrl(u)) return fail2(tool, `REFUSED ${u}: only loopback targets are fuzzed`)
  const ops = countOperations(o.specPath)
  if (ops === null || ops === 0) return fail2(tool, `${o.specPath} is not an OpenAPI JSON with operations`)
  const hdrs = normalizeSchemathesisHeaders(o.headers)
  if ('error' in hdrs) return fail2(tool, hdrs.error)
  const cwd = mkdtempSync(join(tmpdir(), 'bedrock-st-')) // Schemathesis keeps replay state in its cwd: never the repo
  const tmpVcr = join(cwd, 'replay.yaml')
  const vcrArgs = o.crashDir !== undefined ? ['--report', 'vcr', '--report-vcr-path', tmpVcr] : []
  try {
    const env = { ...(o.env ?? process.env), SCHEMATHESIS_HOOKS: HOOK, SHADOW_URL: o.shadowUrl, NO_COLOR: '1', PYTHONDONTWRITEBYTECODE: '1' }
    const r = await spawnToolAsync(o.bin ?? 'schemathesis', ['run', resolve(o.specPath), '--url', o.baseUrl,
      '--checks', 'parity_status,parity_shape,parity_value',
      '--phases', 'examples,coverage,fuzzing', '--max-examples', String(o.maxExamples ?? 50), '--seed', String(o.seed ?? 1),
      ...hdrs.args, ...vcrArgs, '--no-color'], env, cwd, 300_000)
    if (r.missing) return fail2(tool, 'schemathesis is MISSING: install it (uv tool install schemathesis); this gate never passes unrun')
    const checked = Number(/(\d+) generated/.exec(r.out)?.[1] ?? 0)
    if (checked === 0) return fail2(tool, `schemathesis generated 0 cases (exit ${r.status}): ${r.out.slice(-400)}`)
    const hits = r.out.matchAll(/Custom check failed: `parity_\w+`|^\s+(?:status v2|shape \$|value \$)\S*.*$|Runtime Error/gm)
    const findings = [...new Set([...hits].map((m) => m[0].trim()))]
    if (r.status === 0) return { exit: 0, tool, checked, findings: [] }
    if (r.status === 1 && findings.length > 0) {
      const saved = o.crashDir !== undefined ? persistRedactedCassette(tmpVcr, o.crashDir, hdrs.values) : null
      return { exit: 1, tool, checked, findings: saved ? [...findings, `replay saved: ${saved}`] : findings }
    }
    return fail2(tool, `schemathesis exited ${r.status}: ${r.out.slice(-400)}`)
  } finally { rmSync(cwd, { recursive: true, force: true }) }
}

export interface SchemathesisSingleOptions {
  readonly specPath: string; readonly url: string
  readonly maxExamples?: number | undefined; readonly seed?: number | undefined
  readonly stateful?: boolean | undefined; readonly headers?: readonly string[] | undefined; readonly crashDir?: string | undefined
  readonly bin?: string; readonly env?: NodeJS.ProcessEnv
}

/** Schemathesis against one loopback app: fails on 5xx, undeclared status codes, or response schema drift. */
export async function runSchemathesisSingle(o: SchemathesisSingleOptions): Promise<GateResult> {
  const tool = 'schemathesis'
  if (!isLoopbackUrl(o.url)) return fail2(tool, `REFUSED ${o.url}: only loopback targets are fuzzed`)
  const ops = countOperations(o.specPath)
  if (ops === null || ops === 0) return fail2(tool, `${o.specPath} is not an OpenAPI JSON with operations`)
  const hdrs = normalizeSchemathesisHeaders(o.headers)
  if ('error' in hdrs) return fail2(tool, hdrs.error)
  const cwd = mkdtempSync(join(tmpdir(), 'bedrock-st-'))
  const tmpVcr = join(cwd, 'replay.yaml')
  const vcrArgs = o.crashDir !== undefined ? ['--report', 'vcr', '--report-vcr-path', tmpVcr] : []
  const phases = o.stateful ? 'examples,coverage,fuzzing,stateful' : 'examples,coverage,fuzzing'
  try {
    const env = { ...(o.env ?? process.env), NO_COLOR: '1', PYTHONDONTWRITEBYTECODE: '1' }
    const r = await spawnToolAsync(o.bin ?? 'schemathesis', ['run', resolve(o.specPath), '--url', o.url,
      '--checks', 'not_a_server_error,status_code_conformance,response_schema_conformance',
      '--phases', phases, '--max-examples', String(o.maxExamples ?? 50), '--seed', String(o.seed ?? 1),
      ...hdrs.args, ...vcrArgs, '--no-color'], env, cwd, 300_000)
    if (r.missing) return fail2(tool, 'schemathesis is MISSING: install it (uv tool install schemathesis); this gate never passes unrun')
    const checked = Number(/(\d+) generated/.exec(r.out)?.[1] ?? 0)
    if (checked === 0) return fail2(tool, `schemathesis generated 0 cases (exit ${r.status}): ${r.out.slice(-400)}`)
    if (r.status === 0) return { exit: 0, tool, checked, findings: [] }
    const hits = r.out.matchAll(/^(?:[0-9]+\.\s+|-\s+|Server error|Undocumented HTTP status code|Response violates schema|Runtime Error).*$/gm)
    const findings = [...new Set([...hits].map((m) => m[0].trim()))]
    if (r.status === 1 && findings.length > 0) {
      const saved = o.crashDir !== undefined ? persistRedactedCassette(tmpVcr, o.crashDir, hdrs.values) : null
      return { exit: 1, tool, checked, findings: saved ? [...findings, `replay saved: ${saved}`] : findings }
    }
    return fail2(tool, `schemathesis exited ${r.status}: ${r.out.slice(-400)}`)
  } finally { rmSync(cwd, { recursive: true, force: true }) }
}

const API_GATE_USAGE =
  'usage: api-parity-gate.ts oasdiff <old.json> <new.json> | fuzz <spec.json> <v2-url> <v3-url> [--header=K:V] [--crash-dir=D] | fuzz-single <spec.json> <url> [--stateful] [--header=K:V] [--crash-dir=D]'

export async function main(argv: readonly string[], out: (s: string) => void = (s) => void process.stdout.write(s)): Promise<GateExit> {
  if (argv.includes('--help') || argv.includes('-h')) {
    out(`${API_GATE_USAGE}\n`)
    return 0
  }
  const pos = argv.filter((a) => !a.startsWith('--'))
  const flag = (k: string): string | undefined => argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3)
  const num = (k: string): number | undefined => {
    const v = flag(k)
    return v === undefined ? undefined : Number(v)
  }
  const headers = argv.filter((a) => a.startsWith('--header=')).map((a) => a.slice(9))
  const crashDir = flag('crash-dir')
  const stateful = argv.includes('--stateful')
  const [cmd, a = '', b = '', c = ''] = pos
  const r = cmd === 'oasdiff' && pos.length === 3 ? runOasDiff(a, b)
    : cmd === 'fuzz' && pos.length === 4
      ? await runSchemathesisDiff({
          specPath: a, baseUrl: b, shadowUrl: c, maxExamples: num('max-examples'), seed: num('seed'),
          headers: headers.length > 0 ? headers : undefined, crashDir,
        })
      : cmd === 'fuzz-single' && pos.length === 3
        ? await runSchemathesisSingle({
            specPath: a, url: b, maxExamples: num('max-examples'), seed: num('seed'),
            stateful, headers: headers.length > 0 ? headers : undefined, crashDir,
          })
        : fail2('usage', API_GATE_USAGE)
  out(`${r.exit === 0 ? 'PASS' : r.exit === 1 ? 'FAIL' : 'ERROR'} ${r.tool}: ${r.checked} checked${r.findings.map((f) => `\n  ${f}`).join('')}\n`)
  return r.exit
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2))
