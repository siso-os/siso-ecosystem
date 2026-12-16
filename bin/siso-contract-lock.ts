#!/usr/bin/env node
// siso-contract-lock: compile a route+schema manifest into contract.lock.json, check a lock is current, and classify
// the change between two locks (packages/contract/lockfile.ts).
//   siso-contract-lock.ts compile <manifest.json> [--out contract.lock.json]   write (or print) the sorted lock
//   siso-contract-lock.ts check <manifest.json> <lock.json>                    exit 1 when the lock is stale
//   siso-contract-lock.ts diff <old.lock.json> <new.lock.json> [--json]       exit 1 on BREAKING (route, path, kind)
// Exit 0 SAFE or ADDITIVE (or a current lock), 1 BREAKING (or stale), 2 usage or an unreadable file.
import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { compileLock, diffLocks, parseJson, readLock, renderLock } from '../packages/contract/contract.api.ts'

const USAGE = 'usage: siso-contract-lock.ts compile <manifest> [--out FILE] | check <manifest> <lock>'
  + ' | diff <old> <new> [--json]\n'
const load = (f: string): unknown => parseJson(readFileSync(f, 'utf8'))

function run(cmd: string, files: readonly string[], out: string | undefined, json: boolean): number {
  const [first, second] = files
  if (first === undefined || (cmd !== 'compile' && second === undefined)) { process.stderr.write(USAGE); return 2 }
  if (cmd === 'compile') {
    const text = renderLock(compileLock(load(first)))
    if (out === undefined) process.stdout.write(text)
    else writeFileSync(out, text)
    return 0
  }
  if (cmd === 'check') {
    const want = renderLock(compileLock(load(first)))
    const lock = second ?? ''
    if (readFileSync(lock, 'utf8') === want) {
      process.stdout.write('siso-contract-lock: the lock is current\n')
      return 0
    }
    process.stderr.write(`siso-contract-lock: ${lock} is stale; run: compile ${first} --out ${lock}\n`)
    return 1
  }
  if (cmd !== 'diff') { process.stderr.write(USAGE); return 2 }
  const d = diffLocks(readLock(load(first)), readLock(load(second ?? '')))
  if (json) process.stdout.write(`${JSON.stringify(d, null, 1)}\n`)
  else {
    for (const c of d.changes) process.stdout.write(`${c.class} ${c.route} ${c.path || '-'} ${c.kind}\n`)
    process.stdout.write(`siso-contract-lock: ${d.class} (${d.changes.length} change(s))\n`)
  }
  return d.class === 'BREAKING' ? 1 : 0
}

export function main(argv: readonly string[]): number {
  try {
    const options = { out: { type: 'string' }, json: { type: 'boolean', default: false } } as const
    const p = parseArgs({ args: [...argv], allowPositionals: true, options })
    const [cmd = '', ...files] = p.positionals
    return run(cmd, files, p.values.out, p.values.json)
  } catch (error) {
    process.stderr.write(`siso-contract-lock: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
