// src/forge/cast-dispatch.ts — Unified push-button dispatcher core for siso-cast.
// Ultra-compact <500-token menu, strict JSON stdout, NODE_TEST_CONTEXT scrub, exit-75 passthrough, casts.jsonl telemetry.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  appendCastTelemetry,
  CAST_ABI_SCHEMA,
  estimateTokens,
  EXIT_DEOPT,
  EXIT_FAIL,
  EXIT_USAGE,
  INDEX_SCHEMA,
  KEBAB_RE,
  loadRegistryIndex,
  scrubbedEnv,
  type IndexEntry,
} from './forge-abi.ts'
import { loadBuiltinT0Entries } from './registry.ts'

const MENU_TOKEN_BUDGET = 500

export interface CastMenuReport {
  readonly schema: typeof INDEX_SCHEMA
  readonly ok: true
  readonly registry: string
  readonly count: number
  readonly menuLines: readonly string[]
  readonly scripts: readonly {
    readonly id: string
    readonly inputs: readonly string[]
    readonly targetCastMs: number
    readonly description: string
    readonly tier: 'T0-cantrip'
  }[]
  readonly estimatedTokens: number
  readonly withinTokenBudget: boolean
  readonly wallMs: number
  readonly tokens: 0
  readonly costUsd: 0
}

export interface CastExecutionResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly wallMs: number
  readonly deopt: boolean
  readonly loggedTelemetry: boolean
}

function formatMenuLine(s: IndexEntry, maxDescLen = 72): string {
  const args = s.inputs.length > 0 ? s.inputs.join(',') : 'none'
  const desc = s.description.length > maxDescLen ? `${s.description.slice(0, maxDescLen - 1)}…` : s.description
  return `${s.id} [${args}] <${s.targetCastMs}ms $0 | ${desc}`
}

function mergedScripts(root: string, includeBuiltins: boolean): readonly IndexEntry[] {
  const forged = loadRegistryIndex(root).scripts
  if (!includeBuiltins) return forged
  const seen = new Set(forged.map((s) => s.id))
  const builtins = loadBuiltinT0Entries().filter((b) => !seen.has(b.id))
  return [...forged, ...builtins].toSorted((a, b) => a.id.localeCompare(b.id))
}

/** Build the ultra-compact <=1-line-per-script, <500-token menu from registry index.json (+ optional built-ins). */
export function buildCastMenu(registryDir: string, opts: { includeBuiltins?: boolean } = {}): CastMenuReport {
  const t0 = performance.now()
  const root = resolve(registryDir)
  const scripts = mergedScripts(root, opts.includeBuiltins === true)
  let maxDesc = 72
  let menuLines = scripts.map((s) => formatMenuLine(s, maxDesc))
  let est = estimateTokens(menuLines.join('\n'))
  while (est >= MENU_TOKEN_BUDGET && maxDesc > 18) {
    maxDesc -= 12
    menuLines = scripts.map((s) => formatMenuLine(s, maxDesc))
    est = estimateTokens(menuLines.join('\n'))
  }
  return {
    schema: INDEX_SCHEMA, ok: true, registry: root, count: scripts.length, menuLines,
    scripts: scripts.map((s) => ({
      id: s.id, inputs: s.inputs, targetCastMs: s.targetCastMs,
      description: s.description.slice(0, maxDesc), tier: s.tier,
    })),
    estimatedTokens: est, withinTokenBudget: est < MENU_TOKEN_BUDGET,
    wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0,
  }
}

/** Execute a registered T0-cantrip with strict timeout, NODE_TEST_CONTEXT scrub, and casts.jsonl telemetry. */
export function castScript(opts: {
  id: string; registryDir: string; args: readonly string[]; cwd?: string; timeoutMs?: number; includeBuiltins?: boolean
}): CastExecutionResult {
  const t0 = performance.now()
  const root = resolve(opts.registryDir)
  const timeoutMs = opts.timeoutMs ?? 15_000

  if (!KEBAB_RE.test(opts.id)) {
    const wallMs = Number((performance.now() - t0).toFixed(3))
    const err = { schema: CAST_ABI_SCHEMA, ok: false, exitCode: EXIT_USAGE, scriptId: opts.id, error: `invalid script id "${opts.id}" (must be kebab-case)`,
      wallMs, tokens: 0, costUsd: 0 }
    return { exitCode: EXIT_USAGE, stdout: `${JSON.stringify(err)}\n`, stderr: `siso-cast: invalid script id "${opts.id}"\n`, wallMs, deopt: false,
      loggedTelemetry: false }
  }

  const scripts = mergedScripts(root, opts.includeBuiltins === true)
  const meta = scripts.find((s) => s.id === opts.id)
  const forgedRunPath = join(root, 'spells', opts.id, 'run.ts')
  const runPath = existsSync(forgedRunPath) ? forgedRunPath : meta?.runAbsPath
  if (!runPath || !existsSync(runPath)) {
    const wallMs = Number((performance.now() - t0).toFixed(3))
    const err = { schema: CAST_ABI_SCHEMA, ok: false, exitCode: EXIT_USAGE, scriptId: opts.id, error: `script "${opts.id}" not found in registry ${root}`,
      wallMs, tokens: 0, costUsd: 0 }
    return { exitCode: EXIT_USAGE, stdout: `${JSON.stringify(err)}\n`, stderr: `siso-cast: script "${opts.id}" not found\n`, wallMs, deopt: false,
      loggedTelemetry: false }
  }

  const isMetaQuery = opts.args.includes('--schema') || opts.args.includes('--self-test')
  const childArgs = ['--no-warnings=ExperimentalWarning', runPath, ...opts.args]
  if (!isMetaQuery && !opts.args.includes('--json')) childArgs.push('--json')

  const res = spawnSync('node', childArgs, {
    cwd: opts.cwd ?? process.cwd(), env: scrubbedEnv(), encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs,
  })
  const wallMs = Number((performance.now() - t0).toFixed(3))
  let exitCode: number
  let stdout = res.stdout ?? ''
  const stderr = res.stderr ?? ''

  if (res.error && (res.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
    exitCode = 124
    stdout = `${JSON.stringify({ schema: CAST_ABI_SCHEMA, ok: false, exitCode: 124, scriptId: opts.id, error: `script timed out after ${timeoutMs}ms`, wallMs,
      tokens: 0, costUsd: 0 })}\n`
  } else if (res.error) {
    exitCode = EXIT_FAIL
    stdout = `${JSON.stringify({ schema: CAST_ABI_SCHEMA, ok: false, exitCode: EXIT_FAIL, scriptId: opts.id, error: res.error.message, wallMs, tokens: 0,
      costUsd: 0 })}\n`
  } else {
    exitCode = res.status ?? EXIT_FAIL
    if (!stdout.trim()) {
      stdout = `${JSON.stringify({ schema: CAST_ABI_SCHEMA, ok: exitCode === 0, exitCode, scriptId: opts.id,
        error: stderr.trim() || `exited with code ${exitCode}`, wallMs, tokens: 0, costUsd: 0 })}\n`
    }
  }

  const deopt = exitCode === EXIT_DEOPT
  let loggedTelemetry = false
  if (!isMetaQuery) {
    appendCastTelemetry(root, {
      ts: new Date().toISOString(), id: opts.id, exitCode, wallMs, deopt, ok: exitCode === 0,
      savedTokensEst: meta?.savedTokensEst ?? 800, savedWallMsEst: meta?.savedWallMsEst ?? 2500,
    })
    loggedTelemetry = true
  }
  return { exitCode, stdout, stderr, wallMs, deopt, loggedTelemetry }
}

/** Extract dispatcher flags (--registry, --timeout-ms) while forwarding script flags untouched. */
export function splitDispatcherArgs(argv: readonly string[], defaultRegistry: string): {
  registryDir: string; timeoutMs: number; wantJson: boolean; passthrough: string[]
} {
  let registryDir = defaultRegistry, timeoutMs = 15_000, wantJson = false
  const passthrough: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (a === '--registry') { registryDir = argv[++i] ?? registryDir; continue }
    if (a.startsWith('--registry=')) { registryDir = a.slice('--registry='.length); continue }
    if (a === '--timeout-ms') { timeoutMs = Number(argv[++i] ?? timeoutMs); continue }
    if (a.startsWith('--timeout-ms=')) { timeoutMs = Number(a.slice('--timeout-ms='.length)); continue }
    if (a === '--json') { wantJson = true; passthrough.push(a); continue }
    passthrough.push(a)
  }
  return { registryDir, timeoutMs, wantJson, passthrough }
}
