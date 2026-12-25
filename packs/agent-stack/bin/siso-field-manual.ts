#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
// bin/siso-field-manual.ts — Generate the on-demand SISO Supercharged Agent Field Manual (~/.siso/SUPERCHARGED.md)
// Seat files are not this tool's to write: siso-stack install (sisodias/siso) is their one writer and carries the pointer.
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_MANUAL_REL, refreshFieldManualIfStale, renderFieldManual, writeFieldManual } from '../src/field-manual.ts'
import { CAST_ABI_SCHEMA, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from '../src/forge/forge-abi.ts'

export const META = {
  schema: CAST_ABI_SCHEMA,
  abi: CAST_ABI_SCHEMA,
  id: 'siso-field-manual',
  title: 'SISO Supercharged Agent Field Manual',
  description: 'Auto-generates the on-demand ~/.siso/SUPERCHARGED.md reference from live Bedrock/Agent Stack/SISO OS/local-CI state.',
  tier: 'T0-cantrip',
  tokens: 0,
  costUsd: 0,
  exitCodes: { 0: 'pass', 1: 'domain-fail', 2: 'usage-error' },
  inputs: {
    out: { type: 'path', default: `~/.siso/SUPERCHARGED.md`, allowAbsolute: true, description: 'Destination path for the auto-generated field manual' },
    stdout: { type: 'boolean', default: false, description: 'Print the rendered manual to stdout without writing disk' },
    'dry-run': { type: 'boolean', default: false, description: 'Plan the manual update without mutating disk' },
    json: { type: 'boolean', default: false, description: 'Emit structured JSON report' },
  },
} as const

function runBuiltinSelfTest(): number {
  const t0 = performance.now()
  const home = mkdtempSync(join(tmpdir(), 'siso-field-manual-selftest-'))
  try {
    const gen = writeFieldManual({ homeDir: home, outPath: join(home, DEFAULT_MANUAL_REL), includeTimestamp: false })
    const ok = gen.ok && gen.written
    process.stdout.write(`${JSON.stringify({ schema: CAST_ABI_SCHEMA, ok, exitCode: ok ? 0 : 1, manualBytes: gen.bytes,
      wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0, costUsd: 0 })}\n`)
    return ok ? EXIT_OK : EXIT_FAIL
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

export function main(argv: readonly string[]): number {
  if (argv.includes('--help') || argv.includes('-h') || argv.includes('--schema')) {
    process.stdout.write(`${JSON.stringify(META)}\n`)
    return EXIT_OK
  }
  if (argv.includes('--self-test')) return runBuiltinSelfTest()

  let outPath: string | undefined
  let homeDir: string | undefined
  let wantStdout = false
  let wantJson = false
  let dryRun = false
  let includeTimestamp = true
  let quiet = false
  let refreshIfStaleSec: number | null = null
  const extraScanRoots: string[] = []

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (a === '--stdout') { wantStdout = true; continue }
    if (a === '--json') { wantJson = true; continue }
    if (a === '--quiet') { quiet = true; continue }
    if (a === '--dry-run') { dryRun = true; continue }
    if (['--install-profiles', '--apply', '--check', '--remove', '--profile', '--manual-ref'].includes(a.split('=')[0] ?? '')) {
      console.error(`siso-field-manual: ${a} is gone: siso-stack install is the one writer of seat files (it carries the pointer)`)
      return EXIT_USAGE
    }
    if (a === '--no-timestamp') { includeTimestamp = false; continue }
    if (a === '--refresh-if-stale') { refreshIfStaleSec = Number(argv[++i]); continue }
    if (a.startsWith('--refresh-if-stale=')) { refreshIfStaleSec = Number(a.slice('--refresh-if-stale='.length)); continue }
    if (a === '--out') { outPath = argv[++i]; continue }
    if (a.startsWith('--out=')) { outPath = a.slice('--out='.length); continue }
    if (a === '--home') { homeDir = argv[++i]; continue }
    if (a.startsWith('--home=')) { homeDir = a.slice('--home='.length); continue }
    if (a === '--scan-root') { const r = argv[++i]; if (r) extraScanRoots.push(r); continue }
    if (a.startsWith('--scan-root=')) { extraScanRoots.push(a.slice('--scan-root='.length)); continue }
    console.error(`siso-field-manual: unknown arg ${a}`)
    return EXIT_USAGE
  }

  const effectiveHome = homeDir ?? homedir()

  if (wantStdout) {
    const rendered = renderFieldManual({ homeDir: effectiveHome, includeTimestamp, extraScanRoots })
    process.stdout.write(rendered.markdown)
    return EXIT_OK
  }

  if (refreshIfStaleSec !== null) {
    if (!Number.isFinite(refreshIfStaleSec) || refreshIfStaleSec < 0) {
      console.error('siso-field-manual: --refresh-if-stale requires a non-negative number of seconds')
      return EXIT_USAGE
    }
    const st = refreshFieldManualIfStale({ homeDir: effectiveHome, outPath, maxAgeSeconds: refreshIfStaleSec, dryRun, includeTimestamp, extraScanRoots })
    if (wantJson) {
      process.stdout.write(`${JSON.stringify({ schema: CAST_ABI_SCHEMA, ok: true, exitCode: 0, scriptId: 'siso-field-manual', refreshed: st.refreshed,
        ageSeconds: st.ageSeconds, outPath: st.outPath, tokens: 0, costUsd: 0 })}\n`)
    } else if (!quiet) {
      process.stdout.write(st.refreshed ? `siso-field-manual: refreshed ${st.outPath}\n`
        : `siso-field-manual: fresh (${st.ageSeconds}s < ${refreshIfStaleSec}s)\n`)
    }
    return EXIT_OK
  }

  const manualReport = writeFieldManual({ homeDir: effectiveHome, outPath, dryRun, includeTimestamp, extraScanRoots })
  const ok = manualReport.ok
  const exitCode = ok ? EXIT_OK : EXIT_FAIL

  if (wantJson) {
    const out: Record<string, unknown> = {
      schema: CAST_ABI_SCHEMA,
      ok,
      exitCode,
      scriptId: 'siso-field-manual',
      tokens: 0,
      costUsd: 0,
      manual: { outPath: manualReport.outPath, bytes: manualReport.bytes, sha256: manualReport.sha256, written: manualReport.written,
        dryRun: manualReport.dryRun, machine: manualReport.machine },
    }
    process.stdout.write(`${JSON.stringify(out)}\n`)
    return exitCode
  }

  const verb = manualReport.dryRun ? 'planned' : 'wrote'
  process.stdout.write(`siso-field-manual: ${verb} ${manualReport.outPath} (${manualReport.bytes} B, sha256=${manualReport.sha256.slice(0, 12)})\n`)
  return exitCode
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
