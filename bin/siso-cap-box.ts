#!/usr/bin/env node
// siso-cap-box: run a command in the network-less bwrap sandbox whose only way out is the phantom-credential proxy
// (packages/host/cap-box.ts). The policy file names no secret: each rule's `secretEnv` names a variable of THIS
// process (outside the sandbox) that holds it; the child gets CAP_PROXY_SOCKET and CAP_TOKEN_<RULE_ID> only.
//   siso-cap-box.ts --policy policy.json --scratch DIR [--timeout-ms N] -- <cmd> [args...]
//   policy.json: { "rules": [ { "id", "scheme"?, "host", "port"?, "methods", "pathPrefix", "header", "prefix"?,
//                               "secretEnv", "allowPrivate"? } ] }
// Exit: the child's exit code; 2 usage, an unreadable policy or a missing secret variable.
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { isRecord, parseJson, strings } from '../packages/contract/contract.api.ts'
import { runCapBox } from '../packages/host/cap.api.ts'
import type { CapRule } from '../packages/host/cap.api.ts'

const str = (r: Readonly<Record<string, unknown>>, k: string): string => {
  const v = r[k]
  if (typeof v !== 'string' || v === '') throw new Error(`rule ${String(r['id'])}: "${k}" must be a non-empty string`)
  return v
}

/** Policy JSON to rules, each secret read from `env` by name. */
export function parsePolicy(text: string, env: Readonly<Record<string, string | undefined>>): CapRule[] {
  const doc = parseJson(text)
  const rules = isRecord(doc) && Array.isArray(doc['rules']) ? doc['rules'] : null
  if (rules === null) throw new Error('policy: needs { "rules": [ ... ] }')
  return rules.map((r: unknown): CapRule => {
    if (!isRecord(r)) throw new Error('policy: a rule is an object')
    const name = str(r, 'secretEnv')
    const secret = env[name]
    if (secret === undefined || secret === '') throw new Error(`rule ${str(r, 'id')}: the variable ${name} is not set`)
    const rule: { -readonly [K in keyof CapRule]: CapRule[K] } = {
      id: str(r, 'id'), scheme: r['scheme'] === 'http' ? 'http' : 'https', host: str(r, 'host'),
      methods: strings(r['methods']), pathPrefix: str(r, 'pathPrefix'), allowPrivate: r['allowPrivate'] === true,
      inject: { header: str(r, 'header'), prefix: typeof r['prefix'] === 'string' ? r['prefix'] : '', secret } }
    if (typeof r['port'] === 'number') rule.port = r['port']
    return rule
  })
}

export async function main(argv: readonly string[]): Promise<number> {
  try {
    const p = parseArgs({ args: [...argv], allowPositionals: true, options: {
      policy: { type: 'string' }, scratch: { type: 'string' }, 'timeout-ms': { type: 'string', default: '60000' } } })
    const { policy, scratch } = p.values
    if (policy === undefined || scratch === undefined || p.positionals.length === 0) {
      process.stderr.write('usage: siso-cap-box.ts --policy FILE --scratch DIR [--timeout-ms N] -- <cmd> [args...]\n')
      return 2
    }
    const rules = parsePolicy(readFileSync(policy, 'utf8'), process.env)
    const r = await runCapBox({ cmd: p.positionals, scratch, rules, timeoutMs: Number(p.values['timeout-ms']) })
    process.stdout.write(r.stdout)
    process.stderr.write(r.stderr)
    for (const l of r.log) process.stderr.write(`siso-cap-box: ${l.status} ${l.method} ${l.target} ${l.reason}\n`)
    return r.code ?? 1
  } catch (error) {
    process.stderr.write(`siso-cap-box: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
