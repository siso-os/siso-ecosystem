#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
// bin/siso-atomic-write.ts — Atomic fsync+rename file/dataset writer with format & min-rows guards (NEON-SMS-5 #10).
// Usage: siso-atomic-write --target <file> [--format text|json|jsonl] [--min-rows N] [--min-bytes N] [--dry-run] [--json] -- <cmd...>
//        siso-atomic-write --schema | --self-test
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runAtomicWrite, type AtomicFormat } from '../src/atomic-write.ts'
import { CAST_ABI_SCHEMA, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from '../src/forge/forge-abi.ts'

const SCHEMA = {
  schema: CAST_ABI_SCHEMA, abi: CAST_ABI_SCHEMA, id: 'siso-atomic-write',
  title: 'Atomic Dataset Writer With Format and Row-Floor Guards',
  description: 'Captures producer output, validates JSON/JSONL/text and min-rows/min-bytes floors, and fsync+renames atomically without corrupting existing ' +
    'targets on failure.',
  tier: 'T0-cantrip', tokens: 0, costUsd: 0,
  exitCodes: { '0': 'written-or-dry-run-ok', '1': 'producer-or-validation-fail-target-untouched', '2': 'usage-error' },
  inputs: {
    target: { type: 'path', required: true, allowAbsolute: true, description: 'Destination file path' },
    format: { type: 'string', default: 'text', description: 'text | json | jsonl' },
    'min-rows': { type: 'integer', default: 0, description: 'Minimum parsed row/item count required' },
    'min-bytes': { type: 'integer', default: 0, description: 'Minimum UTF-8 byte length required' },
    'dry-run': { type: 'boolean', default: false, description: 'Validate without writing target' },
  },
}

function runSelfTest(): number {
  const t0 = performance.now()
  const dir = mkdtempSync(join(tmpdir(), 'siso-atomic-selftest-'))
  try {
    const target = join(dir, 'data.jsonl')
    writeFileSync(target, '{"seed":1}\n{"seed":2}\n', 'utf8')
    const badJson = runAtomicWrite({ target, format: 'jsonl', minRows: 2, cmd: ['node', '-e', 'console.log("{broken")'] })
    const untouchedAfterCorrupt = readFileSync(target, 'utf8') === '{"seed":1}\n{"seed":2}\n'
    const lowRows = runAtomicWrite({ target, format: 'jsonl', minRows: 3, cmd: ['node', '-e', 'console.log("{\\"a\\":1}\\n{\\"a\\":2}")'] })
    const untouchedAfterFloor = readFileSync(target, 'utf8') === '{"seed":1}\n{"seed":2}\n'
    const happy = runAtomicWrite({ target, format: 'jsonl', minRows: 3, cmd: ['node', '-e', 'console.log("{\\"a\\":1}\\n{\\"a\\":2}\\n{\\"a\\":3}")'] })
    const ok = !badJson.ok && untouchedAfterCorrupt && !lowRows.ok && untouchedAfterFloor && happy.ok && happy.written && happy.rows === 3
    process.stdout.write(`${JSON.stringify({ schema: CAST_ABI_SCHEMA, ok, exitCode: ok ? 0 : 1, corruptRejected: !badJson.ok, floorRejected: !lowRows.ok,
      targetPreserved: untouchedAfterCorrupt && untouchedAfterFloor, happyWritten: happy.written, wallMs: Number((performance.now() - t0).toFixed(3)),
        tokens: 0, costUsd: 0 })}\n`)
    return ok ? EXIT_OK : EXIT_FAIL
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function main(argv: readonly string[]): number {
  if (argv.includes('--schema')) { process.stdout.write(`${JSON.stringify(SCHEMA)}\n`); return EXIT_OK }
  if (argv.includes('--self-test')) return runSelfTest()
  const sep = argv.indexOf('--')
  const flagArgs = sep >= 0 ? argv.slice(0, sep) : argv
  const cmd = sep >= 0 ? argv.slice(sep + 1) : []
  let target = '', format: AtomicFormat = 'text', minRows = 0, minBytes = 0, dryRun = false
  for (let i = 0; i < flagArgs.length; i++) {
    const a = flagArgs[i] ?? ''
    if (a === '--target') target = flagArgs[++i] ?? ''
    else if (a.startsWith('--target=')) target = a.slice(9)
    else if (a === '--format') format = (flagArgs[++i] ?? 'text') as AtomicFormat
    else if (a.startsWith('--format=')) format = a.slice(9) as AtomicFormat
    else if (a === '--min-rows') minRows = Number(flagArgs[++i] ?? 0)
    else if (a.startsWith('--min-rows=')) minRows = Number(a.slice(11))
    else if (a === '--min-bytes') minBytes = Number(flagArgs[++i] ?? 0)
    else if (a.startsWith('--min-bytes=')) minBytes = Number(a.slice(11))
    else if (a === '--dry-run') dryRun = true
    else if (a === '--json') continue
    else { console.error(`siso-atomic-write: unknown arg ${a}`); return EXIT_USAGE }
  }
  if (!['text', 'json', 'jsonl'].includes(format)) { console.error(`siso-atomic-write: invalid --format ${format}`); return EXIT_USAGE }
  const content = cmd.length === 0 && !process.stdin.isTTY ? readFileSync(0, 'utf8') : undefined
  const rep = runAtomicWrite({ target, format, minRows, minBytes, dryRun, cmd: cmd.length > 0 ? cmd : undefined, content })
  process.stdout.write(`${JSON.stringify(rep)}\n`)
  return rep.exitCode
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
