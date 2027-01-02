#!/usr/bin/env node
// siso-heal: the zero-LLM edit-time healer (packages/lint/healer) on one or more TypeScript files.
//   siso-heal.ts --check <file>...   report what the Class-A fixers would change; exit 1 when a file is fixable
//   siso-heal.ts --fix <file>...     apply them (proof before and after, atomic rename); exit 1 on a rollback
//   siso-heal.ts --hook              PostToolUse: read the hook JSON on stdin, fix its tool_input.file_path; exit 0
//   --protect GLOB (repeatable) adds to the fence (money, ledger, auth, capability, secret, migrations, ...).
// Exit 0 clean (or fixed, or fenced), 1 fixable (check) or rolled back or unparseable (fix), 2 usage.
import { readFileSync, realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { parseJson } from '../packages/contract/contract.api.ts'
import { heal } from '../packages/lint/healer/index.ts'
import type { HealResult } from '../packages/lint/healer/index.ts'

const USAGE = 'usage: siso-heal.ts --check|--fix <file>... [--protect GLOB]... [--json] | --hook\n'
const line = (r: HealResult): string => {
  const applied = r.applied.length ? ` [${r.applied.join(', ')}]` : ''
  return `${r.status} ${r.file}${applied} ${r.ms} ms${r.detail ? `: ${r.detail}` : ''}\n`
}

/** The edited file a PostToolUse payload names, when it is TypeScript. */
export function hookTarget(stdin: string): string | null {
  const doc = parseJson(stdin)
  const input = typeof doc === 'object' && doc !== null && 'tool_input' in doc ? doc.tool_input : null
  const file = typeof input === 'object' && input !== null && 'file_path' in input ? input.file_path : null
  return typeof file === 'string' && /\.(?:ts|mts|cts)$/.test(file) ? file : null
}

export function main(argv: readonly string[], stdin = (): string => readFileSync(0, 'utf8')): number {
  let v, files: string[]
  try {
    const p = parseArgs({ args: [...argv], allowPositionals: true, options: {
      check: { type: 'boolean', default: false }, fix: { type: 'boolean', default: false },
      hook: { type: 'boolean', default: false }, json: { type: 'boolean', default: false },
      protect: { type: 'string', multiple: true, default: [] } } })
    v = p.values
    files = p.positionals
  } catch (error) {
    process.stderr.write(`siso-heal: ${error instanceof Error ? error.message : String(error)}\n${USAGE}`)
    return 2
  }
  if (v.hook) {
    const file = hookTarget(stdin())
    if (file !== null) process.stderr.write(`siso-heal: ${line(heal(file, { write: true, protect: v.protect }))}`)
    return 0
  }
  if (v.check === v.fix || files.length === 0) { process.stderr.write(USAGE); return 2 }
  const results = files.map((f) => heal(f, { write: v.fix, protect: v.protect }))
  if (v.json) process.stdout.write(`${JSON.stringify(results, null, 1)}\n`)
  else for (const r of results) process.stdout.write(line(r))
  const red = new Set(v.fix ? ['rolled-back', 'broken'] : ['fixable', 'broken', 'rolled-back'])
  return results.some((r) => red.has(r.status)) ? 1 : 0
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2))
}
