// src/forge/from-traces.ts — Compile recurring passing agent traces into a verified $0 T0-cantrip bundle.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { checkUnsafeToken, DEFAULT_SAFE_BINS, EXIT_FAIL, EXIT_USAGE, FORGE_SCHEMA, type InputSchemaMap } from './forge-abi.ts'
import { splitSafeCommand, type CompiledStep } from './emitters.ts'
import { forgeNew, type ForgeReceipt } from './meta-generators.ts'
import { must } from '../must.ts'
import { asRecord, parseJson } from '../parse-json.ts'

export interface TraceStep {
  readonly runId: string; readonly spell: string; readonly seq: number
  readonly kind: 'bash' | 'check' | 'tool' | 'edit' | 'hook'
  readonly command?: string | null; readonly argv?: readonly string[] | null; readonly path?: string | null
  readonly exitCode: number; readonly passed: boolean; readonly wallMs?: number | undefined; readonly tokens?: number | undefined
}

const VALID_TRACE_KINDS = new Set(['bash', 'check', 'tool', 'edit', 'hook'])

function parseTraceJsonl(jsonl: string): TraceStep[] {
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
    if (typeof o['kind'] !== 'string' || !VALID_TRACE_KINDS.has(o['kind'])) throw new Error(`trace line ${idx + 1}: bad kind`)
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

const cmdShape = (argv: readonly string[]): string => `${argv[0]}#${argv.length}:${argv.slice(1).map((a) => (a.startsWith('-') ? a : '*')).join('|')}`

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
  const paramValues = new Map<string, string>(), params: string[] = [], sampleParams: Record<string, string> = {}, steps: CompiledStep[] = []
  for (const col of aligned) {
    const cmd = must(col[0])[0] ?? '', args: string[] = [], used = new Set<string>()
    for (let k = 1; k < must(col[0]).length; k++) {
      const vals = col.map((argv) => (argv[k] ?? ''))
      if (vals.every((v) => v === vals[0])) { args.push(vals[0] ?? ''); continue }
      const key = vals.join('\0')
      let name = paramValues.get(key)
      if (!name) { name = `p${params.length}`; paramValues.set(key, name); params.push(name); sampleParams[name] = (vals[0] ?? '') }
      args.push(`{{${name}}}`); used.add(name)
    }
    steps.push({ cmd, args, params: [...used] })
  }
  return { steps, params, sampleParams }
}

export function forgeFromTraces(opts: { tracesPath: string; id: string; spell?: string | undefined; title?: string | undefined; minRuns?: number;
  outDir: string; force?: boolean }): ForgeReceipt {
  const t0 = performance.now()
  const fail = (exitCode: number, reason: string): ForgeReceipt => ({
    schema: FORGE_SCHEMA, ok: false, exitCode, mode: 'from-traces', id: opts.id, registered: false, reason, wallMs: Number((performance.now() - t0).toFixed(3)),
      tokens: 0, costUsd: 0,
  })
  const absTraces = resolve(opts.tracesPath)
  if (!existsSync(absTraces)) return fail(EXIT_USAGE, `traces file missing: ${absTraces}`)
  let all: TraceStep[]
  const raw = readFileSync(absTraces, 'utf8')
  try { all = parseTraceJsonl(raw) } catch (e) { return fail(EXIT_USAGE, (e as Error).message) }

  const spell = opts.spell ?? must(all[0]).spell, minRuns = opts.minRuns ?? 3
  const byRun = new Map<string, TraceStep[]>()
  for (const s of all) { if (s.spell !== spell) continue; const list = byRun.get(s.runId) ?? []; list.push(s); byRun.set(s.runId, list) }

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
      if (s.path) { const badPath = checkUnsafeToken(s.path); if (badPath) { rejectedSteps.push({ runId, seq: s.seq, reason: badPath }); continue } }
      const parsed = s.argv ? { argv: [...s.argv] } : s.command ? splitSafeCommand(s.command) : { reject: 'no command or argv' }
      if ('reject' in parsed) { rejectedSteps.push({ runId, seq: s.seq, reason: parsed.reject }); continue }
      const bin = parsed.argv[0] ?? ''
      if (!DEFAULT_SAFE_BINS.has(bin)) { rejectedSteps.push({ runId, seq: s.seq, reason: `disallowed executable "${bin}"` }); continue }
      let badTok: string | null = null
      for (const tok of parsed.argv) { badTok = checkUnsafeToken(tok); if (badTok) break }
      if (badTok) { rejectedSteps.push({ runId, seq: s.seq, reason: badTok }); continue }
      cmdList.push(parsed.argv)
    }
    if (cmdList.length > 0) { passingArgvRuns.push(cmdList); sumWall += runWall; sumTok += runTok }
  }

  if (passingArgvRuns.length < minRuns) return fail(EXIT_FAIL, `need >= ${minRuns} passing runs for spell "${spell}", got ${passingArgvRuns.length}`)
  const aligned = alignRuns(passingArgvRuns)
  if (aligned.length === 0) return fail(EXIT_FAIL, `no invariant deterministic command sequence found for "${spell}"`)

  const { steps, params, sampleParams } = parameterizeAligned(aligned)
  const inputs: InputSchemaMap = {}
  for (const p of params) inputs[p] = { type: 'path', required: true, allowAbsolute: false, description: `Parameterized trace argument ${p}` }
  const traceSha256 = createHash('sha256').update(raw).digest('hex')
  const meanWallMs = Number((sumWall / passingArgvRuns.length).toFixed(2)), meanTokens = Math.round(sumTok / passingArgvRuns.length)

  const receipt = forgeNew({
    id: opts.id, title: opts.title ?? `Trace-Compiled Cantrip ${opts.id}`,
    description: `Compiled from ${passingArgvRuns.length} passing trace runs of ${spell} (${steps.length} invariant steps, ${params.length} params).`,
    inputs, steps, sampleInputs: sampleParams, outDir: opts.outDir,
    savedTokensEst: meanTokens > 0 ? meanTokens : 1200, savedWallMsEst: meanWallMs > 0 ? Math.round(meanWallMs) : 2500,
    force: opts.force, sourceMode: 'from-traces', traceSha256,
  })
  return { ...receipt, wallMs: Number((performance.now() - t0).toFixed(3)), details: { spell, runsAnalyzed: passingArgvRuns.length, traceSha256,
    stepsCompiled: steps.length, params, rejectedSteps, baselineStats: { meanWallMs, meanTokens } } }
}
