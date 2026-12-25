// trace-to-cantrip-bridge.ts — Compile recurring passing agent TraceStep runs into a $0 T0-cantrip ES module.
// Bedrock's trace-lock (copied to ops/graft by `siso adopt`) seals the steps and refuses secrets. No packages, Node 22+ native TypeScript.
// Fail-closed membrane on shell interpolation & secret paths.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, posix, resolve } from 'node:path'
import { must } from '../must.ts'
import { asRecord, parseJson } from '../parse-json.ts'
import { emitCantripModule, emitNegControlTest } from './trace-emit.ts'
import { lockTrace, replaySpell, type SpellManifest } from '../../ops/graft/trace-lock/trace-lock.ts'

export interface TraceStep {
  readonly runId: string; readonly spell: string; readonly seq: number
  readonly kind: 'bash' | 'check' | 'tool' | 'edit' | 'hook'
  readonly command?: string | null; readonly argv?: readonly string[] | null; readonly path?: string | null
  readonly exitCode: number; readonly passed: boolean; readonly wallMs?: number | undefined; readonly tokens?: number | undefined
}
export interface CompiledStep { readonly cmd: string; readonly args: readonly string[]; readonly params: readonly string[] }
export interface RecordedRun { readonly params: Readonly<Record<string, string>>; readonly argv: readonly (readonly string[])[] }
export interface CompileOptions {
  readonly spell?: string | undefined; readonly minRuns?: number
  readonly allowedBins?: ReadonlySet<string>; readonly cantripImportPath?: string
}
export interface CompileResult {
  readonly spell: string; readonly runsAnalyzed: number; readonly traceSha256: string
  readonly steps: readonly CompiledStep[]; readonly params: readonly string[]
  readonly sampleParams: Readonly<Record<string, string>>
  readonly rejectedSteps: readonly { readonly runId: string; readonly seq: number; readonly reason: string }[]
  readonly cantripSource: string; readonly negativeControlTestSource: string
  /** The same steps sealed by Bedrock's trace-lock, and each recorded run as it was, for `replayRecorded`. */
  readonly lockedSpell: SpellManifest; readonly recordedRuns: readonly RecordedRun[]
  readonly baselineStats: { readonly meanWallMs: number; readonly meanTokens: number }
}

/** Empirical break-even threshold from NEON-3: 3 passing casts -> compile in ~1.35 ms, break even at cast #4. */
export const DEFAULT_MIN_RUNS = 3
const DEFAULT_SAFE_BINS: ReadonlySet<string> = new Set([
  'node', 'git', 'python3', 'npm', 'npx', 'rg', 'fd', 'wc', 'diff', 'jq', 'shasum', 'tsc', 'pytest', 'go', 'cargo',
])
const SHELL_META_RE = /[;&|`$><\r\n]/
const SECRET_RE = /(?:^|\/)(?:\.env(?:\..+)?|\.credentials|id_rsa|id_ed25519|secrets?(?:\.[^/]+)?|[^/]+\.(?:pem|key|p12))$/i
const SENSITIVE_SUBPATH_RE = /(?:^|\/)(?:\.git\/config|\.credentials\/|etc\/|private\/etc\/)/i
const PARAM_SLOT_RE = /^\{\{p\d+\}\}$/
const VALID_KINDS = new Set(['bash', 'check', 'tool', 'edit', 'hook'])
const norm = (s: string): string => posix.normalize(s.replaceAll('\\', '/')).replace(/^\.\//, '')

/** Fail-closed token validator: blocks shell metacharacters, traversal, and secret paths. */
export function checkUnsafeToken(token: string, allowSlot = false): string | null {
  if (allowSlot && PARAM_SLOT_RE.test(token)) return null
  if (!token) return 'empty token'
  if (SHELL_META_RE.test(token) || token.includes('$(') || token.includes('${')) return `unsafe shell metacharacter in "${token}"`
  const n = norm(token)
  if (n.startsWith('..') || n.includes('/../') || token.startsWith('~') || token.startsWith('/etc')
    || token.startsWith('/private/etc')) return `path traversal or system path "${token}"`
  if (SECRET_RE.test(n) || SENSITIVE_SUBPATH_RE.test(n)) return `secret/protected path "${token}"`
  return null
}
export function parseTraceJsonl(jsonl: string): TraceStep[] {
  const steps: TraceStep[] = []
  for (const [idx, line] of jsonl.split('\n').entries()) {
    if (line.trim() === '') continue
    let raw: unknown
    try { raw = parseJson(line) } catch { throw new Error(`trace line ${idx + 1}: invalid JSON`) }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`trace line ${idx + 1}: expected JSON object`)
    const o = asRecord(raw)
    if (typeof o['runId'] !== 'string' || !o['runId']) throw new Error(`trace line ${idx + 1}: missing runId`)
    if (typeof o['spell'] !== 'string' || !o['spell']) throw new Error(`trace line ${idx + 1}: missing spell`)
    if (typeof o['seq'] !== 'number' || !Number.isInteger(o['seq']) || o['seq'] < 0) throw new Error(`trace line ${idx + 1}: bad seq`)
    if (typeof o['kind'] !== 'string' || !VALID_KINDS.has(o['kind'])) throw new Error(`trace line ${idx + 1}: bad kind`)
    if (typeof o['exitCode'] !== 'number' || !Number.isInteger(o['exitCode'])) throw new Error(`trace line ${idx + 1}: bad exitCode`)
    if (typeof o['passed'] !== 'boolean') throw new Error(`trace line ${idx + 1}: bad passed`)
    steps.push({
      runId: o['runId'], spell: o['spell'], seq: o['seq'], kind: o['kind'] as TraceStep['kind'],
      command: typeof o['command'] === 'string' ? o['command'] : null,
      argv: Array.isArray(o['argv']) && o['argv'].every((x) => typeof x === 'string') ? o['argv'] : null,
      path: typeof o['path'] === 'string' ? o['path'] : null, exitCode: o['exitCode'], passed: o['passed'],
      wallMs: typeof o['wallMs'] === 'number' ? o['wallMs'] : undefined, tokens: typeof o['tokens'] === 'number' ? o['tokens'] : undefined,
    })
  }
  if (steps.length === 0) throw new Error('trace stream is empty')
  return steps
}

function splitSafeCommand(cmd: string): { argv: string[] } | { reject: string } {
  if (SHELL_META_RE.test(cmd) || cmd.includes('$(') || cmd.includes('${')) return { reject: `unsafe shell interpolation: ${cmd.slice(0, 60)}` }
  const tokens: string[] = []
  let cur = '', quote: '"' | "'" | null = null
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i] ?? ''
    if (quote) { if (ch === quote) quote = null; else cur += ch }
    else if (ch === '"' || ch === "'") quote = ch
    else if (/\s/.test(ch)) { if (cur) { tokens.push(cur); cur = '' } }
    else cur += ch
  }
  if (quote) return { reject: 'unterminated quote in command' }
  if (cur) tokens.push(cur)
  return tokens.length > 0 ? { argv: tokens } : { reject: 'empty command' }
}

function validateStepArgv(step: TraceStep, bins: ReadonlySet<string>): { argv: string[] } | { reject: string } {
  if (step.path) { const badPath = checkUnsafeToken(step.path); if (badPath) return { reject: badPath } }
  const parsed = step.argv ? { argv: [...step.argv] } : step.command ? splitSafeCommand(step.command) : { reject: 'no command or argv' }
  if ('reject' in parsed) return parsed
  const bin = parsed.argv[0] ?? ''
  if (!bins.has(bin)) return { reject: `disallowed executable "${bin}"` }
  for (const tok of parsed.argv) { const bad = checkUnsafeToken(tok); if (bad) return { reject: bad } }
  return parsed
}

const cmdShape = (argv: readonly string[]): string =>
  `${argv[0]}#${argv.length}:${argv.slice(1).map((a) => (a.startsWith('-') ? a : '*')).join('|')}`

function lcsIndices(a: readonly string[], b: readonly string[]): [number, number][] {
  const m = a.length, n = b.length, dp: number[][] = Array.from({ length: m + 1 }, () => Array.from<number>({ length: n + 1 }).fill(0))
  for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) must(dp[i])[j] = a[i] === b[j] ? 1 + (must(dp[i + 1])[j + 1] ?? 0)
    : Math.max(must(dp[i + 1])[j] ?? 0, must(dp[i])[j + 1] ?? 0)
  const pairs: [number, number][] = []
  for (let i = 0, j = 0; i < m && j < n;) { if (a[i] === b[j]) pairs.push([i++, j++]); else if ((must(dp[i + 1])[j] ?? 0) >= (must(dp[i])[j + 1] ?? 0)) i++;
    else j++ }
  return pairs
}
function alignRuns(runs: readonly (readonly string[][])[]): string[][][] {
  let aligned: string[][][] = must(runs[0]).map((cmd) => [cmd])
  for (let r = 1; r < runs.length; r++) aligned = lcsIndices(aligned.map((c) => cmdShape(must(c[0]))),
    must(runs[r]).map(cmdShape)).map(([i, j]) => [...must(aligned[i]), must(must(runs[r])[j])])
  return aligned
}

function parameterizeAligned(aligned: readonly string[][][]) {
  const paramValues = new Map<string, string>(), params: string[] = [], steps: CompiledStep[] = []
  const runParams = must(aligned[0]).map((): Record<string, string> => ({}))
  for (const col of aligned) {
    const cmd = must(col[0])[0] ?? '', args: string[] = [], used = new Set<string>()
    for (let k = 1; k < must(col[0]).length; k++) {
      const vals = col.map((argv) => (argv[k] ?? ''))
      if (vals.every((v) => v === vals[0])) { args.push(vals[0] ?? ''); continue }
      const key = vals.join('\0')
      let name = paramValues.get(key)
      if (!name) { name = `p${params.length}`; paramValues.set(key, name); params.push(name)
        for (const [run, value] of vals.entries()) must(runParams[run])[name] = value }
      args.push(`{{${name}}}`); used.add(name)
    }
    steps.push({ cmd, args, params: [...used] })
  }
  const recordedRuns: RecordedRun[] = runParams.map((run, i) => ({ params: run, argv: aligned.map((col) => must(col[i])) }))
  return { steps, params, sampleParams: must(runParams[0]), recordedRuns }
}

/** Seal the steps with Bedrock's trace-lock. It refuses a secret in any argument, which the path and shell checks above do not look for.
 *  Each slot is its own input, so a constant that happens to contain a recorded value stays a constant. Every step counts as an
 *  effect: its exit code is the result, so trace-lock may not drop one as unread. */
function lockSteps(spell: string, steps: readonly CompiledStep[], params: readonly string[], traceSha256: string): SpellManifest {
  const locked = lockTrace(
    steps.map((s, step) => ({ step, tool: s.cmd, args: { argv: s.args }, output: null, sideEffect: 'reversible' as const })),
    { name: spell, inputs: Object.fromEntries(params.map((p) => [p, `{{${p}}}`])), inputTreeDigest: traceSha256 },
  )
  if (!locked.ok) throw new Error(`trace-lock refused "${spell}": ${locked.reason}: ${locked.detail}`)
  return locked.spell
}

/** Replay the sealed spell with each recorded run's own values: it must ask for exactly the commands that run recorded. Runs nothing. */
export async function replayRecorded(spell: SpellManifest, runs: readonly RecordedRun[], traceSha256: string): Promise<void> {
  for (const [i, run] of runs.entries()) {
    const asked: (readonly unknown[])[] = []
    const res = await replaySpell(spell, {
      inputs: run.params, currentTreeDigest: traceSha256,
      runner: ({ tool, args }) => { asked.push([tool, ...(Array.isArray(args['argv']) ? args['argv'] : [])]); return { exitCode: 0, output: null } },
    })
    if (!res.ok) throw new Error(`replay of run ${i + 1} failed: ${res.reason}: ${res.detail}`)
    if (JSON.stringify(asked) !== JSON.stringify(run.argv)) throw new Error(`replay of run ${i + 1} differs from its recording`)
  }
}

/** Compile >= minRuns passing casts of a recurring spell from traces.jsonl into a $0 T0-cantrip + negative control test. */
export function compileTraces(jsonl: string, opts: CompileOptions = {}): CompileResult {
  const all = parseTraceJsonl(jsonl)
  const spell = opts.spell ?? must(all[0]).spell, minRuns = opts.minRuns ?? DEFAULT_MIN_RUNS, bins = opts.allowedBins ?? DEFAULT_SAFE_BINS
  const byRun = new Map<string, TraceStep[]>()
  for (const s of all) { if (s.spell !== spell) continue; const l = byRun.get(s.runId) ?? []; l.push(s); byRun.set(s.runId, l) }
  const passingArgvRuns: string[][][] = [], rejectedSteps: { runId: string; seq: number; reason: string }[] = []
  let sumWall = 0, sumTok = 0
  for (const [runId, unordered] of byRun) {
    const steps = unordered.toSorted((a, b) => a.seq - b.seq)
    if (!steps.every((s) => s.passed)) continue
    const cmdList: string[][] = []
    let runWall = 0, runTok = 0
    for (const s of steps) {
      runWall += s.wallMs ?? 0; runTok += s.tokens ?? 0
      if ((s.kind !== 'bash' && s.kind !== 'check') || s.exitCode !== 0) continue
      const v = validateStepArgv(s, bins)
      if ('reject' in v) rejectedSteps.push({ runId, seq: s.seq, reason: v.reject }); else cmdList.push(v.argv)
    }
    if (cmdList.length > 0) { passingArgvRuns.push(cmdList); sumWall += runWall; sumTok += runTok }
  }
  if (passingArgvRuns.length < minRuns) throw new Error(`need >= ${minRuns} passing runs for spell "${spell}", got ${passingArgvRuns.length}`)
  const aligned = alignRuns(passingArgvRuns)
  if (aligned.length === 0) throw new Error(`no invariant safe deterministic command sequence found for "${spell}"`)
  const { steps, params, sampleParams, recordedRuns } = parameterizeAligned(aligned)
  const traceSha256 = createHash('sha256').update(jsonl).digest('hex')
  return {
    spell, runsAnalyzed: passingArgvRuns.length, traceSha256, steps, params, sampleParams, rejectedSteps,
    recordedRuns, lockedSpell: lockSteps(spell, steps, params, traceSha256),
    cantripSource: emitCantripModule(spell, steps, params, traceSha256),
    negativeControlTestSource: emitNegControlTest(spell, opts.cantripImportPath ?? './generated-cantrip.ts', params, sampleParams),
    baselineStats: { meanWallMs: Number((sumWall / passingArgvRuns.length).toFixed(2)), meanTokens: Math.round(sumTok / passingArgvRuns.length) },
  }
}

/** Replay every recorded run, then emit cantrip, sealed spell + negative control test to outDir, run node --test with NODE_TEST_CONTEXT
 *  scrubbed, and return strict receipt. */
export async function promoteTracesToDisk(tracesPath: string, outDir: string, opts: CompileOptions = {}) {
  const t0 = performance.now(), raw = readFileSync(resolve(tracesPath), 'utf8')
  const slug = (opts.spell ?? 'cantrip').replace(/[^a-z0-9-]+/gi, '-').toLowerCase()
  const cantripFile = `./${slug}.cantrip.ts`, emittedCantripPath = join(resolve(outDir), `${slug}.cantrip.ts`)
  const emittedTestPath = join(resolve(outDir), `${slug}.cantrip.test.ts`)
  const res = compileTraces(raw, { ...opts, cantripImportPath: cantripFile })
  await replayRecorded(res.lockedSpell, res.recordedRuns, res.traceSha256)
  const lockedSpellPath = join(resolve(outDir), `${slug}.spell.json`)
  mkdirSync(resolve(outDir), { recursive: true })
  writeFileSync(lockedSpellPath, `${JSON.stringify(res.lockedSpell, null, 2)}\n`)
  writeFileSync(emittedCantripPath, res.cantripSource); writeFileSync(emittedTestPath, res.negativeControlTestSource)
  const env = { ...process.env }; delete env['NODE_TEST_CONTEXT']
  let negControlPassed = false
  try { execFileSync('node', ['--test', emittedTestPath], { env, stdio: 'pipe', timeout: 30_000 }); negControlPassed = true } catch { negControlPassed = false }
  return {
    ok: negControlPassed, spell: res.spell, runsAnalyzed: res.runsAnalyzed, traceSha256: res.traceSha256,
    compileMs: Number((performance.now() - t0).toFixed(3)), negControlPassed, runsReplayed: res.recordedRuns.length,
    spellDigest: res.lockedSpell.spellDigest, lockedSpellPath, emittedCantripPath, emittedTestPath, tokens: 0, costUsd: 0,
  }
}
