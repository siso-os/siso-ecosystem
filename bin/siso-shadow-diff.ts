#!/usr/bin/env node
// siso-shadow-diff: the 3-way shadow diff on a recorded trace (packages/deploy/shadow). Noise is learned from the two
// baseline answers; status, money, authorization flags and error codes are never masked; ids must map 1-to-1.
//   siso-shadow-diff.ts <trace.json> [--json]   exit 0 equivalent, 1 a finding (one line each), 2 usage or unreadable
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { parityRatchetMain, parseTrace, shadowDiff } from '../packages/deploy/shadow/index.ts'

export function main(argv: readonly string[]): number {
  if (argv[0] === 'ratchet' || argv[0] === '--parity-ratchet') return parityRatchetMain(argv.slice(1))
  let file: string | undefined, json = false
  try {
    const options = { json: { type: 'boolean', default: false } } as const
    const p = parseArgs({ args: [...argv], allowPositionals: true, options })
    file = p.positionals[0]
    json = p.values.json
  } catch (error) {
    process.stderr.write(`siso-shadow-diff: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
  if (file === undefined) {
    process.stderr.write('usage: siso-shadow-diff.ts <trace.json> [--json]\n')
    return 2
  }
  let report
  try {
    report = shadowDiff(parseTrace(readFileSync(file, 'utf8')))
  } catch (error) {
    process.stderr.write(`siso-shadow-diff: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
  if (json) process.stdout.write(`${JSON.stringify(report, null, 1)}\n`)
  else {
    for (const f of report.findings) {
      process.stdout.write(`step ${f.step} ${f.route} ${f.path} ${f.kind}: A ${f.a} C ${f.c} (${f.detail})\n`)
    }
    const verdict = report.ok ? 'equivalent' : `${report.findings.length} finding(s)`
    const tail = `${report.masked.length} noise path(s) masked, ${report.idPairs} id pair(s)`
    process.stdout.write(`siso-shadow-diff: ${verdict}; ${tail}\n`)
  }
  return report.ok ? 0 : 1
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
