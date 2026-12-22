// ratchet-codemod (U22): safe `siso-kit sync` upgrades for client repos. Lint first, clean the old violations with a codemod, and let a
// per-rule count in .siso/sync-baseline.json only ever go DOWN; a rule that reaches 0 leaves the baseline and is enforced as zero.
//   countViolations(files, rules)   -> per-rule match counts over a path->text map (pure)
//   planCodemod(files, rules)       -> the exact edits and the counts they would leave (pure; nothing written)
//   checkRatchet(baseline, counts)  -> regressions (count > baseline, or a violation of an unbaselined rule)
//   syncFiles({files, rules, baseline, dryRun}) -> the whole decision, refusing when the repo regressed, a codemod made things worse,
//                                                 or a codemod is not idempotent; dry run changes nothing
//   runSync(root, rules, {dryRun})  -> the same against a real directory; a dry run writes 0 files
// Regex codemods only (no AST dependency): rules carry a regex, an optional replacement template ($1 etc.) and file extensions.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { parseJson, writeFileWhole } from '../contract/contract.api.ts'

export interface Rule { readonly id: string; readonly pattern: string; readonly flags?: string; readonly replace?: string; readonly exts?: readonly string[] }
export type Counts = Readonly<Record<string, number>>
export interface Baseline { readonly version: 1; readonly rules: Counts }
export interface Edit { readonly path: string; readonly before: string; readonly after: string; readonly ruleIds: readonly string[] }
export interface Regression { readonly ruleId: string; readonly baseline: number; readonly current: number; readonly reason: 'grew' | 'unbaselined' }
export const BASELINE_FILE = '.siso/sync-baseline.json'
const ID_RE = /^[a-z][a-z0-9.-]{1,63}$/
const SKIP_DIRS = new Set(['node_modules', '.git', '.out', '.siso', 'dist'])

const regexOf = (r: Rule, global: boolean): RegExp => new RegExp(r.pattern, `${(r.flags ?? '').replace(/[gy]/g, '')}${global ? 'g' : ''}`)
const applies = (r: Rule, path: string): boolean => (r.exts === undefined || r.exts.some((e) => path.endsWith(e)))

/** Errors that make a rule set unusable (empty = fine): bad or duplicate id, uncompilable pattern, pattern matching the empty string. */
export function validateRules(rules: readonly Rule[]): string[] {
  const errs: string[] = [], seen = new Set<string>()
  for (const r of rules) {
    if (!ID_RE.test(r.id)) errs.push(`rule "${r.id}": id must match ${ID_RE.source}`)
    if (seen.has(r.id)) errs.push(`rule "${r.id}": duplicate id`)
    seen.add(r.id)
    try { if (regexOf(r, false).test('')) errs.push(`rule "${r.id}": pattern matches the empty string`) } catch { errs.push(`rule "${r.id}": pattern does not compile`) }
  }
  return errs
}
function assertRules(rules: readonly Rule[]): void {
  const e = validateRules(rules)
  if (e.length > 0) throw new Error(`invalid rules: ${e.join('; ')}`)
}

export function countViolations(files: Readonly<Record<string, string>>, rules: readonly Rule[]): Record<string, number> {
  assertRules(rules)
  const out: Record<string, number> = Object.fromEntries(rules.map((r) => [r.id, 0]))
  for (const [path, text] of Object.entries(files)) {
    for (const r of rules) if (applies(r, path)) out[r.id] = (out[r.id] ?? 0) + [...text.matchAll(regexOf(r, true))].length
  }
  return out
}

/** Apply every rule that has a `replace`, in rule order, to every file it applies to. Returns only files that actually change. */
export function planCodemod(files: Readonly<Record<string, string>>, rules: readonly Rule[]): { edits: Edit[]; after: Record<string, string>; countsAfter: Record<string, number> } {
  assertRules(rules)
  const after: Record<string, string> = { ...files }, edits: Edit[] = []
  for (const path of Object.keys(files).toSorted()) {
    const before = files[path] ?? '', ids: string[] = []
    let text = before
    for (const r of rules) {
      if (r.replace === undefined || !applies(r, path)) continue
      const next = text.replace(regexOf(r, true), r.replace)
      if (next !== text) { ids.push(r.id); text = next }
    }
    if (text !== before) { after[path] = text; edits.push({ path, before, after: text, ruleIds: ids }) }
  }
  return { edits, after, countsAfter: countViolations(after, rules) }
}

export function parseBaseline(json: string): Baseline {
  let o: unknown
  try { o = parseJson(json) } catch { throw new Error(`${BASELINE_FILE} is not JSON`) }
  const rules = (o as { version?: unknown; rules?: unknown } | null)?.rules
  if ((o as { version?: unknown } | null)?.version !== 1 || typeof rules !== 'object' || rules === null || Array.isArray(rules)) throw new Error(`${BASELINE_FILE}: expected {"version":1,"rules":{...}}`)
  for (const [id, n] of Object.entries(rules)) if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) throw new Error(`${BASELINE_FILE}: rule "${id}" must be a non-negative integer`)
  return { version: 1, rules: rules as Counts }
}
/** Stable bytes: keys sorted, zero entries dropped, trailing newline. */
export function serializeBaseline(b: Baseline): string {
  const rules = Object.fromEntries(Object.entries(b.rules).filter(([, n]) => n > 0).toSorted(([a], [c]) => (a < c ? -1 : a > c ? 1 : 0)))
  return `${JSON.stringify({ version: 1, rules }, null, 2)}\n`
}

/** Strictly monotonic: any rule above its baseline, or a violated rule the baseline never recorded, is a regression. */
export function checkRatchet(baseline: Baseline, current: Counts): Regression[] {
  const out: Regression[] = []
  for (const [ruleId, n] of Object.entries(current).toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    const base = baseline.rules[ruleId]
    if (base === undefined) { if (n > 0) out.push({ ruleId, baseline: 0, current: n, reason: 'unbaselined' }) } else if (n > base) out.push({ ruleId, baseline: base, current: n, reason: 'grew' })
  }
  return out
}
/** min(old, now) per recorded rule; rules at 0 are pruned; a rule that is not in the old baseline is never added (use adoptRule). */
export function shrinkBaseline(baseline: Baseline, current: Counts): Baseline {
  const rules: Record<string, number> = {}
  for (const [id, was] of Object.entries(baseline.rules)) {
    const n = Math.min(was, current[id] ?? was)
    if (n > 0) rules[id] = n
  }
  return { version: 1, rules }
}
/** The one way a rule enters the baseline: explicitly, once, at its current count. Refuses to overwrite an existing entry. */
export function adoptRule(baseline: Baseline, id: string, count: number): Baseline {
  if (id in baseline.rules) throw new Error(`rule "${id}" is already baselined at ${baseline.rules[id]}; the ratchet only shrinks`)
  if (!Number.isInteger(count) || count < 0) throw new Error(`count for "${id}" must be a non-negative integer`)
  return count === 0 ? baseline : { version: 1, rules: { ...baseline.rules, [id]: count } }
}

/** `adopt` records every violated, not-yet-baselined rule at its current count first (the explicit first step when a sync ships a new rule). */
export interface SyncInput { readonly files: Readonly<Record<string, string>>; readonly rules: readonly Rule[]; readonly baseline: Baseline; readonly dryRun: boolean; readonly adopt: boolean }
export interface SyncResult {
  readonly ok: boolean
  readonly refused: readonly string[]
  readonly dryRun: boolean
  readonly before: Counts
  readonly after: Counts
  readonly edits: readonly Edit[]
  readonly pruned: readonly string[]
  readonly nextBaseline: Baseline
  /** Files the caller must write: always empty on a dry run or a refusal. */
  readonly writes: readonly Edit[]
}
/** The decision, with no I/O. Refuses (and writes nothing) when: the repo is already above its baseline, the codemod raises any rule's count, or it is not idempotent. */
export function syncFiles(input: SyncInput): SyncResult {
  const before = countViolations(input.files, input.rules)
  const i = { ...input, baseline: input.adopt ? Object.entries(before).reduce((b, [id, n]) => (id in b.rules ? b : adoptRule(b, id, n)), input.baseline) : input.baseline }
  const plan = planCodemod(i.files, i.rules)
  const refused: string[] = []
  for (const r of checkRatchet(i.baseline, before)) refused.push(`repo already regressed before the codemod: ${r.ruleId} ${r.current} > ${r.baseline} (${r.reason})`)
  for (const [id, n] of Object.entries(plan.countsAfter)) if (n > (before[id] ?? 0)) refused.push(`codemod made ${id} worse: ${before[id] ?? 0} -> ${n}`)
  for (const r of checkRatchet(i.baseline, plan.countsAfter)) refused.push(`after the codemod ${r.ruleId} is ${r.current} > baseline ${r.baseline}`)
  if (planCodemod(plan.after, i.rules).edits.length > 0) refused.push('codemod is not idempotent: a second pass changes files again')
  const ok = refused.length === 0
  const next = ok ? shrinkBaseline(i.baseline, plan.countsAfter) : i.baseline
  const pruned = Object.keys(input.baseline.rules).filter((id) => !(id in next.rules)).toSorted()
  return { ok, refused, dryRun: i.dryRun, before, after: plan.countsAfter, edits: plan.edits, pruned, nextBaseline: next, writes: ok && !i.dryRun ? plan.edits : [] }
}

export function readTree(root: string, exts: readonly string[] = ['.ts', '.tsx', '.js', '.mjs', '.json', '.md']): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).toSorted()) {
      const full = join(dir, name)
      const st = statSync(full)
      if (st.isDirectory()) { if (!SKIP_DIRS.has(name)) walk(full) } else if (st.isFile() && exts.some((e) => name.endsWith(e))) out[relative(root, full).split(sep).join('/')] = readFileSync(full, 'utf8')
    }
  }
  walk(root)
  return out
}
export const treeDigest = (files: Readonly<Record<string, string>>): string => createHash('sha256').update(JSON.stringify(Object.entries(files).toSorted(([a], [b]) => (a < b ? -1 : 1)))).digest('hex')

/** `folder`, or its closest parent that exists. */
const nearestFolder = (folder: string): string => (existsSync(folder) ? folder : nearestFolder(dirname(folder)))

export function writeInside(root: string, rel: string, text: string): void {
  const target = resolve(root, rel)
  if (relative(resolve(root), target).startsWith('..')) throw new Error(`refusing to write outside the repo: ${rel}`)
  const folder = relative(realpathSync(root), realpathSync(nearestFolder(dirname(target))))
  if (folder.startsWith('..')) throw new Error(`refusing to write outside the repo (linked folder): ${rel}`)
  writeFileWhole(target, text)
}

/** Against a real directory. Missing baseline file = empty baseline (so every violated rule is "unbaselined" until adopted). A dry run writes 0 files. */
export function runSync(root: string, rules: readonly Rule[], opts: { readonly dryRun: boolean; readonly adopt?: boolean; readonly exts?: readonly string[] }): SyncResult {
  let baseline: Baseline = { version: 1, rules: {} }
  try { baseline = parseBaseline(readFileSync(join(root, BASELINE_FILE), 'utf8')) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
  const res = syncFiles({ files: readTree(root, opts.exts), rules, baseline, dryRun: opts.dryRun, adopt: opts.adopt ?? false })
  for (const w of res.writes) writeInside(root, w.path, w.after)
  if (res.writes.length > 0 || (res.ok && !opts.dryRun && serializeBaseline(res.nextBaseline) !== serializeBaseline(baseline))) writeInside(root, BASELINE_FILE, serializeBaseline(res.nextBaseline))
  return res
}
