// dev-fuzz-guard: the only way a product launches Bombadil (random-click exploration) or Schemathesis (API fuzz).
//   node dev-fuzz-guard.ts <url> [--time-limit=20s] [--dry-run]
// It HARD REFUSES (exit 1, before any browser or fuzzer starts) every origin that is not loopback or dev.example.com / *.dev.example.com.
// Random clicks fire writes and LIVE must never break, so there is no flag to bypass it. The product domain here is example.com.
// Parsed with the WHATWG URL parser, so `dev.example.com:x@app.example.com`, trailing dots, upper case, decimal/hex IPv4 and
// `dev.example.com.evil.com` are judged on the host the browser would really connect to.
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export type OriginKind = 'loopback' | 'dev' | 'live' | 'other' | 'invalid'
export interface Verdict { allowed: boolean; kind: OriginKind; host: string; reason: string }

const parseHostList = (raw: string | undefined): Set<string> =>
  new Set((raw ?? '').split(',').map((h) => h.trim().toLowerCase().replace(/\.+$/, '')).filter(Boolean))

const isDevLabelHost = (host: string): boolean => /^dev(?:\.|-)/.test(host) && host.includes('.')

export function classifyOrigin(raw: string, env: NodeJS.ProcessEnv = process.env): Verdict {
  let u: URL
  try { u = new URL(raw) } catch { return { allowed: false, kind: 'invalid', host: '', reason: `"${raw}" is not an absolute URL` } }
  const host = u.hostname.toLowerCase().replace(/\.+$/, '')
  const no = (kind: OriginKind, reason: string): Verdict => ({ allowed: false, kind, host, reason })
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return no('invalid', `protocol ${u.protocol} is not http(s)`)
  if (u.username || u.password) return no('invalid', 'credentials in the URL are refused (userinfo can disguise the real host)')
  const liveHosts = parseHostList(env['SISO_LIVE_HOSTS'])
  if (liveHosts.has(host)) return no('live', `${host} is listed in SISO_LIVE_HOSTS: fuzzing LIVE is forbidden`)
  if (host === 'example.com' || host.endsWith('.example.com')) {
    if (host === 'dev.example.com' || host.endsWith('.dev.example.com')) return { allowed: true, kind: 'dev', host, reason: 'dev drill host' }
    return no('live', `${host} is LIVE or a non-dev product host: fuzzing it is forbidden`)
  }
  const v4 = /^127\.\d+\.\d+\.\d+$/.test(host)
  if (v4 || host === 'localhost' || host.endsWith('.localhost') || host === '[::1]') return { allowed: true, kind: 'loopback', host, reason: 'loopback' }
  const devHosts = parseHostList(env['SISO_DEV_HOSTS'])
  if (devHosts.has(host) && isDevLabelHost(host)) return { allowed: true, kind: 'dev', host, reason: 'allowlisted SISO_DEV_HOSTS dev host' }
  return no('other', `${host || '(empty host)'} is neither loopback nor dev.* (allowlist via SISO_DEV_HOSTS)`)
}

export const assertDrillOrigin = (url: string): Verdict => {
  const v = classifyOrigin(url)
  if (!v.allowed) throw new Error(`dev-fuzz-guard: REFUSED ${url}: ${v.reason}`)
  return v
}

/** Stricter guard for local security probes: allows ONLY loopback (127.*, localhost, *.localhost, [::1]), refusing dev.* too. */
export const assertLoopbackOrigin = (url: string, env: NodeJS.ProcessEnv = process.env): Verdict => {
  const v = classifyOrigin(url, env)
  if (!v.allowed || v.kind !== 'loopback') {
    throw new Error(`dev-fuzz-guard: REFUSED ${url}: loopback only (${v.reason})`)
  }
  return v
}

/** Verified against real bombadil 0.8.1: headless mode, exit on first violation, explicit --time-limit. */
export interface Plan { cmd: string; args: string[] }
export function buildCommand(url: string, timeLimit = '20s'): Plan {
  assertDrillOrigin(url)
  const secs = /^(\d{1,3})([sm])$/.exec(timeLimit)
  if (!secs || Number(secs[1]) * (secs[2] === 'm' ? 60 : 1) > 300) throw new Error(`dev-fuzz-guard: --time-limit "${timeLimit}" must be like 20s, at most 5m`)
  return { cmd: 'bombadil', args: ['browser', 'test', '--headless', '--exit-on-violation', '--time-limit', timeLimit, url] }
}

export interface Io { out: (s: string) => void; err: (s: string) => void; run: (p: Plan) => number }
const realIo: Io = {
  out: (s) => void process.stdout.write(s), err: (s) => void process.stderr.write(s),
  run: (p) => { const r = spawnSync(p.cmd, p.args, { stdio: 'inherit' }); return r.error ? 127 : r.status ?? 1 },
}

export function main(argv: string[], io: Io = realIo): number {
  const urls = argv.filter((a) => !a.startsWith('--'))
  const hidden = argv.filter((a) => a.startsWith('--') && /:\/\//.test(a))
  if (urls.length !== 1 || hidden.length) { io.err(`dev-fuzz-guard: REFUSED: exactly one URL and no URLs hidden in flags (got ${urls.length} + ${hidden.length})\n`); return 1 }
  try {
    const plan = buildCommand(urls[0] ?? '', argv.find((a) => a.startsWith('--time-limit='))?.slice(13))
    if (argv.includes('--dry-run')) { io.out(`${plan.cmd} ${plan.args.join(' ')}\n`); return 0 }
    return io.run(plan)
  } catch (e) { io.err(`${(e as Error).message}\n`); return 1 }
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exit(main(process.argv.slice(2)))
