#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
// bin/siso-stdout-diet.ts — Bounded stdout wrapper (#5 from NEON-SMS-5): caps output to --budget-bytes (default 4096),
// preserves root-cause ERROR lines + head/tail, spills full raw log to --spill-dir, propagates exact exit code.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CAST_ABI_SCHEMA, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from '../src/forge/forge-abi.ts'
import { DEFAULT_BUDGET_BYTES, runStdoutDiet } from '../src/stdout-diet.ts'

export const META = {
  schema: CAST_ABI_SCHEMA, abi: CAST_ABI_SCHEMA, id: 'siso-stdout-diet', title: 'Bounded Stdout Wrapper with Error Preservation and Spill Log',
  description: 'Wraps any command, caps stdout to budget-bytes preserving ERROR lines + head/tail, and spills full log to disk.',
  tier: 'T0-cantrip', tokens: 0, costUsd: 0,
  exitCodes: { 0: 'wrapped-cmd-pass', 1: 'wrapped-cmd-fail', 2: 'usage-or-spawn-error' },
  inputs: {
    'budget-bytes': { type: 'integer', default: DEFAULT_BUDGET_BYTES, min: 256, description: 'Max bytes emitted in summary' },
    'spill-dir': { type: 'path', allowAbsolute: true, description: 'Directory for full spilled logs' },
    cmd: { type: 'string', required: true, description: 'Command after -- separator' },
  },
} as const

function runBuiltinSelfTest(): number {
  const t0 = performance.now()
  const dir = mkdtempSync(join(tmpdir(), 'siso-stdout-diet-selftest-'))
  try {
    const happy = runStdoutDiet({ cmd: ['node', '-e', 'console.log("small ok")'], budgetBytes: 4096, spillDir: dir })
    const noisyScript = 'for (let i = 1; i <= 5000; i++) { console.log(i === 4200 ? "ERROR: planted_defect_line_4200" : `ok line ${i} padding-0123456789`); ' +
      '} process.exitCode = 1;'
    const noisy = runStdoutDiet({ cmd: ['node', '-e', noisyScript], budgetBytes: 4096, spillDir: dir })
    const spillExists = Boolean(noisy.spillPath && existsSync(noisy.spillPath))
    const spillSize = spillExists && noisy.spillPath ? readFileSync(noisy.spillPath, 'utf8').length : 0
    const ok =
      happy.ok && happy.exitCode === 0 && !happy.truncated &&
      !noisy.ok && noisy.exitCode === 1 && noisy.truncated &&
      noisy.outputBytes <= 4096 && noisy.summary.includes('ERROR: planted_defect_line_4200') &&
      spillExists && spillSize > 100_000
    process.stdout.write(`${JSON.stringify({ schema: CAST_ABI_SCHEMA, ok, exitCode: ok ? 0 : 1, happyOk: happy.ok,
      plantedDefectCaught: noisy.exitCode === 1 && noisy.summary.includes('ERROR: planted_defect_line_4200'), outputBytes: noisy.outputBytes,
        rawBytes: noisy.rawBytes, spillSize, wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0 })}\n`)
    return ok ? EXIT_OK : EXIT_FAIL
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

export function main(argv: readonly string[]): number {
  if (!argv.length || argv.includes('--help') || argv.includes('-h') || argv.includes('--schema')) {
    process.stdout.write(`${JSON.stringify(META)}\n`)
    return EXIT_OK
  }
  if (argv.includes('--self-test')) return runBuiltinSelfTest()

  let budgetBytes = DEFAULT_BUDGET_BYTES, spillDir: string | undefined, wantJson = false, dryRun = false
  let cmd: string[] = []
  const sepIdx = argv.indexOf('--')
  const flagArgs = sepIdx >= 0 ? argv.slice(0, sepIdx) : argv
  if (sepIdx >= 0) cmd = argv.slice(sepIdx + 1)

  for (let i = 0; i < flagArgs.length; i++) {
    const a = flagArgs[i] ?? ''
    if (a === '--json') { wantJson = true; continue }
    if (a === '--dry-run') { dryRun = true; continue }
    if (a === '--budget-bytes') { budgetBytes = Number(flagArgs[++i] ?? DEFAULT_BUDGET_BYTES); continue }
    if (a.startsWith('--budget-bytes=')) { budgetBytes = Number(a.slice('--budget-bytes='.length)); continue }
    if (a === '--spill-dir') { spillDir = flagArgs[++i]; continue }
    if (a.startsWith('--spill-dir=')) { spillDir = a.slice('--spill-dir='.length); continue }
    if (a === '--cmd') { const c = flagArgs[++i]; if (c) cmd = c.split(/\s+/).filter(Boolean); continue }
    console.error(`siso-stdout-diet: unknown flag ${a}`)
    return EXIT_USAGE
  }
  if (!Number.isFinite(budgetBytes) || budgetBytes < 256) {
    console.error('siso-stdout-diet: --budget-bytes must be >= 256')
    return EXIT_USAGE
  }
  const rep = runStdoutDiet({ cmd, budgetBytes, spillDir, dryRun })
  if (wantJson) process.stdout.write(`${JSON.stringify(rep)}\n`)
  else {
    process.stdout.write(rep.summary.endsWith('\n') ? rep.summary : `${rep.summary}\n`)
    if (rep.spillPath) console.error(`[siso-stdout-diet] spilled ${rep.rawBytes} B -> ${rep.spillPath}`)
  }
  return rep.exitCode
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
