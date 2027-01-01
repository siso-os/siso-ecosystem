// Mutate one executable change per line in a disposable tree. The unmutated baseline must pass.
// Missing coverage and lines without a valid mutation stay in the denominator as survivors. A line of structure only (mutant-lines.ts)
// is no part of the score; the report lists it.
// Its tests write to their own copy and temp folder only (mutant-wall.ts); a copy with a file gone is made new for the next mutant.
// Default to transitive tests. The PR's --direct score requires a kill by a direct consumer in the standard suite.
// --all-tests includes the separate product integration suites and requires their external fixtures.
// A mutant whose tests hang is caught only when it hangs again beside the same tests without it, and those finish.
// --jobs N clones trees; a mutant stops at its first red test file; --cache-dir replays exact-key verdicts.
// The baseline always runs cold for every covered mutant, even if all verdicts replay.
// bin/siso-diff-mutants.ts is the CLI.
import { DEFAULT_GLOBS, discover, loadMemory, makeGraph, runnerHash, testCosts } from '../testloop/index.ts'
import { inShard, mapBounded, parseShard, writeFileWhole, type Shard } from '../contract/contract.api.ts'
import { buildSchemataPatch, canUseSchemata, fastClone, removeCopy, schemataEnv, writeMutatedFile } from '../truth/index.ts'
import { atLeast, draw } from './mutant-draw.ts'
import { ceilingOver, outOfMemory, refused, watch, type Ceiling, type Crowd, type Over } from './mutant-ceiling.ts'
import { allThere, findWall, judge, NO_WALL, WALL_RULE, walled, wallFailed } from './mutant-wall.ts'
import { stickyKiller } from './sticky-killer.ts'
import { runWorkerSchemata } from './worker-schemata.ts'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { stripTypeScriptTypes } from 'node:module'
import { checkoutTree, gitRead, importClosures, isSourceTs, moduleInfo, revParseCommit, safeRepoPath, stripCode, TEST_FILE } from '../host/index.ts'
import { directReach, measuredBy } from './mutant-reach.ts'
import { isStructure, openTemplates, REACH } from './mutant-lines.ts'

// --- planning
export interface AridRule { readonly id: string; readonly re: RegExp; readonly why: string }
/** The arid-line table (siso-bedrock's mutants-on-diff rules, with type-only imports reported on their own). */
export const ARID_RULES: readonly AridRule[] = [
  { id: 'blank-or-comment', re: /^\s*(?:$|\/\/|\/\*|\*)/, why: 'no behaviour' },
  { id: 'type-import', re: /^\s*(?:import\s+type\b|export\s+type\s+(?:\*|\{[^}]*\})\s*from\b)/, why: 'erased at run time' },
  { id: 'import-export', re: /^\s*(?:import\b|export\s+(?:\*|\{[^}]*\})\s*from\b)/, why: 'module wiring the typecheck already proves' },
  { id: 'type-declaration', re: /^\s*(?:export\s+)?(?:declare\s+)?(?:interface|type)\s+\w+/, why: 'erased at run time' },
  { id: 'logging', re: /\b(?:console|logger|log)\.(?:log|debug|info|warn|error|trace)\s*\(/, why: 'a log line is not a contract' },
  { id: 'constant-definition', re: /^\s*(?:export\s+)?const\s+[A-Z][A-Z0-9_]*\s*=\s*(?:-?[\d_.]+|'[^']*'|"[^"]*"|true|false)\s*;?\s*(?:\/\/.*)?$/,
    why: 'flag and constant values are reviewed, not mutated' },
  { id: 'bare-return', re: /^\s*return\s*;?\s*$/, why: 'nothing to flip' },
  { id: 'punctuation-only', re: /^[\s{}()[\];,]*$/, why: 'no behaviour' },
]

export interface Operator { readonly id: string; readonly re: RegExp; readonly to: string }
/** One mutant per line: the first operator found in the line's code that leaves the file parsing, in this order. */
export const OPERATORS: readonly Operator[] = [
  { id: 'eq-to-neq', re: / === /, to: ' !== ' }, { id: 'neq-to-eq', re: / !== /, to: ' === ' },
  { id: 'le-to-lt', re: / <= /, to: ' < ' }, { id: 'ge-to-gt', re: / >= /, to: ' > ' },
  { id: 'lt-to-le', re: / < /, to: ' <= ' }, { id: 'gt-to-ge', re: / > /, to: ' >= ' },
  { id: 'and-to-or', re: / && /, to: ' || ' }, { id: 'or-to-and', re: / \|\| /, to: ' && ' },
  { id: 'not-dropped', re: /!(?=[\w$(])/, to: '' },
  { id: 'plus-to-minus', re: / \+ /, to: ' - ' }, { id: 'minus-to-plus', re: / - /, to: ' + ' },
  { id: 'times-to-div', re: / \* /, to: ' / ' }, { id: 'div-to-times', re: / \/ /, to: ' * ' },
  { id: 'true-to-false', re: /(?<![\w$])true(?![\w$])/, to: 'false' }, { id: 'false-to-true', re: /(?<![\w$])false(?![\w$])/, to: 'true' },
  // V03: a dropped list element, a guard made unconditional, a dropped last argument (matched on code, strings blanked).
  { id: 'drop-list-element', re: /(['"`])[^'"`\n]*\1\s*,\s*/, to: '' }, { id: 'drop-last-element', re: /,\s*(['"`])[^'"`\n]*\1(?=\s*[\])])/, to: '' },
  { id: 'drop-guard', re: /\bif \((?:[^()]|\((?:[^()]|\([^()]*\))*\))+\)/, to: 'if (true)' }, { id: 'drop-arg', re: /,\s*[^,()[\]{}\n]+(?=\))/, to: '' },
]
/** The fallback for a changed line no operator breaks: the line itself is removed. */
export const DELETE_LINE = 'delete-line'
/** A line that opens a declaration: deleting it cannot parse and it runs nothing by itself. */
const DECLARATION_HEAD = new RegExp(String.raw`^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\b|class\b|` +
  String.raw`(?:public|private|protected|static|readonly|get|set|async|\s)*[\w$#]+\s*(?:<[^>]*>)?\([^)]*\)\s*(?::[^{]+)?\{\s*$)`)

/** The JavaScript node runs for a source (types stripped, each line's spacing collapsed), or null if it does not parse.
 *  node's TypeScript stripper is the parser: two sources with the same runtime differ only in their types. */
export function runtimeOf(source: string): string | null {
  return stripTypes(source)?.split('\n').map((l) => l.trim().replace(/\s+/g, ' ')).join('\n') ?? null
}
function stripTypes(source: string): string | null {
  const warn = Object.getOwnPropertyDescriptor(process, 'emitWarning')
  process.emitWarning = (): void => {} // stripTypeScriptTypes is "experimental": no warning on stderr
  try { return stripTypeScriptTypes(source) } catch { return null } finally {
    if (warn !== undefined) Object.defineProperty(process, 'emitWarning', warn)
  }
}

/** The file still parses with the mutated line in place. */
export const parses = (source: string): boolean => runtimeOf(source) !== null

export interface DiffLine { readonly file: string; readonly line: number; readonly text: string }

/** Git's C-style quoted path ("b/a\"b.ts", octal bytes) back to the path. */
export function unquotePath(p: string): string {
  if (!(p.startsWith('"') && p.endsWith('"') && p.length >= 2)) return p
  const bytes: number[] = [], body = p.slice(1, -1), simple: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, '\\': 92 }
  for (let i = 0; i < body.length; i++) {
    const c = body[i] ?? '', e = body[i + 1] ?? '', oct = /^[0-7]{3}/.exec(body.slice(i + 1))?.[0]
    if (c !== '\\') bytes.push(...Buffer.from(c, 'utf8'))
    else if (oct !== undefined) { bytes.push(Number.parseInt(oct, 8)); i += 3 } else { bytes.push(simple[e] ?? e.charCodeAt(0)); i++ }
  }
  return Buffer.from(bytes).toString('utf8')
}

/** The added lines of a unified diff with their new-side line numbers. Hunk bodies are consumed by their counts, so an
 *  added line that itself starts with "++ " is never mistaken for a file header. Deleted files are skipped. `each` sees every line of
 *  every hunk, with the last file header before it. */
export function changedLines(diff: string, each: (header: string, raw: string) => void = () => {}): DiffLine[] {
  const out: DiffLine[] = []
  let file: string | null = null, line = 0, oldLeft = 0, newLeft = 0, header = ''
  for (const raw of diff.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      if (raw.startsWith('\\')) continue // "\ No newline at end of file"
      const c = raw[0] ?? ' '
      if (c === '+' || c === '-') each(header, raw)
      if (c === '+') { if (file !== null) out.push({ file, line, text: raw.slice(1) }); line++; newLeft-- }
      else if (c === '-') oldLeft--
      else { line++; oldLeft--; newLeft-- }
      continue
    }
    if (raw.startsWith('diff --git ')) { file = null; header = raw; continue }
    if (raw.startsWith('+++ ')) {
      const p = unquotePath(raw.slice(4).split('\t')[0]?.trim() ?? '')
      file = p === '/dev/null' ? null : p.replace(/^b\//, '')
      continue
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw)
    if (hunk !== null) {
      oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1])
      line = Number(hunk[2])
      newLeft = hunk[3] === undefined ? 1 : Number(hunk[3])
    }
  }
  return out
}

/** What a change adds and removes, file by file: the same for every commit that makes it, wherever main has moved its lines. */
export function changeSum(diff: string): string {
  const sum = createHash('sha256')
  changedLines(diff, (header, raw) => { sum.update(JSON.stringify([header, raw])) })
  return sum.digest('hex')
}

export interface PlannedMutant {
  /** `place`: which of its file's lines to break it is, the first being 1. */
  readonly id: string; readonly file: string; readonly line: number; readonly place: number; readonly operator: string
  readonly original: string; readonly mutated: string
}
export interface Plan {
  readonly mutants: readonly PlannedMutant[]
  readonly suppressed: Readonly<Record<string, number>>
  /** Lines that only open or close something (mutant-lines.ts): not scored, listed in the report. */
  readonly structure: readonly DiffLine[]
  readonly changedTsLines: number; readonly testLines: number; readonly otherLines: number
  readonly noOperator: number; readonly deleted: number
  /** Lines to break that were not drawn (mutant-draw.ts), in how many files there are any to break, and how many files had none drawn. */
  readonly capped: number; readonly files: number; readonly missed: number; readonly seed: string
  readonly stale: readonly DiffLine[]; readonly unsafe: readonly string[]
}

const sha = (b: string | Buffer): string => createHash('sha256').update(b).digest('hex'), sha8 = (s: string): string => sha(s).slice(0, 8)

/** A source with its types and strings blanked and the expressions of its templates open, column for column. */
function openCode(src: string): string {
  const js = stripTypes(src)
  return js === null || js.length !== src.length ? stripCode(src) : openTemplates(js, stripCode(js))
}
/** The first change of REACH that makes another program of a line no plain operator breaks. */
function furtherChange(code: string, text: string, runs: (line: string) => boolean): { op: string; mutated: string } | null {
  for (const op of code.length === text.length ? REACH : []) {
    const mutated = op.make(code, text).find((x) => runs(x))
    if (mutated !== undefined) return { op: op.id, mutated }
  }
  return null
}

/** As many mutants as a run measures, by mutant-shares.ts: about five minutes on the machines it gets. Of a larger change this many are drawn. */
export const LARGEST = 400

/** One mutant per non-arid changed line of a non-test .ts file, read from `read` (the tree being measured). */
export function planMutants(lines: readonly DiffLine[], read: (file: string) => string | null,
  opts: { readonly maxMutants?: number; readonly seed?: string; readonly rules?: readonly AridRule[] } = {}): Plan {
  const rules = opts.rules ?? ARID_RULES, seed = opts.seed ?? '', suppressed: Record<string, number> = {}, mutants: PlannedMutant[] = []
  const stale: DiffLine[] = [], unsafe = new Set<string>()
  const files = new Map<string, { lines: string[]; code: string[]; runtime: string | null; toBreak: number; open: () => string[] } | null>()
  const structure: DiffLine[] = []
  let changedTsLines = 0, testLines = 0, otherLines = 0
  for (const l of lines) {
    if (!safeRepoPath(l.file)) { unsafe.add(l.file); continue }
    if (!isSourceTs(l.file)) { otherLines++; continue }
    if (TEST_FILE.test(l.file)) { testLines++; continue }
    changedTsLines++
    const rule = rules.find((r) => r.re.test(l.text))?.id
    if (rule !== undefined) { suppressed[rule] = (suppressed[rule] ?? 0) + 1; continue }
    if (!files.has(l.file)) {
      const src = read(l.file)
      let open: string[] | undefined // types blanked, template expressions open: made only for a file with a line that needs it
      files.set(l.file, src === null ? null : { lines: src.split('\n'), code: stripCode(src).split('\n'), runtime: runtimeOf(src), toBreak: 0,
        open: () => (open ??= openCode(src).split('\n')) })
    }
    const f = files.get(l.file)
    if (f === null || f === undefined || f.lines[l.line - 1] !== l.text) { stale.push(l); continue }
    const code = f.code[l.line - 1] ?? ''
    // A file that does not parse as it stands cannot judge its mutants: the first operator is taken, nothing is deleted.
    const before = f.runtime, judged = before !== null
    const withLine = (text: string): string => f.lines.map((x, i) => (i === l.line - 1 ? text : x)).join('\n')
    // A mutation the stripper erases (an interface member, a parameter's type) changes no program a test can run.
    let hit: { op: string; mutated: string } | null = null, erased = false
    function runs(text: string): boolean {
      const r = runtimeOf(withLine(text))
      if (r === before) erased = true
      return r !== null && r !== before
    }
    for (const op of OPERATORS) {
      const m = op.re.exec(code)
      if (m === null) continue
      const mutated = `${l.text.slice(0, m.index)}${op.to}${l.text.slice(m.index + m[0].length)}`
      if (!judged || runs(mutated)) { hit = { op: op.id, mutated }; break }
    }
    if (hit === null && judged && runs('')) { hit = { op: DELETE_LINE, mutated: '' } }
    if (hit === null && erased) { suppressed['type-only'] = (suppressed['type-only'] ?? 0) + 1; continue }
    if (hit === null && DECLARATION_HEAD.test(code)) { suppressed['declaration-head'] = (suppressed['declaration-head'] ?? 0) + 1; continue }
    if (hit === null && before !== null && isStructure(before.split('\n')[l.line - 1] ?? '')) { structure.push(l); continue }
    if (hit === null && judged) hit = furtherChange(f.open()[l.line - 1] ?? '', l.text, runs)
    const op = hit?.op ?? 'none'
    mutants.push({ id: `M-${sha8(`${l.file}:${l.line}:${op}`)}`, file: l.file, line: l.line, place: ++f.toBreak, operator: op,
      original: l.text, mutated: hit?.mutated ?? l.text })
  }
  const { drawn, files: many, missed } = draw(mutants, opts.maxMutants ?? LARGEST, seed)
  const by = (op: string): number => drawn.filter((m) => m.operator === op).length
  return { mutants: drawn, suppressed, structure, changedTsLines, testLines, otherLines, noOperator: by('none'), deleted: by(DELETE_LINE),
    capped: mutants.length - drawn.length, files: many, missed, seed, stale, unsafe: [...unsafe] }
}

// --- workspace
/** Copy the working tree (git's tracked + untracked-not-ignored files, or every file outside .git and node_modules). */
function copyWorkingTree(repo: string, dest: string): void {
  const listed = gitRead(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
  const paths = listed.status === 0 ? [...new Set(listed.out.toString('utf8').split('\0').filter((p) => p !== ''))] : walkAll(repo)
  for (const p of paths) {
    const src = join(repo, p), abs = join(dest, p), st = safeRepoPath(p) ? lstatSync(src, { throwIfNoEntry: false }) : undefined // a deleted tracked file
    if (st === undefined || !(st.isSymbolicLink() || st.isFile())) continue
    mkdirSync(dirname(abs), { recursive: true })
    if (st.isSymbolicLink()) symlinkSync(readlinkSync(src), abs)
    else { copyFileSync(src, abs); chmodSync(abs, st.mode & 0o777) }
  }
}

function walkAll(root: string, rel = ''): string[] {
  return readdirSync(rel === '' ? root : join(root, rel)).toSorted().filter((n) => n !== '.git' && n !== 'node_modules').flatMap((name) => {
    const r = rel === '' ? name : `${rel}/${name}`
    return lstatSync(join(root, r)).isDirectory() ? walkAll(root, r) : [r]
  })
}


// --- running
export interface RunResult {
  readonly code: number | null; readonly timedOut: boolean; readonly ms: number; readonly tail: string; readonly failure?: string
  /** The first failed test's own `error:` lines, which `tail` has lost when many tests ran after it. */
  readonly why?: string
  /** The most processes and threads it had at once, and whether it was ended for going over its ceiling. */
  readonly most?: Crowd
  /** Ended by its ceiling, or by the limit on memory. */
  readonly over?: Over | null
  /** Nothing ended it: only its words say that memory ran out, which a machine that is full makes a run say too. */
  readonly byWords?: boolean
}

/** Lines of the first `error:` value in a TAP report, up to the key after it: at most 15, of 300 characters each. */
export function errorBlock(tap: string): string {
  const lines = tap.split('\n'), at = lines.findIndex((l) => /^\s*error: /.test(l))
  if (at < 0) return ''
  const deep = (l: string): number => l.search(/\S|$/), own = deep(lines[at] ?? '')
  const end = lines.findIndex((l, i) => i > at && l.trim() !== '' && deep(l) <= own)
  return lines.slice(at, end < 0 ? undefined : end).slice(0, 15).map((l) => l.slice(0, 300)).join('\n')
}

/** A red test may still write why it is red, for this long or until its block ends, before the run is ended: that memory ran out is said in the
 *  lines after `not ok`. On a full machine they can come late, so this is long; a report that ends its block, as Node's does, never waits for it. */
const LAST_WORDS_MS = 2000
const FAST_KILL_RE = /AssertionError|ERR_ASSERTION|^\s*not ok \d+ - /m

/** Run argv as its own process group; the whole group is SIGKILLed on timeout, fail-fast kill, or leader exit, and
 *  everything it started when that is more than `ceiling`. With
 *  `durations`, the duration_ms of every top-level TAP entry is summed per the file its `location:` names. */
export function runGroup(argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, stopOnFail = false,
  durations?: Map<string, number>, ceiling: Ceiling | null = null): Promise<RunResult> {
  return new Promise((done) => {
    const started = performance.now(), [cmd = '', ...args] = argv
    let tail = '', failure = '', from = '', timedOut = false, killedEarly = false, settled = false, noMemory = false, partial = ''
    let block: { ms: number; loc: string } | null = null
    const scan = (b: Buffer): void => {
      if (durations === undefined) return
      const lines = (partial + b.toString('utf8')).split('\n'); partial = lines.pop() ?? ''
      for (const line of lines) {
        if (/^(?:not )?ok \d+ - /.test(line)) { block = { ms: Number.NaN, loc: '' }; continue }
        if (block === null) continue
        const d = /^ {2}duration_ms: ([\d.]+)/.exec(line), l = /^ {2}location: ['"]?(.+?):\d+:\d+['"]?\s*$/.exec(line)
        if (d !== null) block.ms = Number(d[1])
        else if (l !== null) block.loc = l[1] ?? ''
        else if (/^ {2}\.\.\.\s*$/.test(line)) {
          if (block.loc !== '' && Number.isFinite(block.ms)) durations.set(block.loc, (durations.get(block.loc) ?? 0) + block.ms)
          block = null
        }
      }
    }
    const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const killGroup = (): void => {
      if (child.pid === undefined) return
      try { process.kill(-child.pid, 'SIGKILL') } catch (e) { // ESRCH: the group is already gone
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') tail = `${tail}\n[kill of group ${child.pid} failed: ${String(e)}]`
      }
    }
    const crowd = child.pid === undefined ? null : watch(child.pid, ceiling, killGroup)
    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const { most, over: ended } = crowd?.stop() ?? { most: { processes: 0, tasks: 0, bytes: 0 }, over: null }
      killGroup()
      const red = failure ? { failure, why: errorBlock(from) } : {}
      const over = ended ?? (code !== 0 && noMemory ? 'bloated' : null)
      done({
        code: over !== null ? null : killedEarly ? 1 : code, most, over, byWords: over !== null && ended === null,
        timedOut: timedOut && over === null, ms: Math.round(performance.now() - started), tail, ...red,
      })
    }
    const keep = (b: Buffer): void => {
      const text = `${tail}${b.toString('utf8')}`
      const red = failure ? null : /^\s*not ok \d+ - (.+)$/m.exec(text)
      if (red !== null) { failure = red[1] ?? ''; from = text.slice(red.index) } else if (failure && from.length < 20_000) from += b.toString('utf8')
      noMemory ||= outOfMemory(text) // in all of it: the trace after the sentence can be longer than what is kept
      tail = text.slice(-4000)
      if (!stopOnFail || !(failure || FAST_KILL_RE.test(tail))) return
      if (!killedEarly) setTimeout(() => { if (!settled) killGroup() }, LAST_WORDS_MS)
      killedEarly = true
      if (/^\s*\.\.\.\s*$/m.test(from)) killGroup() // it has said all of it
    }
    child.stdout.on('data', (b: Buffer) => { scan(b); keep(b) }); child.stderr.on('data', keep)
    const timer = setTimeout(() => { timedOut = true; killGroup() }, timeoutMs)
    child.on('error', (e) => { tail = `${tail}${e.message}`; finish(null) })
    child.on('exit', () => { killGroup() }) // stragglers holding the pipes open
    child.on('close', (code) => { finish(code) })
  })
}

export interface Options {
  readonly repo: string; readonly base: string | null; readonly diffFile: string | null; readonly mergeBase: boolean; readonly threshold: number
  readonly timeoutMs: number | null; readonly maxMutants: number; readonly testCmd: readonly string[] | null; readonly allTests: boolean
  readonly direct?: boolean; readonly linkNodeModules: boolean; readonly jobs?: number | null; readonly cacheDir?: string | null
  /** Measure one share of the mutants; the score is then taken over every share (mutant-shares.ts). */
  readonly shard?: Shard | null
  /** What starts the tests: runGroup behind the wall, unless a test of this tool answers for them. */
  readonly group?: typeof runGroup
  /** False forces individual processes. Custom runners must explicitly opt into the batch protocol. */
  readonly multiplex?: boolean
  /** Judge what can be judged exactly in warm worker threads first (worker-schemata.ts). Only its kills count. */
  readonly workerSchemata?: boolean
}

/** `crowded` and `bloated`: caught. The tests started more processes than the ceiling, or took more memory, and without the mutant they
 *  finished below it.
 *  `hung`: caught. The tests hung twice, and finished without the mutant on the same machine at the same time. */
export type MutantStatus = 'killed' | 'hung' | Over | 'timeout' | 'infra' | 'survived' | 'no-coverage' | 'no-operator'
type Judged = 'timeout' | 'infra' | 'killed' | 'survived'
export function mutationVerdict(r: Pick<RunResult, 'code' | 'timedOut'>): Judged {
  if (r.timedOut || r.code === 124) return 'timeout'
  if (r.code !== 0 && r.code !== 1) return 'infra'
  return r.code === 0 ? 'survived' : 'killed'
}
export interface MutantResult extends PlannedMutant { readonly status: MutantStatus; readonly tests: readonly string[]; readonly ms: number }
export interface Report {
  readonly schema: 'siso.diff-mutants/1'; readonly mode: 'base' | 'diff-file'; readonly base: string | null; readonly head: string
  /** The share this report measured, of how many mutants in all; null for the whole change. */
  readonly shard: (Shard & { readonly mutants: number }) | null
  readonly threshold: number; readonly score: number | null
  /** What the whole change scores at least: the score itself when every line was measured, else the bound of the draw. */
  readonly bound: number | null; readonly counts: Readonly<Record<MutantStatus, number>>
  readonly plan: Omit<Plan, 'mutants' | 'stale'> & { readonly stale: number }
  readonly baseline: { readonly tests: readonly string[]; readonly ms: number; readonly wall: string } | null
  readonly mutants: readonly MutantResult[]; readonly ok: boolean
}

export class UsageError extends Error {}
export const CAUGHT: ReadonlySet<MutantStatus> = new Set(['killed', 'hung', 'crowded', 'bloated'])
const caughtIn = (c: Report['counts']): number => [...CAUGHT].reduce((n, s) => n + c[s], 0)
/** The report of these results: the score is caught (killed, hung or ended by its ceiling) over all, and one share alone never fails it. The bar is for
 *  the whole change: a draw meets it by its bound, and never when a file had no line drawn. */
export function scored(
  about: Omit<Report, 'score' | 'bound' | 'counts' | 'baseline' | 'mutants' | 'ok'>, mutants: readonly MutantResult[], baseline: Report['baseline'],
): Report {
  const counts: Record<MutantStatus, number> = {
    killed: 0, hung: 0, crowded: 0, bloated: 0, timeout: 0, infra: 0, survived: 0, 'no-coverage': 0, 'no-operator': 0 }
  for (const m of mutants) counts[m.status]++
  const score = mutants.length === 0 ? null : Math.round((caughtIn(counts) / mutants.length) * 1000) / 10
  const { capped, missed } = about.plan, caught = mutants.map((m) => ({ ...m, caught: CAUGHT.has(m.status) }))
  const bound = capped === 0 || about.shard !== null ? score : Math.floor(atLeast(caught, capped, about.plan.seed) * 10) / 10
  return { ...about, score, bound, counts, baseline, mutants, ok: about.shard !== null || (missed === 0 && (bound === null || bound >= about.threshold)) }
}
/** Slow is not red: the baseline gets a generous limit; a mutant gets mutantTimeout() of its own tests' baseline, as
 *  Stryker (exported as SISO_DIFF_MUTANT_TIMEOUT_MS). */
export const BASELINE_TIMEOUT_MS = 600_000

const testArgv = (cmd: readonly string[] | null, tests: readonly string[]): string[] => {
  if (cmd === null) return [process.execPath, '--test', '--test-reporter=tap', ...tests]
  return cmd.includes('{tests}') ? cmd.flatMap((a) => (a === '{tests}' ? [...tests] : [a])) : [...cmd, ...tests]
}

/** The file a mutant writes must be a regular file inside the workspace (no symlink escape). */
function insideWorkspace(ws: string, file: string): string {
  const abs = join(ws, file), real = realpathSync(abs), root = realpathSync(ws)
  if (!real.startsWith(`${root}${sep}`) || !lstatSync(abs).isFile()) {
    throw new UsageError(`${file} is not a regular file inside the workspace; refusing to mutate it`)
  }
  return abs
}

// Only literal reads of measured files and append-only logging have known inputs. Other filesystem calls,
// external packages and computed loads can observe state that neither a Git tree nor a copy can prove.
function verifiedReads(src: string, files: ReadonlySet<string>): string | null {
  const rest = src.replace(/\bimport\s*\{\s*(?:readFileSync|appendFileSync)\s*\}\s*from\s*['"]node:fs['"]/g, '')
    .replace(/\breadFileSync\(\s*(['"])([^'"]+)\1\s*(?=[,)])/g, (call, _quote, path: string) => files.has(path) ? '' : call)
    .replace(/\bappendFileSync\(\s*process\.env\[['"]\w+['"]\]\s*(?:\?\?\s*['"]\/dev\/null['"])?\s*,/g, '')
  if (/\b(?:readFileSync|appendFileSync|getBuiltinModule|require|eval|chdir|fetch|Date|performance|random\w*|hrtime)\b/.test(rest)) return null
  return /\b(?:from|import)\s*\(?\s*['"](?!(?:\.{1,2}\/|node:(?:test|assert(?:\/strict)?|path|url|util)['"]))/.test(rest) ? null : rest
}

// Local, opt-in verdicts. The CI gate never imports this writable cache across trust boundaries.
function verdictKeys(o: Options, dir: string, env: NodeJS.ProcessEnv, view: TreeView, testsFor: (f: string) => string[]) {
  const cache = o.cacheDir, dynamicInputClosure = cache && o.testCmd === null ? view.digest() : null
  if (!cache || !dynamicInputClosure) return () => null
  mkdirSync(cache, { recursive: true })
  const graph = makeGraph(dir), keys = new Map<string, string | null>(), files = new Set(view.files)
  const engineVersion = [import.meta.dirname, join(import.meta.dirname, '../truth/lib'), join(import.meta.dirname, '../testloop')].map(runnerHash)
  const policy = [o.direct, o.allTests, o.linkNodeModules, o.timeoutMs, o.threshold, ...(o.workerSchemata ? ['worker-schemata'] : [])]
  const environment = [process.version, process.arch, process.platform, Object.entries(env)
    .filter(([k]) => /^(?:SISO_|NODE_|LC_|PATH$|TZ$|LANG$)/.test(k)).toSorted(([a], [b]) => a.localeCompare(b))]
  const salt = sha(JSON.stringify({ engineVersion, policy, dynamicInputClosure, environment }))
  function inputs(file: string): string | null {
    const tests = testsFor(file), variables = new Set<string>()
    for (const c of tests.map(graph.closure)) {
      if (c.spawns || c.unresolved.length || c.envOpaque || c.env.includes('SISO_DIFF_MUTANT_TIMEOUT_MS')) return null
      for (const f of c.files) {
        const reads = verifiedReads(graph.text(f), files)
        if (reads === null) return null
        for (const name of c.env) if (reads.includes(name)) variables.add(name)
      }
    }
    return sha(JSON.stringify([salt, tests, [...variables].map(k => [k, env[k]])]))
  }
  return (m: PlannedMutant): string | null => {
    if (!keys.has(m.file)) keys.set(m.file, inputs(m.file))
    const key = keys.get(m.file)
    return key ? join(cache, sha(JSON.stringify([key, m]))) : null
  }
}

const receipt = (file: string, status: string): string => status + ' ' + sha(file + status) + '\n'
function cachedVerdict(file: string | null): 'killed' | 'survived' | null {
  if (!file || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null
  const raw = readFileSync(file, 'utf8')
  return raw === receipt(file, 'killed') ? 'killed' : raw === receipt(file, 'survived') ? 'survived' : null
}

/** The verdict a mutant gets without running anything (no operator, no covering test, a cached verdict), or null. */
function settledResult(m: PlannedMutant, tests: readonly string[], cached: string | null): MutantResult | null {
  if (m.operator === 'none') return { ...m, status: 'no-operator', tests, ms: 0 }
  if (tests.length === 0) return { ...m, status: 'no-coverage', tests, ms: 0 }
  const hit = cachedVerdict(cached)
  return hit === null ? null : { ...m, status: hit, tests, ms: 0 }
}

/** How long a mutant that passed its first limit gets on its second try. Of 27 that hung twice under the first limit, each given 120 s, 18 were
 *  still running, 6 went red and 3 ended green, after 18, 19 and 27 s: slow, not caught. Those three get 33, 33 and 76 s here.
 *  Those 18 ran once more with 600 s: 17 were still running, one went red by itself after 288 s, none ended green. */
export const secondLimit = (first: number): number => first * 4 + 20_000
/** What a run that passed its first limit came to, or one of which only its words say that memory ran out: the machine may have been full.
 *  Beside its second try the same tests run without the mutant: only a hang while those finish is the mutant's. When they do not finish
 *  either, the machine is slow, and the timeout is a miss. */
export async function secondTry(mutated: (limit: number) => Promise<RunResult>, clean: (limit: number) => Promise<RunResult>,
  limit: number): Promise<{ readonly status: Judged | 'hung' | Over; readonly ms: number }> {
  const [again, beside] = await Promise.all([mutated(limit), clean(limit)]), status = mutationVerdict(again), fair = beside.code === 0 && !beside.timedOut
  if (again.over) return { status: fair ? again.over : 'infra', ms: again.ms }
  return { status: status === 'timeout' && fair ? 'hung' : status, ms: again.ms }
}

/** What a run ended by its ceiling came to. It is not tried again: only the same tests without the mutant run, under the same ceiling. */
export async function afterOver(over: Over, clean: () => Promise<RunResult>): Promise<{ readonly status: Over | 'infra'; readonly ms: number }> {
  return { status: (await clean()).code === 0 ? over : 'infra', ms: 0 }
}

/** Where a mutant runs: `shared` is the pristine workspace (used by I/O-free schemata runs, which never write, and by the clean run beside a second try);
 *  `lease` hands out a tree no other run touches until `release`, which puts the file back, or drops a tree that has lost any. */
interface Trees { readonly shared: string; readonly lease: () => Promise<string>; readonly release: (tree: string, back: () => void) => void }

function completeAttempt(r: RunResult): boolean {
  if (r.timedOut || r.over || r.byWords || /# (?:skipped|todo) [1-9]|# (?:SKIP|TODO)\b/.test(r.tail)) return false
  if (r.code === 0) return /^ok \d+ - /m.test(r.tail)
  return r.code === 1 && Boolean(r.failure) && /^\s*not ok \d+ - /m.test(r.tail)
    && !/exitCode:|signal:|hookFailed|cancelledByParent|\bcode: (?!['"]?(?:ERR_ASSERTION|ERR_TEST_FAILURE)\b)/.test(r.tail)
}

function mutatedOf(m: PlannedMutant, original: string): string {
  const lines = original.split('\n')
  lines[m.line - 1] = m.mutated
  return lines.join('\n')
}

// Sharing a process needs a much narrower proof than sharing a read-only checkout. Admit only
// synchronous scalar code with no access to ambient bindings, properties, computed keys or escapes.
// Check the actual stripped program of every variant, including deletions. False negatives run cold.
function scalarBody(body: string): boolean {
  if (/[^a-zA-Z0-9_ \t\r\n'"(){}:;,?!+*/%<>=&|^-]|\/[/*]|\b(?:this|arguments|import|async|await|yield|let|var|test|assert|require)\b/.test(body)) return false
  return ![...body.matchAll(/[a-zA-Z_]\w*/g)].some(([word]) => word !== 'undefined' && word in globalThis)
}

function scalarTest(test: string, target: string): boolean {
  const js = stripTypes(readFileSync(test, 'utf8'))
  if (!js || FAST_KILL_RE.test(js)) return false
  const namedTest = /^\s*import\s*\{\s*test\s*\}\s*from\s*['"]node:test['"]\s*;?/m
  const strict = /^\s*import\s+assert\s+from\s*['"]node:assert\/strict['"]\s*;?/m
  if (!namedTest.test(js) || !strict.test(js)) return false
  const body = js.replace(namedTest, '').replace(strict, '')
    .replace(/^\s*import\s*\{[\w,\s]+\}\s*from\s*['"](\.{1,2}\/[\w./-]+\.ts)['"]\s*;?/m,
      (line, path: string) => resolve(dirname(test), path) === target ? '' : line)
  // Require just flat registrations. In particular, a top-level exception after registering
  // a test can be reported differently by node:test when process isolation is off.
  const flat = /\btest\s*\(\s*['"][\w -]+['"]\s*,\s*\(\s*\)\s*=>\s*\{([^{}]*)\}\s*\)\s*;?/g
  const rest = body.replace(flat, (line, code: string) =>
    scalarBody(code.replace(/\bassert\.(?:equal|strictEqual|notEqual|notStrictEqual|ok)\s*\(/g, '(')) ? '' : line)
  return body.trim() !== '' && rest.trim() === ''
}

const BATCH_SIZE = 16
interface Batch { readonly test: string; readonly original: string; readonly mutants: readonly PlannedMutant[] }
function batches(dir: string, candidates: ReadonlySet<PlannedMutant>, testsFor: Covered['testsFor']): Batch[] {
  const out: Batch[] = []
  const groups = new Map<string, PlannedMutant[]>()
  for (const m of candidates) {
    const list = groups.get(m.file) ?? []
    list.push(m)
    groups.set(m.file, list)
  }
  for (const [file, list] of groups) {
    const tests = testsFor(file), t = tests[0]
    if (list.length < 2 || tests.length !== 1 || !t?.endsWith('.ts')) continue
    const target = insideWorkspace(dir, file), test = join(dir, t)
    if (!scalarTest(test, target)) continue
    const original = readFileSync(target, 'utf8')
    const safe = (source: string): boolean => {
      const js = stripTypes(source)
      return js !== null && scalarBody(js)
    }
    if (!safe(original)) continue
    const eligible = list.filter(m => safe(mutatedOf(m, original)))
    for (let i = 0; i + 1 < eligible.length; i += BATCH_SIZE) out.push({ test: t, original, mutants: eligible.slice(i, i + BATCH_SIZE) })
  }
  return out
}

// One wall, process ceiling and first-attempt budget for the entire batch. Never interpret a
// worker exit as a kill. Only a complete receipt can remove work from the ordinary cold queue.
async function runBatch(batch: Batch, dir: string, env: NodeJS.ProcessEnv, group: typeof runGroup, limit: number): Promise<string> {
  const { test, original, mutants } = batch, first = mutants[0]
  if (!first) return ''
  const root = mkdtempSync(join(tmpdir(), 'siso-dm-sch-')), file = join(root, 'p.json'), hit = join(root, 'hit')
  try {
    const patch = buildSchemataPatch(insideWorkspace(dir, first.file), original, hit)
    writeFileSync(file, JSON.stringify({ ...patch, test: join(dir, test), variants: mutants.map(m => mutatedOf(m, original)) }))
    const result = await group([process.execPath, '--eval', ''], dir, schemataEnv(env, file), limit)
    if (result.code !== 0 || result.timedOut || result.over || result.byWords || !existsSync(hit)) return ''
    const codes = readFileSync(hit, 'utf8')
    return codes.length === mutants.length && /^[KS?]+$/.test(codes) ? codes : ''
  } finally { rmSync(root, { recursive: true, force: true }) }
}

/** Test files run one at a time, the file's own test first; the first red one kills the mutant. A schemata mutant (every
 *  covering test an I/O-free closure) runs in RAM in the shared tree; one whose run never loaded the target goes to disk.
 *  A closure that touches the file system stays on disk: it may read the target's source text, and needs a private tree
 *  anyway, so RAM would save nothing and could judge it against text the run never sees. */
async function runMutant(m: PlannedMutant, trees: Trees, tests: readonly string[], o: Options & { readonly group: typeof runGroup },
  env: NodeJS.ProcessEnv, timeoutMs: number,
  firstLimit: (test: string) => number, cached: string | null, timings: ReadonlyMap<string, number>, useSchemata: boolean,
  sticky: ReturnType<typeof stickyKiller>): Promise<MutantResult> {
  // Track every attempt, including sticky probes. A later success cannot erase a timeout or tool error.
  let reusable = true
  const group: typeof runGroup = async (...args) => {
    const r = await o.group(...args)
    if (!completeAttempt(r)) reusable = false
    return r
  }
  const own = m.file.replace(/\.ts$/, '.test.ts')
  const order = tests.toSorted((a, b) => Number(b === own) - Number(a === own) || (timings.get(a) ?? 99_999) - (timings.get(b) ?? 99_999))
  const run = async (cwd: string, active: NodeJS.ProcessEnv, i = 0, ms = 0): Promise<{ status: MutantStatus; ms: number }> => {
    const t = order[i]
    if (t === undefined) return { status: 'survived', ms }
    // A command of the caller's own runs in the one tree there is, so nothing can run beside it: it gets one try, and a hang is a miss.
    // A limit the caller gave with --timeout-ms holds for the first try too.
    const limit = o.testCmd === null && o.timeoutMs === null ? Math.min(firstLimit(t), timeoutMs) : timeoutMs
    const mutated = (most: number): Promise<RunResult> => (o.testCmd === null
      ? sticky(m.file, t, (args) => group(testArgv(null, args), cwd, active, most, true))
      : group(testArgv(o.testCmd, [t]), cwd, active, most))
    const r = await mutated(limit), first = mutationVerdict(r)
    const clean = (most: number): Promise<RunResult> => group(testArgv(o.testCmd, [t]), trees.shared, { ...env, SISO_DIFF_MUTANT: 'baseline' }, most)
    const again = o.testCmd === null && (first === 'timeout' || r.byWords === true)
    const { status, ms: more } = r.over && !again ? await afterOver(r.over, () => clean(secondLimit(limit)))
      : !again ? { status: first, ms: 0 }
      : await secondTry((most) => group(testArgv(null, [t]), cwd, active, most, true),
        clean, secondLimit(limit))
    return status !== 'survived' ? { status, ms: ms + r.ms + more } : run(cwd, active, i + 1, ms + r.ms + more)
  }
  const done = (status: MutantStatus, ms: number): MutantResult => {
    if (cached && reusable && (status === 'killed' || status === 'survived')) writeFileWhole(cached, receipt(cached, status))
    return { ...m, status, tests, ms }
  }
  const active = { ...env, SISO_DIFF_MUTANT: m.id, SISO_DIFF_MUTANT_TIMEOUT_MS: String(timeoutMs) }
  if (useSchemata) {
    const pDir = mkdtempSync(join(tmpdir(), 'siso-dm-sch-')), pFile = join(pDir, 'p.json'), hitFile = join(pDir, 'hit')
    try {
      const abs = insideWorkspace(trees.shared, m.file)
      writeFileSync(pFile, JSON.stringify(buildSchemataPatch(abs, mutatedOf(m, readFileSync(abs, 'utf8')), hitFile)))
      const { status, ms } = await run(trees.shared, schemataEnv(active, pFile))
      if (status !== 'survived' || existsSync(hitFile)) return done(status, ms) // no hit file: the target never loaded from RAM
    } finally { rmSync(pDir, { recursive: true, force: true }) }
  }
  const tree = await trees.lease(), abs = insideWorkspace(tree, m.file), original = readFileSync(abs, 'utf8')
  writeMutatedFile(abs, mutatedOf(m, original))
  try {
    const { status, ms } = await run(tree, active)
    return done(status, ms)
  } finally { trees.release(tree, () => { writeMutatedFile(abs, original) }) }
}

/** What one test file reaches: its import closure, plus every source file it names by path and what that one imports. */
export function coverage(test: string, files: readonly string[], texts: ReadonlyMap<string, string>,
  closures: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
  const out = new Set(closures.get(test) ?? []), text = texts.get(test) ?? ''
  for (const { f, name } of sourceIndex(files)) {
    if (out.has(f)) continue
    const hit = text.includes(f) || (name !== null && name.test(text))
    if (hit) for (const g of closures.get(f) ?? [f]) out.add(g)
  }
  return out
}

/** Per file list, once: each non-test file with the pattern that finds its basename in a test's text, when that basename
 *  is unique among the sources (O(S) with a count map, where a per-file rescan of the list was O(S^2) per test). */
const sourceIndexes = new WeakMap<readonly string[], readonly { readonly f: string; readonly name: RegExp | null }[]>()
function sourceIndex(files: readonly string[]): readonly { readonly f: string; readonly name: RegExp | null }[] {
  const known = sourceIndexes.get(files)
  if (known !== undefined) return known
  const src = files.filter((x) => !TEST_FILE.test(x)), base = (f: string): string => f.split('/').at(-1) ?? f, count = new Map<string, number>()
  for (const f of src) count.set(base(f), (count.get(base(f)) ?? 0) + 1)
  const index = src.map((f) => ({
    f, name: count.get(base(f)) === 1 ? new RegExp(`['"\`/]${base(f).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]`) : null,
  }))
  sourceIndexes.set(files, index)
  return index
}

/** Trees when --jobs is not given: SISO_MUTANT_JOBS, else cpus - 1 from 2 (a 2-core runner still runs two) to 6; a custom
 *  --test-cmd gets 1 (it may share state outside the tree). */
export const defaultJobs = (env: NodeJS.ProcessEnv, testCmd: readonly string[] | null, cpus = availableParallelism()): number =>
  Number(/^[1-9]\d?$/.exec(env['SISO_MUTANT_JOBS'] ?? '')?.[0]) || (testCmd === null ? Math.min(Math.max(2, cpus - 1), 6) : 1)

interface Change { readonly base: string | null; readonly head: string; readonly live: ReturnType<typeof gitView>; readonly plan: Plan }
/** The change and its plan, before anything runs: git and this file are all it needs. Throws UsageError as `measure` does. */
export function planChange(o: Pick<Options, 'repo' | 'base' | 'diffFile' | 'mergeBase' | 'maxMutants'>): Change {
  const repo = resolve(o.repo)
  if (!existsSync(repo) || !statSync(repo).isDirectory()) throw new UsageError(`${repo} is not a directory`)
  let diff: string, base: string | null = null, head: string
  if (o.diffFile !== null) {
    if (statSync(o.diffFile).size > 32 * 1024 * 1024) throw new UsageError('the diff file is over 32 MiB')
    diff = readFileSync(o.diffFile, 'utf8')
    head = 'working-tree'
  } else {
    const b = o.base === null ? null : revParseCommit(repo, o.base), h = revParseCommit(repo, 'HEAD')
    if (b === null || h === null) throw new UsageError(`cannot resolve ${b === null ? `--base ${o.base ?? ''}` : 'HEAD'} to a commit in ${repo}`)
    base = b
    if (o.mergeBase) {
      const mb = gitRead(repo, ['merge-base', b, h])
      base = mb.out.toString('utf8').trim()
      if (mb.status !== 0 || !/^[0-9a-f]{40,64}$/.test(base)) throw new UsageError(`no merge base between ${o.base ?? ''} and HEAD`)
    }
    head = h
    const d = gitRead(repo, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--unified=0', '--diff-filter=ADMR', '--src-prefix=a/',
      '--dst-prefix=b/', base, h, '--'])
    if (d.status !== 0) throw new UsageError(`git diff failed: ${d.err.trim().slice(0, 300)}`)
    diff = d.out.toString('utf8')
  }
  // Plan from the measured tree as it stands (git objects for --base, the working tree for --diff-file): a change with
  // nothing to mutate never copies a tree or runs git init.
  const live = o.diffFile === null ? gitView(repo, head) : workingView(repo, true)
  const plan = planMutants(changedLines(diff), live.read, { maxMutants: o.maxMutants, seed: changeSum(diff) })
  if (plan.unsafe.length > 0) throw new UsageError(`the diff names paths outside the tree: ${plan.unsafe.slice(0, 3).join(', ')}`)
  const firstStale = plan.stale[0]
  if (firstStale !== undefined) {
    throw new UsageError(`the diff does not describe this tree: ${plan.stale.length} changed line(s) differ, first ${firstStale.file}:${firstStale.line}`)
  }
  return { base, head, live, plan }
}

// Coverage is fixed before consulting any receipt. Even a fully warm share runs its entire clean baseline.
function prepareShare(o: Options, env: NodeJS.ProcessEnv, plan: Plan, view: TreeView, workspace: () => string, head: string) {
  const repo = resolve(o.repo)
  const files = [...new Set([...view.tsFiles, ...plan.mutants.map((m) => m.file)])].toSorted(), set = new Set(files)
  const texts = view.texts(files), info = new Map(files.map(f => [f, moduleInfo(f, texts.get(f) ?? '', set)]))
  const closures = o.direct ? new Map<string, Set<string>>() : importClosures(info)
  const allTests = files.filter((f) => TEST_FILE.test(f)), tests = o.direct ? discover(workspace(), DEFAULT_GLOBS) : allTests
  const reach = new Map(tests.map(t => [t, o.direct
    ? directReach(t, texts.get(t) ?? '', files, info)
    : coverage(t, files, texts, closures)]))
  const nearest = o.direct ? measuredBy(reach, info) : null
  const testsFor = (file: string): string[] => o.allTests ? allTests : nearest?.(file) ?? tests.filter(t => reach.get(t)?.has(file))
  const childEnv: NodeJS.ProcessEnv = { ...env }
  delete childEnv['NODE_TEST_CONTEXT'] // a parent `node --test` must not capture the runs below
  // Nor does the mutant a parent is measuring name one here: each run below that has one sets its own.
  delete childEnv['SISO_DIFF_MUTANT']; delete childEnv['SISO_DIFF_MUTANT_TIMEOUT_MS']
  const jobs = o.jobs ?? defaultJobs(env, o.testCmd)
  const needed = [...new Set(plan.mutants.flatMap(m => m.operator === 'none' ? [] : testsFor(m.file)))].toSorted()
  if (!needed.length) return { covered: false as const, testsFor }
  const dir = workspace()
  // git only when a test that will run can reach it (always for a custom command, which nothing here can read, and for
  // --direct, whose reach is direct imports only)
  if (o.testCmd !== null || o.direct === true || needed.some((t) => [...(reach.get(t) ?? []), t].some((f) => NEEDS_GIT.test(texts.get(f) ?? '')))) {
    initGit(dir, repo, o.diffFile === null && view.complete ? head : null)
  }
  // A run never finds a repository above the trees (a TMPDIR inside a checkout would otherwise reach the live repo).
  childEnv['GIT_CEILING_DIRECTORIES'] = dirname(dir)
  if (o.linkNodeModules && existsSync(join(repo, 'node_modules'))) symlinkSync(join(repo, 'node_modules'), join(dir, 'node_modules'), 'dir')
  return { covered: true as const, dir, repo, view, testsFor, childEnv, jobs, needed }
}

type Covered = Extract<ReturnType<typeof prepareShare>, { covered: true }>
async function coldBaseline(o: Options, share: Covered, trees: string[]) {
  const { repo, dir, childEnv: env, jobs, needed } = share
  const fileMs = new Map<string, number>()
  // The wall is asked for here, where the first test would start: a change with nothing to run needs none.
  const wall = o.group === undefined ? findWall(env) : 'none'
  if (wall === null) throw new UsageError(NO_WALL)
  const cache = { dir: mkdtempSync(join(tmpdir(), 'siso-diff-mutants-')), filled: false }
  trees.push(cache.dir)
  const read = [repo, join(repo, 'node_modules'), gitRead(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']).out.toString('utf8').trim()]
  /** Only the copy is writable; a run that takes its mutant from RAM shares its tree, and writes to the patch's folder alone. */
  let ceiling: Ceiling | null = null // set by the baseline: until then no mistake runs
  const group: typeof runGroup = o.group ?? ((argv, cwd, active, limit, stop, durations) => {
    const patch = active['SISO_SCHEMATA_PATCH']
    return walled(wall, argv, cwd, active, [patch === undefined ? cwd : dirname(patch)], read, cache, async (w) => {
      const r = await runGroup(w.argv, cwd, w.env, limit, stop, durations, ceiling)
      return wallFailed(r) || refused(r) ? { ...r, code: null } : r
    }, ceiling === null ? null : ceiling.tasks * 2)
  })
  const b = await group(testArgv(o.testCmd, needed), dir, { ...env, SISO_DIFF_MUTANT: 'baseline' },
    Math.max(o.timeoutMs ?? 0, BASELINE_TIMEOUT_MS), false, fileMs)
  if (b.timedOut || b.code !== 0) {
    // A test that writes outside its copy is green for its author and red here: say that it is the wall, and which file.
    const asked = wall === 'none' || o.testCmd !== null || b.timedOut ? [] : await mapBounded(needed, Math.max(jobs, 1), (t) => {
      const run = (go: typeof runGroup): Promise<RunResult> => go(testArgv(null, [t]), dir, env, BASELINE_TIMEOUT_MS)
      return judge(t, () => run(group), () => run(runGroup))
    })
    const broken = asked.filter((x) => x.said === 'the wall breaks it')
    if (broken.length > 0) {
      throw new UsageError(`the wall breaks ${broken.map((x) => x.file).join(' ')}: green without it, red behind it. ${WALL_RULE}\n`
        + broken.map((x) => x.why).join('\n'))
    }
    throw new UsageError(`baseline is red (${b.timedOut ? 'timed out' : `exit ${b.code ?? 'signal'}`}) for ${needed.join(' ')}: `
      + `fix the tests before measuring mutants\n${b.failure ?? ''}\n${b.why ?? ''}\n${b.tail.trim().split('\n').slice(-12).join('\n')}`)
  }
  ceiling = ceilingOver(b.most ?? { processes: 0, tasks: 0, bytes: 0 })
  cache.filled = true
  return { group, fileMs, ms: b.ms, wall, complete: completeAttempt(b) }
}

function requiredResult(m: PlannedMutant, result: MutantResult | null | undefined): MutantResult {
  if (!result) throw new UsageError('missing mutant ' + m.id)
  return result
}

/** The mutants that a worker proves killed. A worker reaches no file and no process, so it needs no wall. A survivor, a loop, or
 *  anything a worker cannot judge exactly is not here, and takes the ordinary way. */
function warmKills(dir: string, mutants: readonly PlannedMutant[], testsFor: Covered['testsFor'],
  timeoutFor: (m: PlannedMutant) => number): Map<PlannedMutant, number> {
  const kills = new Map<PlannedMutant, number>()
  const read = (path: string): string | undefined => {
    const abs = join(dir, path)
    return safeRepoPath(path) && lstatSync(abs, { throwIfNoEntry: false })?.isFile() ? readFileSync(abs, 'utf8') : undefined
  }
  for (const file of new Set(mutants.map(m => m.file))) {
    const list = mutants.filter(m => m.file === file), first = list[0], original = read(file)
    if (first === undefined || original === undefined) continue
    const starts = [0]
    for (const line of original.split('\n')) starts.push((starts.at(-1) ?? 0) + line.length + 1)
    const started = performance.now()
    const { verdicts } = runWorkerSchemata({ read, target: file, tests: testsFor(file), timeoutMs: timeoutFor(first), isolateFiles: true,
      mutants: list.map((m, i) => ({ id: String(i), offset: starts[m.line - 1] ?? 0, from: m.original, to: m.mutated })) })
    const ms = Math.ceil((performance.now() - started) / list.length)
    for (const [i, m] of list.entries()) {
      const verdict = verdicts.get(String(i))
      if (verdict === 'assertion' || verdict === 'error') kills.set(m, ms)
    }
  }
  return kills
}

async function measureCases(o: Options, plan: Plan, share: Covered, trees: string[],
  b: Awaited<ReturnType<typeof coldBaseline>>): Promise<MutantResult[]> {
  const { repo, dir, view, testsFor, childEnv, jobs } = share, { group, fileMs } = b
  const all = view.files.filter((f) => existsSync(join(dir, f)))
  const keyOf = b.complete ? verdictKeys(o, dir, childEnv, view, testsFor) : () => null
  const timeoutMs = mutantTimeout(o.timeoutMs, b.ms) // the probes' limit: the whole baseline as one test
  const timeoutFor = (m: PlannedMutant): number => mutantTimeout(o.timeoutMs, ownMs(testsFor(m.file), fileMs, dir, b.ms))
  const firstLimit = (t: string): number => Math.ceil(ownMs([t], fileMs, dir, b.ms) * 2) + 1_000
  const timings = loadMemory(join(repo, '.out', 'test-cache')).timings
  const settled = plan.mutants.map(m => settledResult(m, testsFor(m.file), keyOf(m)))
  const uncached = plan.mutants.filter((_, i) => settled[i] === null)
  for (const m of uncached) insideWorkspace(dir, m.file)
  const byCase = new Map<PlannedMutant, MutantResult>()
  const plain = b.complete && !childEnv['NODE_OPTIONS'] && !childEnv['SISO_SCHEMATA_PATCH']
  if (o.workerSchemata === true && plain && o.testCmd === null && childEnv['TZ'] === process.env['TZ']) {
    for (const [m, ms] of warmKills(dir, uncached, testsFor, timeoutFor)) {
      const cached = keyOf(m)
      if (cached) writeFileWhole(cached, receipt(cached, 'killed'))
      byCase.set(m, { ...m, status: 'killed', tests: testsFor(m.file), ms })
    }
  }
  const runnableUncached = uncached.filter(m => !byCase.has(m))
  const pureSet = new Set(runnableUncached.filter(m => o.testCmd === null &&
    testsFor(m.file).every(t => canUseSchemata(dir, m.file, `node --test ${t}`))))
  // Keep ws pristine for isolated baseline probes, including during physical fallback from schemata.
  const sticky = stickyKiller((args) => group(testArgv(null, args), dir, { ...childEnv, SISO_DIFF_MUTANT: 'baseline' }, timeoutMs))
  // One tree per concurrent disk run: pure schemata mutants share ws and need none. No mistake is ever written to ws, so a tree can be made new.
  const cloneCount = Math.min(jobs, runnableUncached.length - pureSet.size)
  const clone = async (): Promise<string> => {
    const dst = mkdtempSync(join(tmpdir(), 'siso-diff-mutants-'))
    trees.push(dst)
    await fastClone(dir, dst, { hardlink: true })
    return dst
  }
  const free = await mapBounded(Array.from({ length: cloneCount }, (_, i) => i), Math.max(jobs, 1), clone)
  // A schemata mutant that falls back to disk takes a free tree, or one more made on demand.
  const pool: Trees = { shared: dir, lease: async () => free.pop() ?? clone(), release: (t, back) => {
    if (allThere(t, all)) { back(); free.push(t) }
  } }
  const committed = testCosts(repo)
  const cost = (m: PlannedMutant): number => testsFor(m.file).reduce((sum, t) =>
    sum + ownMs([t], fileMs, dir, timings.get(t) ?? committed(t)), 0)
  const attempted = new Set<PlannedMutant>()
  const warm = plain && (o.multiplex ?? o.group === undefined)
  if (warm) await mapBounded(batches(dir, pureSet, testsFor), Math.max(jobs, 1), async batch => {
    const first = batch.mutants[0]
    if (!first) return
    const limit = timeoutFor(first), started = performance.now()
    const verdicts = await runBatch(batch, dir, childEnv, group, o.timeoutMs === null ? Math.min(firstLimit(batch.test), limit) : limit)
    const ms = Math.ceil((performance.now() - started) / batch.mutants.length)
    for (const [i, m] of batch.mutants.entries()) {
      attempted.add(m)
      const verdict = verdicts[i]
      if (verdict !== 'K' && verdict !== 'S') continue
      const status = verdict === 'K' ? 'killed' : 'survived', cached = keyOf(m)
      if (cached) writeFileWhole(cached, receipt(cached, status))
      byCase.set(m, { ...m, status, tests: testsFor(m.file), ms })
    }
  })
  // Start the costliest outstanding cases first. Share membership and report order stay fixed.
  const queue = runnableUncached.filter(m => !byCase.has(m)).map(m => ({ m, ms: cost(m) })).toSorted((left, right) => right.ms - left.ms)
  await mapBounded(queue, Math.max(jobs, 1), async ({ m }) => {
    const cached = attempted.has(m) ? null : keyOf(m)
    byCase.set(m, await runMutant(m, pool, testsFor(m.file), { ...o, group }, childEnv, timeoutFor(m), firstLimit, cached, timings, pureSet.has(m), sticky))
  })
  return plan.mutants.map((m, i) => requiredResult(m, settled[i] ?? byCase.get(m)))
}

/** Measure the change. Throws UsageError for anything that must not be half-measured (exit 2). */
export async function measure(o: Options, env: NodeJS.ProcessEnv = process.env): Promise<Report> {
  const repo = resolve(o.repo), { base, head, live, plan: whole } = planChange(o), shard = o.shard ?? null
  const plan = shard === null ? whole : { ...whole, mutants: inShard(whole.mutants, shard) }
  const report = (results: readonly MutantResult[], baseline: Report['baseline']): Report => {
    const { mutants: _planned, stale, ...rest } = plan
    return scored({
      schema: 'siso.diff-mutants/1', mode: o.diffFile === null ? 'base' : 'diff-file', base, head, threshold: o.threshold,
      shard: shard === null ? null : { ...shard, mutants: whole.mutants.length }, plan: { ...rest, stale: stale.length },
    }, results, baseline)
  }
  if (plan.mutants.length === 0) return report([], null)
  const trees: string[] = []
  let ws: string | null = null
  /** The disposable copy of the measured tree (made at most once; node_modules linked read-only). */
  const workspace = (): string => {
    if (ws !== null) return ws
    const dir = mkdtempSync(join(tmpdir(), 'siso-diff-mutants-'))
    trees.push(dir)
    if (o.diffFile === null) {
      const out = checkoutTree(repo, head, dir)
      if (out === null) throw new UsageError(`could not read the tree of ${head}`)
      live.complete = out.skipped.length === 0
    } else copyWorkingTree(repo, dir)
    ws = dir
    return dir
  }
  try {
    // A working tree can change under the run: --diff-file measures (and keys its cache on) the copy, and the plan must
    // still describe it. git objects cannot change, so --base reads them without a copy.
    const view = o.diffFile === null ? live : workingView(workspace(), false)
    const moved = o.diffFile === null ? undefined : plan.mutants.find((m) => view.read(m.file)?.split('\n')[m.line - 1] !== m.original)
    if (moved !== undefined) throw new UsageError(`the working tree changed while it was copied: ${moved.file}:${moved.line}`)
    const share = prepareShare(o, env, plan, view, workspace, head)
    if (!share.covered) return report(plan.mutants.map(m => requiredResult(m, settledResult(m, share.testsFor(m.file), null))), null)
    const b = await coldBaseline(o, share, trees)
    return report(await measureCases(o, plan, share, trees, b), { tests: share.needed, ms: b.ms, wall: b.wall })
  } finally {
    for (const t of trees) removeCopy(t)
  }
}

/** A mutant's limit, from the baseline time of the tests it runs (a load-scaled factor plus a constant, as Stryker). With
 *  --timeout-ms the constant is that value; without it, 3 s with a 5 s floor. A slow file elsewhere in the change no
 *  longer stretches a fast file's looping mutant. */
export function mutantTimeout(explicitMs: number | null, testsMs: number): number {
  const scaled = Math.ceil(testsMs * 4)
  return explicitMs === null ? Math.max(5_000, scaled + 3_000) : explicitMs + scaled
}

/** TAP durations time the tests, not the file's process start and imports: each file is allowed this much on top. */
export const FILE_START_MS = 1_500
/** The baseline milliseconds of `tests`, summed from TAP `location:` durations plus FILE_START_MS each; the whole
 *  baseline when any one is unknown (a custom --test-cmd, or a reporter without locations). */
export function ownMs(tests: readonly string[], fileMs: ReadonlyMap<string, number>, cwd: string, wholeMs: number): number {
  let sum = 0
  for (const t of tests) {
    const tail = [...fileMs].filter(([f]) => f.endsWith(`/${t}`)) // a suffix match counts only when it is unique
    const ms = fileMs.get(join(cwd, t)) ?? fileMs.get(t) ?? (tail.length === 1 ? tail[0]?.[1] : undefined)
    if (ms === undefined) return wholeMs
    sum += ms + FILE_START_MS
  }
  return sum
}

// --- the measured tree without a copy
interface TreeView {
  /** The changed file's text, or null when it is not a regular file of the tree. */
  readonly read: (file: string) => string | null
  /** Every .ts source walkTs would find (no dot or node_modules directory). */
  readonly tsFiles: readonly string[]
  /** Every regular file. */
  readonly files: readonly string[]
  readonly texts: (files: readonly string[]) => Map<string, string>
  /** Full measured tree, including membership, modes and dynamic reads outside static imports. */
  readonly digest: () => string | null
  /** The copy holds every file of the tree (checkoutTree skipped none), so its index can be the tree itself. */
  complete: boolean
}

const walkTsVisible = (p: string): boolean => {
  const parts = p.split('/')
  return parts.slice(0, -1).every((d) => d !== 'node_modules' && !d.startsWith('.')) && !(parts.at(-1) ?? '').startsWith('.')
    && isSourceTs(parts.at(-1) ?? '')
}

/** `--base` mode: one ls-tree for the index, blobs by cat-file --batch only when they are needed. */
function gitView(repo: string, head: string): TreeView {
  const r = gitRead(repo, ['ls-tree', '-r', '-z', '--full-tree', head])
  if (r.status !== 0) throw new UsageError(`could not read the tree of ${head}`)
  const blobs = new Map<string, string>() // path -> blob id, regular files only (as walkAll's lstat isFile)
  for (const rec of r.out.toString('utf8').split('\0')) {
    const tab = rec.indexOf('\t'), [mode = '', type = '', id = ''] = rec.slice(0, Math.max(0, tab)).split(' ')
    if (tab > 0 && type === 'blob' && (mode === '100644' || mode === '100755')) blobs.set(rec.slice(tab + 1), id)
  }
  const texts = (files: readonly string[]): Map<string, string> => {
    const ids = files.map((f) => blobs.get(f)).filter((id): id is string => id !== undefined)
    const got = catBlobs(repo, [...new Set(ids)])
    return new Map(files.map((f) => [f, got.get(blobs.get(f) ?? '')?.toString('utf8') ?? '']))
  }
  return {
    read: (f) => (blobs.has(f) ? texts([f]).get(f) ?? null : null),
    tsFiles: [...blobs.keys()].filter(walkTsVisible),
    files: [...blobs.keys()],
    texts,
    digest: () => blobs.size === r.out.toString('utf8').split('\0').length - 1 ? sha(r.out) : null,
    complete: true,
  }
}

/** `--diff-file` mode: with `useGit`, the files copyWorkingTree would copy, read where they stand; without, every file
 *  of a copy (no git there, and none looked up above it). */
function workingView(repo: string, useGit: boolean): TreeView {
  const listed = useGit ? gitRead(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']) : null
  const paths = listed !== null && listed.status === 0 ? [...new Set(listed.out.toString('utf8').split('\0').filter((p) => p !== ''))] : walkAll(repo)
  const regular = new Set(paths.filter((p) => safeRepoPath(p) && lstatSync(join(repo, p), { throwIfNoEntry: false })?.isFile() === true))
  const read = (f: string): string | null => (regular.has(f) ? readFileSync(join(repo, f), 'utf8') : null)
  return {
    read,
    tsFiles: [...regular].filter(walkTsVisible),
    files: [...regular],
    texts: (files) => new Map(files.map((f) => [f, read(f) ?? ''])),
    digest: () => regular.size !== paths.length ? null : sha(JSON.stringify([...regular].toSorted().map(f =>
      [f, statSync(join(repo, f)).mode, sha(readFileSync(join(repo, f)))]))),
    complete: false,
  }
}

/** Many blobs in one `git cat-file --batch`: id -> bytes. */
function catBlobs(repo: string, ids: readonly string[]): Map<string, Buffer> {
  const out = new Map<string, Buffer>()
  if (ids.length === 0) return out
  const r = gitRead(repo, ['cat-file', '--batch'], `${ids.join('\n')}\n`)
  if (r.status !== 0) throw new UsageError(`git cat-file failed: ${r.err.trim().slice(0, 300)}`)
  const buf = r.out
  for (let at = 0; at < buf.length;) {
    const nl = buf.indexOf(10, at)
    if (nl < 0) break
    const [id = '', type = '', size = ''] = buf.subarray(at, nl).toString('utf8').split(' ')
    at = nl + 1
    if (type === 'missing' || size === '') continue
    const n = Number(size)
    out.set(id, buf.subarray(at, at + n))
    at += n + 1
  }
  return out
}

/** A closure that names git, or can start any process (which may run git: npm scripts, shell files), gets a repository. */
const NEEDS_GIT = /\bgit\b|child_process|worker_threads|execa\b/
const GIT_ID =['-c', 'user.name=siso', '-c', 'user.email=siso@example.invalid', '-c', 'commit.gpgsign=false']
/** The committed tree of HEAD in `dir`, with a repository of its own: the copy a mistake is planted in, without the mistake. */
export function copyOfHead(repo: string, dir: string): void {
  const head = revParseCommit(repo, 'HEAD')
  if (head === null || checkoutTree(repo, head, dir) === null) throw new Error('could not read the tree of HEAD')
  initGit(dir, repo, head)
}
/** A one-commit repo in the workspace. With `head` (a copy of exactly that tree), the live repo's objects are borrowed
 *  through objects/info/alternates and the commit is made from head's tree: no file is hashed again. Otherwise (a working
 *  tree, or a partial copy) every file is added. */
function initGit(ws: string, repo: string, head: string | null): void {
  gitRead(ws, ['init', '-q']); writeFileSync(join(ws, '.git', 'info', 'exclude'), 'node_modules\n.out\n')
  if (head !== null) {
    const common = gitRead(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']), objects = join(common.out.toString('utf8').trim(), 'objects')
    if (common.status === 0 && existsSync(objects)) {
      writeFileSync(join(ws, '.git', 'objects', 'info', 'alternates'), `${objects}\n`)
      const c = gitRead(ws, [...GIT_ID, 'commit-tree', `${head}^{tree}`, '-m', 'baseline']), id = c.out.toString('utf8').trim()
      if (c.status === 0 && /^[0-9a-f]{40,64}$/.test(id) && gitRead(ws, ['update-ref', 'HEAD', id]).status === 0
        && gitRead(ws, ['read-tree', 'HEAD']).status === 0) {
        gitRead(ws, ['update-index', '-q', '--refresh'])
        return
      }
    }
  }
  gitRead(ws, [...GIT_ID, 'add', '-A']); gitRead(ws, [...GIT_ID, 'commit', '-qm', 'baseline'])
}

// --- CLI
/** Why a change with lines to break in more files than a run measures lines is refused, and what to do. */
export const tooWide = (files: number, missed: number): string => `${missed} of ${files} files have no line measured, for a run takes `
  + `${files - missed}: split the change. In the merge queue several changes count together: land them one by one`
export function formatReport(r: Report): string[] {
  const p = r.plan, total = (r.shard?.mutants ?? r.mutants.length) + p.capped
  const arid = Object.entries(p.suppressed).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'
  const where = r.mode === 'base' ? `${(r.base ?? '').slice(0, 12)}..${r.head.slice(0, 12)}` : 'diff file on the working tree'
  const out = [
    `diff-mutants ${where}: ${p.changedTsLines} changed .ts line(s), ${r.mutants.length} mutant(s); arid: ${arid}; no operator: ${p.noOperator}; `
      + `structure, not scored: ${p.structure.length}; `
      + `deleted: ${p.deleted}; test-file lines: ${p.testLines}; other files: ${p.otherLines}`
      + (p.capped > 0 ? `; DRAWN: ${total - p.capped} of ${total} lines to break, from ${p.files - p.missed} of ${p.files} files` : ''),
  ]
  if (r.baseline !== null) out.push(`baseline: ${r.baseline.tests.length} test file(s) green in ${r.baseline.ms} ms; wall: ${r.baseline.wall}`)
  for (const m of r.mutants) {
    const label = m.status === 'no-coverage' ? 'NO-COVER' : m.status === 'no-operator' ? 'NO-OP' : m.status.toUpperCase()
    const again = m.status === 'hung' ? 'hung twice while the same tests finished without it; '
      : m.status === 'crowded' ? 'started processes without end, and the same tests finished without it; '
      : m.status === 'bloated' ? 'took memory without end, and the same tests finished without it; ' : ''
    const detail = m.status === 'no-coverage' ? `no test imports ${m.file}, takes it through its own door, or runs it by path`
      : m.status === 'no-operator' ? 'no operator breaks this line and deleting it does not parse' : `${again}tests: ${m.tests.join(' ')} (${m.ms} ms)`
    out.push(`  ${label.padEnd(9)} ${m.file}:${m.line}  ${m.operator}  \`${m.original.trim()}\` -> \`${m.mutated.trim()}\`  ${detail}`)
  }
  for (const l of p.structure) out.push(`  STRUCTURE ${l.file}:${l.line}  \`${l.text.trim()}\`  not scored: it only opens or closes something`)
  const killed = caughtIn(r.counts)
  if (r.shard !== null) {
    const share = `share ${r.shard.index}/${r.shard.count}`;
    out.push(`${share}: ${killed} of ${r.mutants.length} killed (${r.shard.mutants} in all); --merge scores the shares together`)
  } else if (r.score === null) out.push('score: nothing to mutate in this change (every changed line is arid, structure, or a test)')
  else {
    const meets = (r.bound ?? 0) >= r.threshold, whole = p.capped === 0 ? '' : `; the whole change at least ${(r.bound ?? 0).toFixed(1)}%, which`
    out.push(`score: ${r.score.toFixed(1)}% (${killed} of ${r.mutants.length} killed)${whole} ${meets ? 'meets' : 'is below'} the ${r.threshold}% threshold`
      + (meets ? '' : ': inspect survivors, missing coverage and execution failures'))
  }
  if (r.shard === null && p.missed > 0) out.push(`NOT GREEN: ${tooWide(p.files, p.missed)}`)
  return out
}

export interface CliIo { out(s: string): void; err(s: string): void }
export const realIo: CliIo = { out: (s) => { process.stdout.write(`${s}\n`) }, err: (s) => { process.stderr.write(`${s}\n`) } }
const USAGE = `usage: siso-diff-mutants.ts (--base REF [--merge-base] | --diff-file FILE) [--repo DIR] [--threshold PCT]
       [--timeout-ms N] [--max-mutants N] [--test-cmd "CMD {tests}"] [--all-tests | --direct] [--no-node-modules] [--json]
       [--jobs N] [--cache-dir DIR | --no-cache] [--shard I/N] [--worker-schemata]
       siso-diff-mutants.ts --merge REPORT,REPORT,... [--threshold PCT] [--json]   (the --json report of every share)
       siso-diff-mutants.ts --shares --base REF [--merge-base] [--repo DIR]   (shares=["1/2","2/2"]: how many this change takes)
       siso-diff-mutants.ts --behind-wall (--base REF | --all) [--shard I/N]   (which test files does the wall break?)`

export function parseArgs(argv: readonly string[]): Options & { readonly json: boolean } {
  let repo = '.', base: string | null = null, diffFile: string | null = null, mergeBase = false, threshold = 80
  let timeoutMs: number | null = null, maxMutants = LARGEST, testCmd: string[] | null = null, allTests = false, linkNodeModules = true, json = false
  let direct = false, workerSchemata = false, jobs: number | null = null, cacheDir: string | null = null, shard: Shard | null = null
  const num = (flag: string, v: string | undefined, min: number, max: number): number => {
    const n = Number(v)
    if (v === undefined || !/^\d+(?:\.\d+)?$/.test(v) || n < min || n > max) throw new UsageError(`${flag} takes a number from ${min} to ${max}`)
    return n
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '', v = argv[i + 1]
    const value = (): string => { if (v === undefined) throw new UsageError(`${a} needs a value`); i++; return v }
    if (a === '--repo') repo = value()
    else if (a === '--base') base = value()
    else if (a === '--diff-file') diffFile = resolve(value())
    else if (a === '--merge-base') mergeBase = true
    else if (a === '--threshold') { threshold = num(a, v, 0, 100); i++ }
    else if (a === '--timeout-ms') { timeoutMs = num(a, v, 100, 3_600_000); i++ }
    else if (a === '--max-mutants') { maxMutants = num(a, v, 1, 10_000); i++ }
    else if (a === '--test-cmd') testCmd = value().split(/\s+/).filter((s) => s !== '')
    else if (a === '--all-tests') allTests = true
    else if (a === '--direct') direct = true
    else if (a === '--worker-schemata') workerSchemata = true
    else if (a === '--no-node-modules') linkNodeModules = false
    else if (a === '--json') json = true
    else if (a === '--jobs') { jobs = num(a, /^\d+$/.test(v ?? '') ? v : undefined, 1, 64); i++ }
    else if (a === '--cache-dir') cacheDir = resolve(value())
    else if (a === '--no-cache') cacheDir = null
    else if (a === '--shard') {
      shard = parseShard(value())
      if (shard === null) throw new UsageError('--shard takes i/n with 1 <= i <= n <= 64')
    }
    else throw new UsageError(`unknown argument ${a}`)
  }
  if ((base === null) === (diffFile === null)) throw new UsageError('give exactly one of --base REF or --diff-file FILE')
  if (mergeBase && base === null) throw new UsageError('--merge-base needs --base')
  if (testCmd !== null && testCmd.length === 0) throw new UsageError('--test-cmd is empty')
  if (direct && allTests) throw new UsageError('--direct and --all-tests are mutually exclusive')
  return { repo, base, diffFile, mergeBase, threshold, timeoutMs, maxMutants, testCmd, allTests, direct, linkNodeModules, json, jobs, cacheDir, shard,
    ...(workerSchemata && { workerSchemata }) }
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))
export async function main(argv: readonly string[], io: CliIo = realIo, env: NodeJS.ProcessEnv = process.env,
  group?: typeof runGroup): Promise<number> {
  let opts
  try { opts = { ...parseArgs(argv), ...(group && { group }) } } catch (e) { io.err(`${message(e)}\n${USAGE}`); return 2 }
  let report: Report
  try { report = await measure(opts, env) } catch (e) { io.err(`diff-mutants: ${message(e)}`); return 2 }
  if (opts.json) io.out(JSON.stringify(report, null, 2))
  else for (const l of formatReport(report)) io.out(l)
  return report.ok ? 0 : 1
}

