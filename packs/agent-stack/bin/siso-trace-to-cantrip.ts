#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
// bin/siso-trace-to-cantrip.ts — Executable CLI wrapper for src/cantrips/trace-to-cantrip-bridge.ts (CANTRIP-05).
// Supports --traces <jsonl> --out <dir> [--spell <id>] [--min-runs 3] [--json], --self-test, --help.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DEFAULT_MIN_RUNS, promoteTracesToDisk } from '../src/cantrips/trace-to-cantrip-bridge.ts'

const USAGE = {
  schema: 'siso.cast-abi/1', ok: true, id: 'siso-trace-to-cantrip', tier: 'T0-cantrip', tokens: 0, costUsd: 0,
  usage: [
    'siso-trace-to-cantrip --traces <traces.jsonl> --out <dir> [--spell <id>] [--min-runs 3] [--json]',
    'siso-trace-to-cantrip --self-test [--json]',
  ],
}

async function runBuiltinSelfTest(): Promise<number> {
  const t0 = performance.now()
  const dir = mkdtempSync(join(tmpdir(), 'siso-t2c-selftest-'))
  try {
    const traces = [1, 2, 3].map((r) => JSON.stringify({
      runId: `r${r}`, spell: 'js-syntax-gate', seq: 0, kind: 'check',
      argv: ['node', '--check', `f${r}.mjs`], exitCode: 0, passed: true, wallMs: 42000, tokens: 120000,
    })).join('\n') + '\n'
    const tp = join(dir, 'traces.jsonl')
    writeFileSync(tp, traces, 'utf8')
    const res = await promoteTracesToDisk(tp, join(dir, 'out'), { spell: 'js-syntax-gate' })
    // Planted defect: < minRuns must throw
    const shortPath = join(dir, 'short.jsonl')
    writeFileSync(shortPath, `${JSON.stringify({ runId: 'r1', spell: 'js-syntax-gate', seq: 0, kind: 'check', argv: ['node', '--check', 'a.mjs'], exitCode: 0,
      passed: true })}\n`)
    let shortRejected = false
    try { await promoteTracesToDisk(shortPath, join(dir, 'out2'), { spell: 'js-syntax-gate', minRuns: 3 }) } catch { shortRejected = true }
    const ok = res.ok && res.negControlPassed && shortRejected
    process.stdout.write(`${JSON.stringify({ schema: 'siso.cast-abi/1', ok, exitCode: ok ? 0 : 1, compileMs: res.compileMs, negControlPassed: res
      .negControlPassed, shortTraceRejected: shortRejected, wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0 })}\n`)
    return ok ? 0 : 1
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

export async function main(argv: string[]): Promise<number> {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${JSON.stringify(USAGE)}\n`)
    return 0
  }
  if (argv.includes('--self-test')) return runBuiltinSelfTest()
  let tracesPath = '', outDir = '', spell: string | undefined, minRuns = DEFAULT_MIN_RUNS
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (a === '--json') continue
    if (a === '--traces') tracesPath = argv[++i] ?? ''
    else if (a === '--out') outDir = argv[++i] ?? ''
    else if (a === '--spell') spell = argv[++i]
    else if (a === '--min-runs') minRuns = Number(argv[++i] ?? DEFAULT_MIN_RUNS)
    else { console.error(`siso-trace-to-cantrip: unknown arg ${a}`); return 2 }
  }
  if (!tracesPath || !outDir || !existsSync(resolve(tracesPath))) {
    process.stdout.write(`${JSON.stringify({ ok: false, exitCode: 2, reason: 'required: existing --traces <jsonl> and --out <dir>', tokens: 0, costUsd: 0 })}\n`
    )
    return 2
  }
  try {
    const rep = await promoteTracesToDisk(tracesPath, outDir, { spell, minRuns })
    process.stdout.write(`${JSON.stringify(rep)}\n`)
    return rep.ok ? 0 : 1
  } catch (e) {
    process.stdout.write(`${JSON.stringify({ ok: false, exitCode: 1, reason: (e as Error).message, tokens: 0, costUsd: 0 })}\n`)
    return 1
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))
