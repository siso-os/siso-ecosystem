#!/usr/bin/env node
// siso-bullshit-detector: $0 deterministic scan of markdown, specs or a PR diff. See src/bullshit-detector.ts for the four rules.
//   siso-bullshit-detector <path|dir|-> ... [--json] [--diff]
//   git diff main | siso-bullshit-detector - --diff
// Exit codes: 0 clean, 1 findings, 2 usage or unreadable path.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { scanText, type BsFinding } from '../src/bullshit-detector.ts'

const USAGE = 'usage: siso-bullshit-detector <path|dir|-> ... [--json] [--diff]'
const SKIP = new Set(['node_modules', '.git'])

function expand(p: string): string[] {
  if (!statSync(p).isDirectory()) return [p]
  return readdirSync(p).toSorted().flatMap((n) => (SKIP.has(n) ? [] : expand(join(p, n)))).filter((f) => statSync(f).isDirectory()
    || /\.(md|markdown|txt)$/.test(f))
}

export function main(argv: string[]): number {
  const paths = argv.filter((a) => a === '-' || !a.startsWith('-'))
  const flags = argv.filter((a) => a !== '-' && a.startsWith('-'))
  const bad = flags.find((f) => !['--json', '--diff'].includes(f))
  if (bad) { console.error(`unknown argument: ${bad}\n${USAGE}`); return 2 }
  if (!paths.length) { console.error(USAGE); return 2 }
  const missing = paths.filter((p) => p !== '-' && !existsSync(p))
  if (missing.length) { console.error(`no such path: ${missing.join(', ')}`); return 2 }
  const diff = flags.includes('--diff')
  const findings: BsFinding[] = []
  for (const p of paths) {
    if (p === '-') { findings.push(...scanText(readFileSync(0, 'utf8'), '<stdin>', { diff })); continue }
    for (const f of expand(p)) findings.push(...scanText(readFileSync(f, 'utf8'), f, { diff }))
  }
  if (flags.includes('--json')) console.log(JSON.stringify({ ok: findings.length === 0, findings }, null, 2))
  else if (findings.length) {
    for (const f of findings) console.log(`${`${f.file}:${f.line}`.padEnd(40)} ${f.rule.padEnd(22)} ${f.match}`)
    console.error(`bullshit-detector: ${findings.length} finding(s)`)
  } else console.log('bullshit-detector: clean')
  return findings.length ? 1 : 0
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
