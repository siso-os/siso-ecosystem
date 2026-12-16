// The healer door: a deterministic, zero-LLM, single-file TypeScript auto-healer for PostToolUse hooks (well under
// 50 ms a file once warm). It runs the Class-A fixers (fixers.ts) and keeps a fix only when proven harmless:
//   fence     a protected path (money, ledger, auth, capability, secret, migrations, CODEOWNERS, rules.json, plus the
//             caller's globs) is never touched, whatever the fix
//   proof     the file must parse before (node:module stripTypeScriptTypes, then vm.Script on the stripped module) and
//             after every fixer; one regression rolls the whole heal back and the file keeps every original byte
//   atomic    the healed text is written to a sibling temp file and renamed over the original, never half-written
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join } from 'node:path'
import { Script } from 'node:vm'
import { CLASS_A } from './fixers.ts'
import type { Fixer } from './fixers.ts'

export { CLASS_A, localNames } from './fixers.ts'
export type { FixContext, Fixer } from './fixers.ts'

export const PROTECTED: readonly string[] = ['**/money*', '**/ledger*', '**/auth*', '**/capability*', '**/secret*',
  '**/migrations/**', '**/CODEOWNERS', '**/rules.json']
export type HealStatus = 'clean' | 'fixed' | 'fixable' | 'protected' | 'broken' | 'rolled-back'
export interface HealResult {
  readonly file: string; readonly status: HealStatus; readonly applied: readonly string[]
  readonly ms: number; readonly detail: string
}
export interface HealOptions {
  readonly write?: boolean; readonly protect?: readonly string[]; readonly fixers?: readonly Fixer[]
}

const globRe = (g: string): RegExp => new RegExp(`^${g.split(/(\*\*\/|\*\*|\*)/).map((p) => (p === '**/' ? '(?:.*/)?'
  : p === '**' ? '.*' : p === '*' ? '[^/]*' : p.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))).join('')}(?:/.*)?$`, 'i')

/** True when a path, or a directory above it, matches the default fence or one of `extra` (slash-separated globs). */
export function isProtected(file: string, extra: readonly string[] = []): boolean {
  const path = file.replaceAll('\\', '/')
  return [...PROTECTED, ...extra].some((g) => globRe(g).test(path) || globRe(`**/${g}`).test(path))
}

/** Module syntax a classic script cannot hold, erased so vm.Script can check the rest; the body runs as async. */
const asScript = (js: string): string => `(async function () {\n${js
  .replace(/^#!.*/, '')
  .replaceAll(/\bimport\.meta\b/g, 'IMPORT_META')
  .replaceAll(/^\s*import\s+(?:[\w$*\s{},]+?\s+from\s*)?(['"])[^'"\n]*\1\s*;?/gm, '')
  .replaceAll(/^\s*export\s+(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*(?:from\s*(['"])[^'"\n]*\1)?\s*;?/gm, '')
  .replaceAll(/^(\s*)export\s+default\s+/gm, '$1void ')
  .replaceAll(/^(\s*)export\s+(?=(?:const|let|var|function|class|async)\b)/gm, '$1')}\n})`

/** null when the TypeScript parses (types stripped, then compiled by V8), else the first error line. */
export function syntaxError(src: string): string | null {
  try {
    const script = new Script(asScript(stripTypeScriptTypes(src, { mode: 'strip' })), { filename: 'healer-check.js' })
    return script instanceof Script ? null : 'no script'
  } catch (error) {
    return (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? 'syntax error'
  }
}

/** Heal one file: check (write false, the default) reports `fixable`; write true applies and reports `fixed`. */
export function heal(file: string, o: HealOptions = {}): HealResult {
  const t0 = performance.now()
  const done = (status: HealStatus, applied: readonly string[], detail = ''): HealResult =>
    ({ file, status, applied, ms: Math.round((performance.now() - t0) * 100) / 100, detail })
  if (isProtected(file, o.protect)) return done('protected', [], 'inside the healer fence: never rewritten')
  const original = readFileSync(file, 'utf8')
  const before = syntaxError(original)
  if (before !== null) return done('broken', [], before)
  const ctx = { exists: (spec: string): boolean => existsSync(join(dirname(file), spec)) }
  let src = original
  const applied: string[] = []
  for (const f of o.fixers ?? CLASS_A) {
    const next = f.fix(src, ctx)
    if (next === src) continue
    const err = syntaxError(next)
    if (err !== null) return done('rolled-back', [], `${f.id} broke the parse (${err}); the file is unchanged`)
    src = next
    applied.push(f.id)
  }
  if (src === original) return done('clean', [])
  if (o.write !== true) return done('fixable', applied)
  const tmp = join(dirname(file), `.${process.pid}.heal.tmp`)
  writeFileSync(tmp, src)
  renameSync(tmp, file)
  return done('fixed', applied)
}
