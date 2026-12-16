// Mutate one executable change per line in a disposable tree. The unmutated baseline must pass.
// Missing coverage and lines without a valid mutation stay in the denominator as survivors.
// Default to transitive tests. The PR's --direct score requires a kill by a direct consumer in the standard suite.
// --all-tests includes the separate product integration suites and requires their external fixtures.
// --jobs N clones trees; a mutant stops at its first red test file; --cache-dir replays exact-key verdicts.
// bin/siso-diff-mutants.ts is the CLI.
import { DEFAULT_GLOBS, discover, loadMemory } from '../testloop/index.ts'
import { mapBounded } from '../contract/contract.api.ts'
import { buildSchemataPatch, canUseSchemata, fastClone, schemataEnv, writeMutatedFile } from '../truth/index.ts'
import { stickyKiller } from './sticky-killer.ts'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { stripTypeScriptTypes } from 'node:module'
import { checkoutTree, gitRead, importClosures, isSourceTs, moduleInfo, revParseCommit, safeRepoPath, stripCode, TEST_FILE, walkTs } from '../host/index.ts'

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
  const warn = Object.getOwnPropertyDescriptor(process, 'emitWarning')
  process.emitWarning = (): void => {} // stripTypeScriptTypes is "experimental": no warning on stderr
  try { return stripTypeScriptTypes(source).split('\n').map((l) => l.trim().replace(/\s+/g, ' ')).join('\n') } catch { return null } finally {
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
 *  added line that itself starts with "++ " is never mistaken for a file header. Deleted files are skipped. */
export function changedLines(diff: string): DiffLine[] {
  const out: DiffLine[] = []
  let file: string | null = null, line = 0, oldLeft = 0, newLeft = 0
  for (const raw of diff.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      if (raw.startsWith('\\')) continue // "\ No newline at end of file"
      const c = raw[0] ?? ' '
      if (c === '+') { if (file !== null) out.push({ file, line, text: raw.slice(1) }); line++; newLeft-- }
      else if (c === '-') oldLeft--
      else { line++; oldLeft--; newLeft-- }
      continue
    }
    if (raw.startsWith('diff --git ')) { file = null; continue }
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

export interface PlannedMutant {
  readonly id: string; readonly file: string; readonly line: number; readonly operator: string
  readonly original: string; readonly mutated: string
}
export interface Plan {
  readonly mutants: readonly PlannedMutant[]
  readonly suppressed: Readonly<Record<string, number>>
  readonly changedTsLines: number; readonly testLines: number; readonly otherLines: number
  readonly noOperator: number; readonly deleted: number; readonly capped: number
  readonly stale: readonly DiffLine[]; readonly unsafe: readonly string[]
}

const sha = (b: string | Buffer): string => createHash('sha256').update(b).digest('hex'), sha8 = (s: string): string => sha(s).slice(0, 8)

/** One mutant per non-arid changed line of a non-test .ts file, read from `read` (the tree being measured). */
export function planMutants(lines: readonly DiffLine[], read: (file: string) => string | null,
  opts: { readonly maxMutants?: number; readonly rules?: readonly AridRule[] } = {}): Plan {
  const rules = opts.rules ?? ARID_RULES, max = opts.maxMutants ?? 200, suppressed: Record<string, number> = {}, mutants: PlannedMutant[] = []
  const stale: DiffLine[] = [], unsafe = new Set<string>()
  const files = new Map<string, { lines: string[]; code: string[]; runtime: string | null } | null>()
  let changedTsLines = 0, testLines = 0, otherLines = 0, noOperator = 0, deleted = 0, capped = 0
  for (const l of lines) {
    if (!safeRepoPath(l.file)) { unsafe.add(l.file); continue }
    if (!isSourceTs(l.file)) { otherLines++; continue }
    if (TEST_FILE.test(l.file)) { testLines++; continue }
    changedTsLines++
    const rule = rules.find((r) => r.re.test(l.text))?.id
    if (rule !== undefined) { suppressed[rule] = (suppressed[rule] ?? 0) + 1; continue }
    if (!files.has(l.file)) {
      const src = read(l.file)
      files.set(l.file, src === null ? null : { lines: src.split('\n'), code: stripCode(src).split('\n'), runtime: runtimeOf(src) })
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
    if (hit === null && judged && runs('')) { hit = { op: DELETE_LINE, mutated: '' }; deleted++ }
    if (hit === null && erased) { suppressed['type-only'] = (suppressed['type-only'] ?? 0) + 1; continue }
    if (hit === null && DECLARATION_HEAD.test(code)) { suppressed['declaration-head'] = (suppressed['declaration-head'] ?? 0) + 1; continue }
    if (mutants.length >= max) { capped++; continue }
    if (hit === null) noOperator++
    const op = hit?.op ?? 'none'
    mutants.push({ id: `M-${sha8(`${l.file}:${l.line}:${op}`)}`, file: l.file, line: l.line, operator: op, original: l.text, mutated: hit?.mutated ?? l.text })
  }
  return { mutants, suppressed, changedTsLines, testLines, otherLines, noOperator, deleted, capped, stale, unsafe: [...unsafe] }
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
}

const FAST_KILL_RE = /AssertionError|ERR_ASSERTION|^\s*not ok \d+ - /m

/** Run argv as its own process group; the whole group is SIGKILLed on timeout, fail-fast kill, or leader exit. */
export function runGroup(argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, stopOnFail = false): Promise<RunResult> {
  return new Promise((done) => {
    const started = performance.now(), [cmd = '', ...args] = argv
    let tail = '', failure = '', timedOut = false, killedEarly = false, settled = false
    const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const killGroup = (): void => {
      if (child.pid === undefined) return
      try { process.kill(-child.pid, 'SIGKILL') } catch (e) { // ESRCH: the group is already gone
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') tail = `${tail}\n[kill of group ${child.pid} failed: ${String(e)}]`
      }
    }
    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      killGroup()
      done({ code: killedEarly ? 1 : code, timedOut, ms: Math.round(performance.now() - started), tail, ...(failure ? { failure } : {}) })
    }
    const keep = (b: Buffer): void => {
      const text = `${tail}${b.toString('utf8')}`
      failure ||= /^\s*not ok \d+ - (.+)$/m.exec(text)?.[1] ?? ''
      tail = text.slice(-4000)
      if (stopOnFail && !killedEarly && (failure || FAST_KILL_RE.test(tail))) { killedEarly = true; killGroup() }
    }
    child.stdout.on('data', keep); child.stderr.on('data', keep)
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
}

export type MutantStatus = 'killed' | 'timeout' | 'infra' | 'survived' | 'no-coverage' | 'no-operator'
export function mutationVerdict(r: Pick<RunResult, 'code' | 'timedOut'>): 'timeout' | 'infra' | 'killed' | 'survived' {
  if (r.timedOut || r.code === 124) return 'timeout'
  if (r.code === null || r.code === 126 || r.code === 127 || r.code >= 128) return 'infra'
  return r.code === 0 ? 'survived' : 'killed'
}
export interface MutantResult extends PlannedMutant { readonly status: MutantStatus; readonly tests: readonly string[]; readonly ms: number }
export interface Report {
  readonly schema: 'siso.diff-mutants/1'; readonly mode: 'base' | 'diff-file'; readonly base: string | null; readonly head: string
  readonly threshold: number; readonly score: number | null; readonly counts: Readonly<Record<MutantStatus, number>>
  readonly plan: Omit<Plan, 'mutants' | 'stale'> & { readonly stale: number }
  readonly baseline: { readonly tests: readonly string[]; readonly ms: number } | null; readonly mutants: readonly MutantResult[]; readonly ok: boolean
}

export class UsageError extends Error {}
/** Slow is not red: the baseline gets a generous limit; a mutant --timeout-ms plus 3x baseline, as Stryker (exported as SISO_DIFF_MUTANT_TIMEOUT_MS). */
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

/** Test files run one at a time, the file's own test first; the first red one kills the mutant. */
async function runMutant(m: PlannedMutant, ws: string, tests: readonly string[], o: Options, env: NodeJS.ProcessEnv, timeoutMs: number,
  cached: string | null, timings: ReadonlyMap<string, number>, useSchemata: boolean, sticky: ReturnType<typeof stickyKiller>): Promise<MutantResult> {
  if (m.operator === 'none') return { ...m, status: 'no-operator', tests, ms: 0 }
  if (tests.length === 0) return { ...m, status: 'no-coverage', tests, ms: 0 }
  const abs = insideWorkspace(ws, m.file), original = readFileSync(abs, 'utf8'), lines = original.split('\n')
  lines[m.line - 1] = m.mutated
  const hit = cached !== null && existsSync(cached) ? /^(killed|survived)\n$/.exec(readFileSync(cached, 'utf8')) : null
  if (hit) return { ...m, status: hit[1] as MutantStatus, tests, ms: 0 }
  const own = m.file.replace(/\.ts$/, '.test.ts')
  const order = tests.toSorted((a, b) => Number(b === own) - Number(a === own) || (timings.get(a) ?? 99_999) - (timings.get(b) ?? 99_999))
  const mutatedSrc = lines.join('\n')
  const run = async (active: NodeJS.ProcessEnv, i = 0, ms = 0): Promise<{ status: MutantStatus; ms: number }> => {
    const t = order[i]
    if (t === undefined) return { status: 'survived', ms }
    const r = o.testCmd === null
      ? await sticky(m.file, t, (args) => runGroup(testArgv(null, args), ws, active, timeoutMs, true))
      : await runGroup(testArgv(o.testCmd, [t]), ws, active, timeoutMs)
    const status = mutationVerdict(r)
    return status !== 'survived' ? { status, ms: ms + r.ms } : run(active, i + 1, ms + r.ms)
  }
  const active = { ...env, SISO_DIFF_MUTANT: m.id, SISO_DIFF_MUTANT_TIMEOUT_MS: String(timeoutMs) }
  if (useSchemata) {
    const pDir = mkdtempSync(join(tmpdir(), 'siso-dm-sch-')), pFile = join(pDir, 'p.json'), hitFile = join(pDir, 'hit')
    writeFileSync(pFile, JSON.stringify(buildSchemataPatch(abs, mutatedSrc, hitFile)))
    try {
      const { status, ms } = await run(schemataEnv(active, pFile))
      if (status !== 'survived' || existsSync(hitFile)) {
        if (cached !== null && (status === 'killed' || status === 'survived')) writeFileSync(cached, `${status}\n`)
        return { ...m, status, tests, ms }
      }
    } finally { rmSync(pDir, { recursive: true, force: true }) }
  }
  writeMutatedFile(abs, mutatedSrc)
  try {
    const { status, ms } = await run(active)
    if (cached !== null && (status === 'killed' || status === 'survived')) writeFileSync(cached, `${status}\n`)
    return { ...m, status, tests, ms }
  } finally {
    writeMutatedFile(abs, original)
  }
}

/** What one test file reaches: its import closure, plus every source file it names by path and what that one imports. */
export function coverage(test: string, files: readonly string[], texts: ReadonlyMap<string, string>,
  closures: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
  const out = new Set(closures.get(test) ?? []), text = texts.get(test) ?? '', src = files.filter((x) => !TEST_FILE.test(x))
  for (const f of src) {
    if (out.has(f)) continue
    const name = f.split('/').at(-1) ?? f, uniq = src.filter((x) => x === name || x.endsWith(`/${name}`)).length === 1
    const hit = text.includes(f) || (uniq && new RegExp(`['"\`/]${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]`).test(text))
    if (hit) for (const g of closures.get(f) ?? [f]) out.add(g)
  }
  return out
}

/** Trees when --jobs is not given: SISO_MUTANT_JOBS, else cpus - 1 from 2 (a 2-core runner still runs two) to 6; a custom
 *  --test-cmd gets 1 (it may share state outside the tree). */
export const defaultJobs = (env: NodeJS.ProcessEnv, testCmd: readonly string[] | null, cpus = availableParallelism()): number =>
  Number(/^[1-9]\d?$/.exec(env['SISO_MUTANT_JOBS'] ?? '')?.[0]) || (testCmd === null ? Math.min(Math.max(2, cpus - 1), 6) : 1)

/** Measure the change. Throws UsageError for anything that must not be half-measured (exit 2). */
export async function measure(o: Options, env: NodeJS.ProcessEnv = process.env): Promise<Report> {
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
    const d = gitRead(repo, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--unified=0', '--diff-filter=AMR', '--src-prefix=a/',
      '--dst-prefix=b/', base, h, '--'])
    if (d.status !== 0) throw new UsageError(`git diff failed: ${d.err.trim().slice(0, 300)}`)
    diff = d.out.toString('utf8')
  }
  const ws = mkdtempSync(join(tmpdir(), 'siso-diff-mutants-')), trees = [ws]
  try {
    if (o.diffFile === null) {
      if (checkoutTree(repo, head, ws) === null) throw new UsageError(`could not read the tree of ${head}`)
    } else copyWorkingTree(repo, ws)
    gitRead(ws, ['init', '-q']); writeFileSync(join(ws, '.git', 'info', 'exclude'), 'node_modules\n.out\n')
    const gitId = ['-c', 'user.name=siso', '-c', 'user.email=siso@example.invalid', '-c', 'commit.gpgsign=false']
    gitRead(ws, [...gitId, 'add', '-A']); gitRead(ws, [...gitId, 'commit', '-qm', 'baseline'])
    if (o.linkNodeModules && existsSync(join(repo, 'node_modules'))) symlinkSync(join(repo, 'node_modules'), join(ws, 'node_modules'), 'dir')
    const plan = planMutants(changedLines(diff), (f) => {
      const abs = join(ws, f)
      return existsSync(abs) && lstatSync(abs).isFile() ? readFileSync(abs, 'utf8') : null
    }, { maxMutants: o.maxMutants })
    if (plan.unsafe.length > 0) throw new UsageError(`the diff names paths outside the tree: ${plan.unsafe.slice(0, 3).join(', ')}`)
    const firstStale = plan.stale[0]
    if (firstStale !== undefined) {
      throw new UsageError(`the diff does not describe this tree: ${plan.stale.length} changed line(s) differ, first ${firstStale.file}:${firstStale.line}`)
    }
    // walkTs skips dot directories; a mutated file in one (.agents/hooks) still needs the tests that import it
    const files = [...new Set([...walkTs(ws), ...plan.mutants.map((m) => m.file)])].toSorted(), set = new Set(files)
    const texts = new Map(files.map((f) => [f, readFileSync(join(ws, f), 'utf8')])), info = new Map(files.map(f => [f, moduleInfo(f, texts.get(f) ?? '', set)]))
    const closures = o.direct && !o.cacheDir ? new Map<string, Set<string>>() : importClosures(info)
    const allTests = files.filter((f) => TEST_FILE.test(f)), tests = o.direct ? discover(ws, DEFAULT_GLOBS) : allTests
    const reach = new Map(tests.map(t => [t, o.direct
      ? new Set(files.filter(f => info.get(t)?.imports.some(i => i.target === f) || texts.get(t)?.includes(f)))
      : coverage(t, files, texts, closures)]))
    const testsFor = (file: string): string[] => o.allTests ? allTests : tests.filter(t => reach.get(t)?.has(file))
    const childEnv: NodeJS.ProcessEnv = { ...env }
    delete childEnv['NODE_TEST_CONTEXT'] // a parent `node --test` must not capture the runs below
    const jobs = o.jobs ?? defaultJobs(env, o.testCmd)
    const env1 = Object.entries(childEnv).filter(([k]) => /^(?:SISO_|NODE_|TZ$)/.test(k)).map(String).toSorted()
    const salt = o.cacheDir ? sha(JSON.stringify(['verdict-v2', process.version, process.arch, o.testCmd, o.timeoutMs, o.linkNodeModules, env1,
      walkAll(ws).filter((f) => !f.endsWith('.ts') && lstatSync(join(ws, f)).isFile()).map((f) => [f, sha(readFileSync(join(ws, f)))])])) : ''
    const reached = new Map<string, string[]>(), reachKey = (t: string): string[] => reached.get(t) ?? reached.set(t, [...coverage(t, files,
      texts, closures).add(t)].toSorted().flatMap((f) => [f, sha(texts.get(f) ?? '')])).get(t) ?? []
    if (o.cacheDir) mkdirSync(o.cacheDir, { recursive: true })
    const keyOf = (m: PlannedMutant): string | null => (o.cacheDir
      ? join(o.cacheDir, sha(JSON.stringify([salt, m, sha(texts.get(m.file) ?? ''), testsFor(m.file).map(reachKey)]))) : null)
    const uncached = plan.mutants.filter((m) => {
      if (m.operator === 'none') return false
      const k = keyOf(m)
      return k === null || !existsSync(k)
    })
    const needed = [...new Set(uncached.flatMap((m) => testsFor(m.file)))].toSorted()
    let baseline: Report['baseline'] = null, timeoutMs = o.timeoutMs ?? 60_000
    if (needed.length > 0) {
      const b = await runGroup(testArgv(o.testCmd, needed), ws, { ...childEnv, SISO_DIFF_MUTANT: 'baseline' }, Math.max(o.timeoutMs ?? 0, BASELINE_TIMEOUT_MS))
      if (b.timedOut || b.code !== 0) {
        throw new UsageError(`baseline is red (${b.timedOut ? 'timed out' : `exit ${b.code ?? 'signal'}`}) for ${needed.join(' ')}: `
          + `fix the tests before measuring mutants\n${b.failure ?? ''}\n${b.tail.trim().split('\n').slice(-12).join('\n')}`)
      }
      baseline = { tests: needed, ms: b.ms }
      timeoutMs = (o.timeoutMs ?? 10_000) + b.ms * (o.timeoutMs === null ? 5 : 3) // a constant floor plus load-scaled headroom
    }
    const timings = loadMemory(join(repo, '.out', 'test-cache')).timings
    const runnableUncached = uncached.filter((m) => testsFor(m.file).length > 0)
    for (const m of runnableUncached) insideWorkspace(ws, m.file)
    const pureSet = new Set(o.testCmd === null
      ? runnableUncached.filter((m) => testsFor(m.file).every((t) => canUseSchemata(ws, m.file, `node --test ${t}`))).map((m) => m.id)
      : [])
    // Keep ws pristine for isolated baseline probes, including during physical fallback from schemata.
    const sticky = stickyKiller((args) => runGroup(testArgv(null, args), ws, { ...childEnv, SISO_DIFF_MUTANT: 'baseline' }, timeoutMs))
    const reuseWs = o.testCmd !== null
    const cloneCount = Math.max(0, Math.min(jobs, runnableUncached.length) - Number(reuseWs))
    const extras = await mapBounded(Array.from({ length: cloneCount }, (_, i) => i), Math.max(jobs, 1), async () => {
      const dst = mkdtempSync(join(tmpdir(), 'siso-diff-mutants-'))
      await fastClone(ws, dst, { hardlink: true })
      return dst
    })
    trees.push(...extras)
    const free = reuseWs ? [...trees] : [...extras]
    const results = await mapBounded(plan.mutants, Math.max(jobs, 1), async (m) => {
      const tree = free.pop() ?? ws
      try {
        return await runMutant(m, tree, testsFor(m.file), o, childEnv, timeoutMs, keyOf(m), timings, pureSet.has(m.id), sticky)
      } finally { if (tree !== ws || reuseWs) free.push(tree) }
    })
    const counts: Record<MutantStatus, number> = { killed: 0, timeout: 0, infra: 0, survived: 0, 'no-coverage': 0, 'no-operator': 0 }
    for (const r of results) counts[r.status]++
    const score = results.length === 0 ? null : Math.round((counts.killed / results.length) * 1000) / 10
    const { mutants: _planned, stale, ...rest } = plan
    return {
      schema: 'siso.diff-mutants/1', mode: o.diffFile === null ? 'base' : 'diff-file', base, head, threshold: o.threshold, score, counts,
      plan: { ...rest, stale: stale.length }, baseline, mutants: results, ok: score === null || score >= o.threshold,
    }
  } finally {
    for (const t of trees) rmSync(t, { recursive: true, force: true })
  }
}

// --- CLI
export function formatReport(r: Report): string[] {
  const p = r.plan
  const arid = Object.entries(p.suppressed).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'
  const where = r.mode === 'base' ? `${(r.base ?? '').slice(0, 12)}..${r.head.slice(0, 12)}` : 'diff file on the working tree'
  const out = [
    `diff-mutants ${where}: ${p.changedTsLines} changed .ts line(s), ${r.mutants.length} mutant(s); arid: ${arid}; no operator: ${p.noOperator}; `
      + `deleted: ${p.deleted}; test-file lines: ${p.testLines}; other files: ${p.otherLines}`
      + (p.capped > 0 ? `; CAPPED: ${p.capped} line(s) not measured` : ''),
  ]
  if (r.baseline !== null) out.push(`baseline: ${r.baseline.tests.length} test file(s) green in ${r.baseline.ms} ms`)
  for (const m of r.mutants) {
    const label = m.status === 'no-coverage' ? 'NO-COVER' : m.status === 'no-operator' ? 'NO-OP' : m.status.toUpperCase()
    const detail = m.status === 'no-coverage' ? `no test file imports ${m.file}`
      : m.status === 'no-operator' ? 'no operator breaks this line and deleting it does not parse' : `tests: ${m.tests.join(' ')} (${m.ms} ms)`
    out.push(`  ${label.padEnd(9)} ${m.file}:${m.line}  ${m.operator}  \`${m.original.trim()}\` -> \`${m.mutated.trim()}\`  ${detail}`)
  }
  const killed = r.counts.killed
  if (r.score === null) out.push('score: nothing to mutate in this change (every changed line is arid, a test, or has no operator)')
  else {
    out.push(`score: ${r.score.toFixed(1)}% (${killed} of ${r.mutants.length} killed) ${r.ok ? 'meets' : 'is below'} the ${r.threshold}% threshold`
      + (r.ok ? '' : ': inspect survivors, missing coverage and execution failures'))
  }
  return out
}

export interface CliIo { out(s: string): void; err(s: string): void }
const realIo: CliIo = { out: (s) => { process.stdout.write(`${s}\n`) }, err: (s) => { process.stderr.write(`${s}\n`) } }
const USAGE = `usage: siso-diff-mutants.ts (--base REF [--merge-base] | --diff-file FILE) [--repo DIR] [--threshold PCT]
       [--timeout-ms N] [--max-mutants N] [--test-cmd "CMD {tests}"] [--all-tests | --direct] [--no-node-modules] [--json]
       [--jobs N] [--cache-dir DIR | --no-cache]`

export function parseArgs(argv: readonly string[]): Options & { readonly json: boolean } {
  let repo = '.', base: string | null = null, diffFile: string | null = null, mergeBase = false, threshold = 80
  let timeoutMs: number | null = null, maxMutants = 200, testCmd: string[] | null = null, allTests = false, linkNodeModules = true, json = false
  let direct = false, jobs: number | null = null, cacheDir: string | null = null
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
    else if (a === '--no-node-modules') linkNodeModules = false
    else if (a === '--json') json = true
    else if (a === '--jobs') { jobs = num(a, /^\d+$/.test(v ?? '') ? v : undefined, 1, 64); i++ }
    else if (a === '--cache-dir') cacheDir = resolve(value())
    else if (a === '--no-cache') cacheDir = null
    else throw new UsageError(`unknown argument ${a}`)
  }
  if ((base === null) === (diffFile === null)) throw new UsageError('give exactly one of --base REF or --diff-file FILE')
  if (mergeBase && base === null) throw new UsageError('--merge-base needs --base')
  if (testCmd !== null && testCmd.length === 0) throw new UsageError('--test-cmd is empty')
  if (direct && allTests) throw new UsageError('--direct and --all-tests are mutually exclusive')
  return { repo, base, diffFile, mergeBase, threshold, timeoutMs, maxMutants, testCmd, allTests, direct, linkNodeModules, json, jobs, cacheDir }
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))
export async function main(argv: readonly string[], io: CliIo = realIo, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let opts
  try { opts = parseArgs(argv) } catch (e) { io.err(`${message(e)}\n${USAGE}`); return 2 }
  let report: Report
  try { report = await measure(opts, env) } catch (e) { io.err(`diff-mutants: ${message(e)}`); return 2 }
  if (opts.json) io.out(JSON.stringify(report, null, 2))
  else for (const l of formatReport(report)) io.out(l)
  return report.ok ? 0 : 1
}

