// ui-gate: three UI walls on real tools, each failing closed.
//   node ui-gate.ts bombadil <url> [--time-limit=10s] [--width=W] [--height=H] [--spec=F] [--reproduce=T] [--trace-dir=D] [--cookie-file=F] [--header=K=V]
//   node ui-gate.ts odiff <base.png> <candidate.png>    odiff pixel comparison, any changed pixel or layout fails
//   node ui-gate.ts csp '<Content-Security-Policy>'     built-in lint: unsafe-inline/eval, bare schemes, *, frame-ancestors, object-src
// Exit: 0 clean over >0 checked items, 1 a finding (violation, pixel diff, weak CSP), 2 tool missing, refused URL, 0 checked or nothing pressed.
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readCookieFileLines } from './auth-headers.ts'
import { classifyOrigin } from './dev-fuzz-guard.ts'

export type GateExit = 0 | 1 | 2
export interface UiGateResult {
  readonly exit: GateExit; readonly tool: string; readonly checked: number; readonly findings: readonly string[]; readonly launched: boolean
}
export interface BombadilRunOptions {
  readonly timeLimit?: string | undefined
  readonly spec?: string | undefined
  readonly width?: number | undefined
  readonly height?: number | undefined
  readonly reproduce?: string | undefined
  readonly traceDir?: string | undefined
  readonly cookieFile?: string | undefined
  readonly headers?: readonly string[] | undefined
  readonly bin?: string
  readonly env?: NodeJS.ProcessEnv
}
const fail2 = (tool: string, why: string, launched = false): UiGateResult => ({ exit: 2, tool, checked: 0, findings: [why], launched })
const isMissing = (e: unknown): boolean => typeof e === 'object' && e !== null && 'code' in e && e.code === 'ENOENT'

/** The exact Bombadil 0.8 command: headless, optional viewport/spec/cookies/headers/reproduce, trace kept in `trace`. */
export const bombadilArgs = (
  url: string,
  timeLimit: string,
  trace: string,
  opts: {
    readonly spec?: string | undefined
    readonly width?: number | undefined
    readonly height?: number | undefined
    readonly reproduce?: string | undefined
    readonly cookies?: readonly string[] | undefined
    readonly headers?: readonly string[] | undefined
  } = {},
): string[] => {
  const args = ['browser', 'test', '--headless']
  if (opts.reproduce !== undefined) {
    args.push('--reproduce', opts.reproduce)
  } else {
    args.push('--exit-on-violation', '--time-limit', timeLimit)
  }
  if (opts.width !== undefined) args.push('--width', String(opts.width))
  if (opts.height !== undefined) args.push('--height', String(opts.height))
  for (const c of opts.cookies ?? []) args.push('--cookie', c)
  for (const h of opts.headers ?? []) args.push('--header', h)
  args.push('--output-path', trace, url)
  if (opts.spec !== undefined) args.push(opts.spec)
  return args
}

/** Bombadil against `url`. dev-fuzz-guard judges the origin first: a refused URL never launches a browser. */
export async function runBombadil(url: string, opts: BombadilRunOptions = {}): Promise<UiGateResult> {
  const tool = 'bombadil', verdict = classifyOrigin(url, opts.env)
  if (!verdict.allowed) return fail2(tool, `dev-fuzz-guard: REFUSED ${url}: ${verdict.reason}`)
  const limit = opts.timeLimit ?? '10s'
  if (opts.reproduce === undefined && (!/^\d{1,3}s$/.test(limit) || Number.parseInt(limit, 10) > 300)) {
    return fail2(tool, `--time-limit "${limit}" must be like 10s, at most 300s`)
  }
  for (const [label, val] of [['--width', opts.width], ['--height', opts.height]] as const) {
    if (val !== undefined && (!Number.isInteger(val) || val < 240 || val > 4096)) {
      return fail2(tool, `${label} must be an integer 240..4096 (got ${String(val)})`)
    }
  }
  const spec = opts.spec === undefined ? undefined : resolve(opts.spec)
  if (spec !== undefined && !existsSync(spec)) return fail2(tool, `--spec not found: ${opts.spec}`)
  const reproduce = opts.reproduce === undefined ? undefined : resolve(opts.reproduce)
  if (reproduce !== undefined && !existsSync(reproduce)) return fail2(tool, `--reproduce trace not found: ${opts.reproduce}`)
  let cookies: readonly string[] | undefined
  if (opts.cookieFile !== undefined) {
    try { cookies = readCookieFileLines(opts.cookieFile) } catch (e) {
      return fail2(tool, e instanceof Error ? e.message : String(e))
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'bedrock-bombadil-')), trace = join(dir, 'trace.bin'), bin = opts.bin ?? 'bombadil'
  try {
    const args = bombadilArgs(url, limit, trace, {
      spec, width: opts.width, height: opts.height, reproduce, cookies, headers: opts.headers,
    })
    const r = await new Promise<{ status: number | null; out: string; missing: boolean }>((done) => {
      const p = spawn(bin, args, { env: { ...(opts.env ?? process.env), TMPDIR: dir }, cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] }) // Chrome's profile too
      let out = ''
      const timer = setTimeout(() => { out += '\nKILLED: past the time limit + 60 s'; p.kill('SIGKILL') }, 360_000)
      p.stdout.on('data', (d: Buffer) => { out += d.toString() })
      p.stderr.on('data', (d: Buffer) => { out += d.toString() })
      p.on('error', (e) => { clearTimeout(timer); done({ status: null, out: e.message, missing: isMissing(e) }) })
      p.on('close', (status) => { clearTimeout(timer); done({ status, out, missing: false }) })
    })
    if (r.missing) return fail2(tool, 'bombadil is MISSING: install it (brew install bombadil); this gate never passes unrun')
    const states = existsSync(trace) // one JSON line per explored state
      ? spawnSync(bin, ['trace', '--json', trace], { encoding: 'utf8', maxBuffer: 64 << 20 }).stdout.split('\n').filter((l) => l.startsWith('{')).length : 0
    if (states === 0) return fail2(tool, `bombadil explored 0 states (exit ${r.status}): ${r.out.slice(-400)}`, true)
    const violations = /finding (\d+) violation/.exec(r.out)
    if (states === 1 && r.status === 0 && !violations && reproduce === undefined) {
      return fail2(tool, `bombadil loaded the page and pressed nothing in ${limit}: too slow to judge it. Raise --time-limit`, true)
    }
    if (r.status === 0 && !violations) return { exit: 0, tool, checked: states, findings: [], launched: true }
    if (!violations) return fail2(tool, `bombadil exited ${r.status}: ${r.out.slice(-400)}`, true)
    const findings = [violations[0], ...r.out.split('\n').filter((l) => /^\s+- "/.test(l)).map((l) => l.trim())]
    if (opts.traceDir !== undefined && existsSync(trace)) {
      const destDir = resolve(opts.traceDir)
      mkdirSync(destDir, { recursive: true })
      const saved = join(destDir, 'bombadil-trace.bin')
      copyFileSync(trace, saved)
      if (process.platform !== 'win32' && (cookies !== undefined || (opts.headers?.length ?? 0) > 0)) chmodSync(saved, 0o600)
      findings.push(`trace saved: ${saved} (reproduce with --reproduce=${saved})`)
    }
    return { exit: 1, tool, checked: states, findings, launched: true }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

/** odiff on each [base, candidate] pair; any pixel (22) or layout (21) difference fails; a diff PNG goes to `diffDir`. */
export function runOdiff(pairs: ReadonlyArray<readonly [string, string]>, opts: { bin?: string; diffDir?: string; threshold?: number } = {}): UiGateResult {
  const tool = 'odiff'
  if (pairs.length === 0) return fail2(tool, 'no image pairs: 0 would be checked')
  const findings: string[] = []
  for (const [i, [base, cand]] of pairs.entries()) {
    if (!existsSync(base) || !existsSync(cand)) return fail2(tool, `missing image: ${existsSync(base) ? cand : base}`)
    const diff = opts.diffDir === undefined ? [] : [join(opts.diffDir, `diff-${i}.png`)]
    const args = [base, cand, ...diff, '--fail-on-layout', '--threshold', String(opts.threshold ?? 0), '--parsable-stdout']
    const r = spawnSync(opts.bin ?? 'odiff', args, { encoding: 'utf8' })
    if (isMissing(r.error)) return fail2(tool, 'odiff is MISSING: install it (npm i -g odiff-bin); this gate never passes unrun')
    if (r.status === 21 || r.status === 22) findings.push(`${base} vs ${cand}: ${r.status === 21 ? 'layout differs' : `pixels differ (${r.stdout.trim()})`}`)
    else if (r.status !== 0) return fail2(tool, `odiff exited ${r.status}: ${`${r.stdout}${r.stderr}`.slice(-300)}`)
  }
  return { exit: findings.length > 0 ? 1 : 0, tool, checked: pairs.length, findings, launched: true }
}

const SCRIPT_RISK = new Set(["'unsafe-inline'", "'unsafe-eval'", 'https:', 'http:', 'data:', '*'])

/** A Content-Security-Policy that stops injected script, plugin content and framing, or the reasons it does not. */
export function lintCsp(header: string): UiGateResult {
  const dirs = new Map(header.split(';').map((d) => d.trim().toLowerCase().split(/\s+/)).filter((p) => p[0]).map((p) => [p[0] ?? '', p.slice(1)]))
  if (dirs.size === 0) return { exit: 1, tool: 'csp', checked: 0, findings: ['no Content-Security-Policy at all'], launched: false }
  const findings: string[] = [], script = dirs.get('script-src') ?? dirs.get('default-src')
  if (script === undefined) findings.push('neither script-src nor default-src: script is unrestricted')
  for (const src of script ?? []) if (SCRIPT_RISK.has(src)) findings.push(`script sources allow ${src}`)
  const object = dirs.get('object-src') ?? dirs.get('default-src')
  if (object?.join(' ') !== "'none'") findings.push(`object-src is ${object ? object.join(' ') : 'missing'}: set object-src 'none'`)
  if (!dirs.has('frame-ancestors')) findings.push("frame-ancestors is missing: clickjacking (set frame-ancestors 'none' or 'self')")
  return { exit: findings.length > 0 ? 1 : 0, tool: 'csp', checked: dirs.size, findings, launched: false }
}

const UI_GATE_USAGE = [
  'usage: ui-gate.ts bombadil <url> [--time-limit=10s] [--width=W] [--height=H] [--spec=F] [--reproduce=T] [--trace-dir=D] [--cookie-file=F] [--header=K=V]',
  '     | ui-gate.ts odiff <base.png> <candidate.png>',
  '     | ui-gate.ts csp <policy>',
].join('\n')

export async function main(argv: readonly string[], out: (s: string) => void = (s) => void process.stdout.write(s)): Promise<GateExit> {
  if (argv.includes('--help') || argv.includes('-h')) {
    out(`${UI_GATE_USAGE}\n`)
    return 0
  }
  const pos = argv.filter((a) => !a.startsWith('--')), [cmd, a = '', b = ''] = pos
  const flag = (k: string): string | undefined => argv.find((x) => x.startsWith(`--${k}=`))?.slice(k.length + 3)
  const intFlag = (k: string): number | undefined => {
    const raw = flag(k)
    return raw === undefined ? undefined : Number(raw)
  }
  const headers = argv.filter((x) => x.startsWith('--header=')).map((x) => x.slice(9))
  const r = cmd === 'bombadil' && pos.length === 2 ? await runBombadil(a, {
    timeLimit: flag('time-limit'), spec: flag('spec'), width: intFlag('width'), height: intFlag('height'),
    reproduce: flag('reproduce'), traceDir: flag('trace-dir'), cookieFile: flag('cookie-file'), headers,
  })
    : cmd === 'odiff' && pos.length === 3 ? runOdiff([[a, b]])
      : cmd === 'csp' && pos.length === 2 ? lintCsp(a)
        : fail2('usage', UI_GATE_USAGE)
  out(`${r.exit === 0 ? 'PASS' : r.exit === 1 ? 'FAIL' : 'ERROR'} ${r.tool}: ${r.checked} checked${r.findings.map((f) => `\n  ${f}`).join('')}\n`)
  return r.exit
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2))
