// typeaware-and-deadcode: strict lint wrappers that never report green for a check they did not run.
//   oxlint    the strict config below (or --config). Type-aware rules (typescript/no-floating-promises,
//             no-misused-promises, ...) need oxlint-tsgolint; without it oxlint applies the rest and says nothing about
//             them. So `--type-aware require` (the default) fails closed (exit 1) when tsgolint is MISSING, `auto` is exit 2
//             then (the type-aware rules did NOT run), and oxlint's own "Failed to find type-aware linter" or any error or
//             panic line on stderr is exit 2, never a pass. Only an explicit `--type-aware off` lints without them.
//   floating  zero-dep floating-promise floor: a call to a function this module declares async (or as returning a
//             Promise) standing as its own statement, not awaited, returned, voided, assigned, passed on or chained
//             into .then/.catch/.finally. Module-local and syntactic: typescript/no-floating-promises is the full check.
//   deadcode  knip --strict when installed (`--require-knip` fails closed without it), else a zero-dep export-usage
//             graph from the entries (tests, bin/, package.json bin/main/exports/module, --entry): unused exports of
//             reachable modules, and files no entry reaches. `--production`: knip --production over the knip.json
//             entries marked `!` (no such pattern is exit 2: production mode would check nothing): dead production islands.
//   rule-tests every ast-grep rule (each sgconfig's ruleDirs) has a rule test (its testConfigs) with >= 1 valid and
//             >= 1 invalid case; 0 rules is exit 2.
//   squawk    squawk when installed (`--require-squawk` fails closed without it), plus zero-dep migration rules that
//             always run: require-lock-timeout, require-concurrent-index, constraint-missing-not-valid,
//             adding-not-null-without-default, concurrent-index-in-transaction.
// Exit: 0 clean, 1 findings (or a required tool MISSING), 2 usage or a tool that is there but does not run.
import { spawnSync } from 'node:child_process'
import { existsSync, globSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isRecord, parseStrictJson } from '../contract/contract.api.ts'
import { findOnPath, lineAt, moduleInfo, probeTool, stripCode, TEST_FILE, walkTs } from '../host/index.ts'

export interface Finding { readonly tool: string; readonly rule: string; readonly file: string; readonly line: number; readonly message: string }
export interface LintResult { readonly tool: string; readonly ran: boolean; readonly findings: readonly Finding[]; readonly notes: readonly string[]; readonly exit: 0 | 1 | 2 }
const result = (tool: string, ran: boolean, findings: readonly Finding[], notes: readonly string[], broken = false): LintResult =>
  ({ tool, ran, findings, notes, exit: broken ? 2 : findings.length > 0 ? 1 : 0 })

// ------------------------------------------------------------------------------------------------------ oxlint
export const TYPE_AWARE_RULES = [
  'typescript/no-floating-promises', 'typescript/no-misused-promises', 'typescript/await-thenable', 'typescript/no-unsafe-argument',
  'typescript/no-unsafe-assignment', 'typescript/no-unsafe-return', 'typescript/require-await', 'typescript/restrict-template-expressions',
] as const
export const STRICT_CONFIG = {
  plugins: ['typescript', 'unicorn', 'oxc', 'import', 'promise', 'node'],
  categories: { correctness: 'error', suspicious: 'error', perf: 'error' },
  rules: {
    'typescript/no-explicit-any': 'error', 'typescript/no-non-null-assertion': 'error', 'typescript/consistent-type-imports': 'error',
    'typescript/ban-ts-comment': ['error', { 'ts-expect-error': true, 'ts-ignore': true, 'ts-nocheck': true, 'ts-check': false }],
    'no-console': 'error', 'no-empty': 'error', 'no-eval': 'error', eqeqeq: 'error', 'no-var': 'error', 'prefer-const': 'error',
    'promise/catch-or-return': 'error', 'import/no-cycle': 'error', 'unicorn/prefer-node-protocol': 'error',
    ...Object.fromEntries(TYPE_AWARE_RULES.map((r) => [r, 'error'])),
  },
} as const

const fromRootOrPath = (root: string, bin: string, env: NodeJS.ProcessEnv, override: string | undefined): string | null => {
  if (override !== undefined && override !== '') return findOnPath(resolve(override))
  return findOnPath(join(resolve(root), 'node_modules', '.bin', bin)) ?? findOnPath(bin, env['PATH'] ?? '')
}
/** The type-aware backend oxlint would use: $OXLINT_TSGOLINT_PATH, <root>/node_modules/.bin/tsgolint, then PATH. */
export const findTsgolint = (root: string, env: NodeJS.ProcessEnv = process.env): string | null => fromRootOrPath(root, 'tsgolint', env, env['OXLINT_TSGOLINT_PATH'])
/** oxlint itself: $OXLINT, <root>/node_modules/.bin/oxlint, then PATH. */
export const findOxlint = (root: string, env: NodeJS.ProcessEnv = process.env): string | null => fromRootOrPath(root, 'oxlint', env, env['OXLINT'])

export interface OxlintOptions { readonly root: string; readonly paths: readonly string[]; readonly config?: string; readonly typeAware: 'auto' | 'require' | 'off'; readonly env?: NodeJS.ProcessEnv }

/** oxlint's `-f json` diagnostics as findings; null when the output is not oxlint's JSON report. */
export function parseOxlintJson(stdout: string): { findings: Finding[]; files: number | null } | null {
  const json = parseStrictJson(stdout, { maxBytes: 64 << 20 })
  if (!json.ok || !isRecord(json.value) || !Array.isArray(json.value['diagnostics'])) return null
  const findings: Finding[] = []
  for (const d of json.value['diagnostics']) {
    if (!isRecord(d)) continue
    const labels = Array.isArray(d['labels']) ? d['labels'] : []
    const first: unknown = labels[0]
    const span = isRecord(first) && isRecord(first['span']) ? first['span'] : {}
    const code = typeof d['code'] === 'string' ? d['code'] : 'unknown'
    findings.push({
      tool: 'oxlint', rule: code.replace(/^([\w-]+)\((.+)\)$/, '$1/$2'), file: typeof d['filename'] === 'string' ? d['filename'] : '?',
      line: typeof span['line'] === 'number' ? span['line'] : 0, message: typeof d['message'] === 'string' ? d['message'] : '',
    })
  }
  const files = json.value['number_of_files']
  return { findings, files: typeof files === 'number' ? files : null }
}

export function runOxlint(o: OxlintOptions): LintResult {
  const env = o.env ?? process.env
  const bin = findOxlint(o.root, env)
  if (bin === null) return result('oxlint', false, [], ['oxlint is MISSING: add it as a devDependency or set OXLINT='], true)
  const tsgolint = o.typeAware === 'off' ? null : findTsgolint(o.root, env)
  if (o.typeAware === 'require' && tsgolint === null) {
    return result('oxlint', false, [{
      tool: 'oxlint', rule: 'type-aware-required', file: '.', line: 0,
      message: `type-aware linting is required but oxlint-tsgolint is MISSING, so ${TYPE_AWARE_RULES.length} rules (${TYPE_AWARE_RULES.slice(0, 2).join(', ')}, ...) would silently not run`,
    }], [])
  }
  const notes: string[] = []
  if (o.typeAware === 'auto' && tsgolint === null) {
    return result('oxlint', false, [], [`type-aware rules did NOT run (oxlint-tsgolint MISSING): ${TYPE_AWARE_RULES.join(', ')}`], true)
  }
  if (o.typeAware === 'off') notes.push('type-aware rules switched off (--type-aware off)')
  let tmp: string | null = null
  let config = o.config
  if (config === undefined) {
    tmp = mkdtempSync(join(tmpdir(), 'siso-oxlint-'))
    config = join(tmp, 'oxlint.json')
    writeFileSync(config, JSON.stringify(STRICT_CONFIG))
  }
  try {
    const args = ['-c', config, '--deny-warnings', '-f', 'json', ...(tsgolint === null ? [] : ['--type-aware']), ...(o.paths.length > 0 ? o.paths : ['.'])]
    const childEnv = tsgolint === null ? env : { ...env, OXLINT_TSGOLINT_PATH: tsgolint }
    const r = spawnSync(bin, args, { cwd: o.root, encoding: 'utf8', maxBuffer: 64 << 20, env: childEnv, timeout: 600_000 })
    const said = `${r.stderr ?? ''}${r.stdout ?? ''}`
    if (/Failed to find type-aware linter|OXLINT_TSGOLINT_PATH points to/.test(said)) {
      const first = said.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? ''
      return result('oxlint', false, [], [...notes, `type-aware backend is BROKEN: ${first.slice(0, 300)}`], true)
    }
    const parsed = parseOxlintJson(r.stdout ?? '')
    if (parsed === null) return result('oxlint', false, [], [...notes, `oxlint did not run (exit ${r.status ?? 'signal'}): ${(r.stderr || r.error?.message || '').trim().slice(0, 300)}`], true)
    if (parsed.findings.length === 0 && r.status !== 0) return result('oxlint', false, [], [...notes, `oxlint exited ${r.status ?? 'by signal'} with no diagnostics: ${(r.stderr ?? '').trim().slice(0, 300)}`], true)
    const errLine = (r.stderr ?? '').split('\n').map((l) => l.trim()).find((l) => /^(?:error|fatal)\b|panicked/i.test(l))
    const untrusted = `oxlint printed an error, so its report is not trusted: ${errLine?.slice(0, 300) ?? ''}`
    if (errLine !== undefined) return result('oxlint', false, [], [...notes, untrusted], true)
    // Every path ignored or mistyped: oxlint exits 0 having read nothing, which is not a pass.
    const nothing = `oxlint read 0 files from ${o.paths.join(' ') || '.'}: nothing was checked`
    if (parsed.files === 0) return result('oxlint', false, [], [...notes, nothing], true)
    return result('oxlint', true, parsed.findings, [...notes, `oxlint ${tsgolint === null ? 'syntactic-only' : 'type-aware'} run over ${parsed.files ?? '?'} files`])
  } finally {
    if (tmp !== null) rmSync(tmp, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------------------------- floating
const ID = '[A-Za-z_$][\\w$]*'
const MODS = '(?:(?:public|private|protected|static|override|readonly)\\s+)*'
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'await', 'void', 'yield', 'throw', 'typeof', 'new', 'delete', 'case', 'in', 'of', 'instanceof', 'async', 'get', 'set', 'constructor'])
/** A word before the call that makes it an operand, not a statement (or a declaration, not a call). */
const CONSUMING = new Set(['return', 'await', 'void', 'yield', 'throw', 'typeof', 'new', 'delete', 'case', 'in', 'of', 'instanceof', 'function', 'async', 'get', 'set', 'static'])

/** Functions and methods this module declares async or as returning a Promise. */
export function asyncNames(code: string): Set<string> {
  const names = new Set<string>()
  const pats = [
    new RegExp(`\\basync\\s+function\\s*\\*?\\s*(${ID})`, 'g'),
    new RegExp(`\\b(?:const|let|var)\\s+(${ID})\\s*(?::[^=;]+)?=\\s*async\\b`, 'g'),
    new RegExp(`\\bfunction\\s*\\*?\\s*(${ID})\\s*(?:<[^>]*>)?\\s*\\([^)]*\\)\\s*:\\s*Promise\\s*<`, 'g'),
    new RegExp(`\\b(?:const|let|var)\\s+(${ID})\\s*=\\s*(?:<[^>]*>)?\\s*\\([^)]*\\)\\s*:\\s*Promise\\s*<`, 'g'),
    new RegExp(`^\\s*${MODS}async\\s+(${ID})\\s*(?:<[^>]*>)?\\(`, 'gm'),
    new RegExp(`^\\s*${MODS}(${ID})\\s*(?:<[^>]*>)?\\([^)]*\\)\\s*:\\s*Promise\\s*<`, 'gm'),
  ]
  for (const re of pats) for (const m of code.matchAll(re)) if (m[1] !== undefined && !KEYWORDS.has(m[1])) names.add(m[1])
  return names
}

function closeParen(code: string, open: number): number {
  let depth = 0
  for (let i = open; i < code.length; i++) {
    if (code[i] === '(') depth++
    else if (code[i] === ')') { depth--; if (depth === 0) return i }
  }
  return -1
}

/** Bare-statement calls to this module's async functions (see the header for what counts as handled). */
export function floatingPromises(src: string, file: string): Finding[] {
  const code = stripCode(src)
  const names = asyncNames(code)
  if (names.size === 0) return []
  const alt = [...names].map((n) => n.replace(/\$/g, '\\$')).join('|')
  const out: Finding[] = []
  for (const m of code.matchAll(new RegExp(`(?<![\\w$.])((?:this\\s*\\.\\s*)?(?:${alt}))\\s*(?:<[^>()]*>)?\\s*\\(`, 'g'))) {
    const before = code.slice(0, m.index).trimEnd()
    const prev = before.at(-1) ?? ';'
    if ('=([,?:+-*/%&|!<>~^.'.includes(prev)) continue // an operand, an argument, an element or a member of something else
    const word = /([A-Za-z_$][\w$]*)$/.exec(before)?.[1]
    if (word !== undefined && CONSUMING.has(word)) continue
    const close = closeParen(code, m.index + m[0].length - 1)
    if (close < 0) continue
    const after = code.slice(close + 1).trimStart()
    if (/^[{:]/.test(after)) continue // a method or function declaration, not a call
    if (/^\??\.\s*(?:then|catch|finally)\b/.test(after)) continue
    out.push({ tool: 'floating', rule: 'no-floating-promises', file, line: lineAt(code, m.index), message: `${(m[1] ?? '').replace(/\s+/g, '')}() returns a Promise that nothing awaits, returns or handles` })
  }
  return out
}

export function runFloating(root: string, paths: readonly string[] = []): LintResult {
  const files = paths.length > 0 ? paths.map((p) => relative(root, resolve(root, p)).split('\\').join('/')) : walkTs(root)
  const findings = files.flatMap((f) => floatingPromises(readFileSync(join(root, f), 'utf8'), f))
  return result('floating', true, findings, [`zero-dep floating-promise floor over ${files.length} files (module-local; typescript/no-floating-promises with oxlint-tsgolint is the full check)`])
}

// ---------------------------------------------------------------------------------------------- deadcode
export interface DeadcodeOptions { readonly root: string; readonly entries?: readonly string[]; readonly requireKnip?: boolean; readonly env?: NodeJS.ProcessEnv }

/** Entry files: tests, anything under a bin/ directory, package.json bin/main/exports/module, plus `extra` (paths or dirs). */
export function entriesOf(root: string, files: readonly string[], extra: readonly string[] = []): Set<string> {
  const out = new Set<string>(files.filter((f) => TEST_FILE.test(f) || f.split('/').slice(0, -1).includes('bin')))
  const pkgPath = join(root, 'package.json')
  if (existsSync(pkgPath)) {
    const pkg = parseStrictJson(readFileSync(pkgPath, 'utf8'))
    const strings = (v: unknown): string[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(strings) : isRecord(v) ? Object.values(v).flatMap(strings) : [])
    if (pkg.ok && isRecord(pkg.value)) for (const k of ['bin', 'main', 'exports', 'module']) for (const s of strings(pkg.value[k])) out.add(s.replace(/^\.\//, ''))
  }
  for (const e of extra) {
    const dir = e.replace(/^\.\//, '').replace(/\/$/, '')
    for (const f of files) if (f === dir || f.startsWith(`${dir}/`)) out.add(f)
  }
  return out
}

/** The zero-dep fallback: unused exports of reachable non-entry modules, and files no entry reaches. */
export function deadcodeFallback(root: string, extraEntries: readonly string[] = []): Finding[] {
  const files = walkTs(root)
  const set = new Set(files)
  const info = new Map(files.map((f) => [f, moduleInfo(f, readFileSync(join(root, f), 'utf8'), set)]))
  const entries = entriesOf(root, files, extraEntries)
  const used = new Map<string, Set<string> | 'all'>()
  const reached = new Set<string>(files.filter((f) => entries.has(f)))
  const queue = [...reached]
  while (queue.length > 0) {
    const f = queue.shift() ?? ''
    for (const imp of info.get(f)?.imports ?? []) {
      const prev = used.get(imp.target)
      if (imp.names === 'all' || prev === 'all') used.set(imp.target, 'all')
      else used.set(imp.target, new Set([...(prev ?? []), ...imp.names]))
      if (!reached.has(imp.target)) { reached.add(imp.target); queue.push(imp.target) }
    }
  }
  const out: Finding[] = []
  for (const f of files) {
    if (entries.has(f)) continue
    if (!reached.has(f)) { out.push({ tool: 'deadcode', rule: 'unused-file', file: f, line: 0, message: 'no entry reaches this file through imports' }); continue }
    const u = used.get(f)
    if (u === 'all') continue
    for (const [name, line] of info.get(f)?.exports ?? []) if (u === undefined || !u.has(name)) out.push({ tool: 'deadcode', rule: 'unused-export', file: f, line, message: `export ${name} is never imported` })
  }
  return out
}

/** knip, with what it read of a file before (kept-knip.ts). */
const SISO_KNIP = join(import.meta.dirname, 'bin/siso-knip.ts')

export function runDeadcode(o: DeadcodeOptions): LintResult {
  const env = o.env ?? process.env
  const knip = fromRootOrPath(o.root, 'knip', env, env['KNIP'])
  if (knip === null) {
    if (o.requireKnip === true) return result('deadcode', false, [{ tool: 'knip', rule: 'knip-required', file: '.', line: 0, message: 'knip is required (--require-knip) but MISSING' }], [])
    return result('deadcode', true, deadcodeFallback(o.root, o.entries ?? []), ['knip MISSING: the zero-dep export-usage fallback ran (unused exports + unreachable files)'])
  }
  const r = spawnSync(process.execPath, [SISO_KNIP, knip, '--strict', '--no-progress', '--reporter', 'compact'], { cwd: o.root, encoding: 'utf8', env, maxBuffer: 64 << 20, timeout: 600_000 })
  if (r.status === 0) return result('deadcode', true, [], ['knip --strict: clean'])
  if (r.status !== 1) return result('deadcode', false, [], [`knip did not run (exit ${r.status ?? 'signal'}): ${(r.stderr || r.error?.message || '').trim().slice(0, 300)}`], true)
  const findings: Finding[] = (r.stdout ?? '').split('\n').map((l) => l.trim()).filter((l) => l !== '')
    .map((l) => ({ tool: 'knip', rule: 'knip', file: l.split(/[:\s]/)[0] ?? '?', line: 0, message: l }))
  return result('deadcode', true, findings.length > 0 ? findings : [{ tool: 'knip', rule: 'knip', file: '.', line: 0, message: 'knip exited 1 with no report' }], ['knip --strict'])
}

/** knip.json entry/project patterns marked `!`: the production graph. None means `--production` would check nothing. */
export function productionPatterns(root: string): string[] {
  const file = join(root, 'knip.json')
  if (!existsSync(file)) return []
  const cfg = parseStrictJson(readFileSync(file, 'utf8'))
  if (!cfg.ok || !isRecord(cfg.value)) return []
  const v = cfg.value
  return ['entry', 'project'].flatMap((k) => (Array.isArray(v[k]) ? v[k] : [])).filter((p): p is string => typeof p === 'string' && p.endsWith('!'))
}

/** knip --production: files, dependencies, unlisted and unresolved imports no production entry (`!`) reaches. */
export function runProductionDeadcode(o: DeadcodeOptions): LintResult {
  const env = o.env ?? process.env
  const knip = fromRootOrPath(o.root, 'knip', env, env['KNIP'])
  if (knip === null) return result('knip-production', false, [], ['knip is MISSING: npm i -D knip'], true)
  const prod = productionPatterns(o.root).filter((p) => !p.startsWith('!'))
  if (prod.length === 0) return result('knip-production', false, [], ["knip.json has no '!' production entry: knip --production would check nothing"], true)
  const args = ['--production', '--include', 'files,dependencies,unlisted,unresolved', '--no-progress', '--reporter', 'compact']
  const r = spawnSync(process.execPath, [SISO_KNIP, knip, ...args], { cwd: o.root, encoding: 'utf8', env, maxBuffer: 64 << 20, timeout: 600_000 })
  const looked = new Set(prod.flatMap((p) => globSync(p.slice(0, -1), { cwd: o.root }))).size
  const note = `knip --production over ${prod.length} production pattern(s) matching ${looked} files`
  if (r.status === 0) return result('knip-production', true, [], [`${note}: clean`])
  const lines = (r.stdout ?? '').split('\n').map((l) => l.trim()).filter((l) => l !== '')
  if (r.status !== 1 || lines.length === 0) {
    const why = (r.stderr || r.error?.message || '').trim().slice(0, 300)
    return result('knip-production', false, [], [`knip did not run (exit ${r.status ?? 'signal'}): ${why}`], true)
  }
  const findings = lines.map((l) => ({ tool: 'knip', rule: 'production', file: l.split(/[:\s]/)[0] ?? '?', line: 0, message: l }))
  return result('knip-production', true, findings, [note])
}

// -------------------------------------------------------------------------------------------- rule-tests
/** `key:` list values of a small YAML file (`- item` lines, or `- key: item` for testConfigs). */
const yamlList = (src: string, key: string, inner?: string): string[] => {
  const out: string[] = []
  let on = false
  for (const line of src.split('\n')) {
    if (/^\S/.test(line)) { on = line.startsWith(`${key}:`); continue }
    const m = on ? new RegExp(`^\\s*-\\s*${inner === undefined ? '' : `${inner}:\\s*`}(.+?)\\s*$`).exec(line) : null
    if (m !== null) out.push((m[1] ?? '').replace(/^["']|["']$/g, ''))
  }
  return out
}
const ymlFiles = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).toSorted().map((f) => join(dir, f)) : [])
const idOf = (src: string): string => /^id:\s*["']?([\w.-]+)/m.exec(src)?.[1] ?? ''
/** Top-level `valid:` / `invalid:` list items in a rule test. */
const caseCount = (src: string, key: 'valid' | 'invalid'): number => {
  const block = new RegExp(`^${key}:[^\\n]*\\n((?:[ \\t-][^\\n]*\\n?|\\n)*)`, 'm').exec(src)?.[1] ?? ''
  return block.split('\n').filter((l) => /^ {0,2}- /.test(l)).length
}

/** Every ast-grep rule each sgconfig names has a rule test with >= 1 valid and >= 1 invalid case. */
export function runRuleTests(root: string, configs: readonly string[] = ['sgconfig.yml']): LintResult {
  const findings: Finding[] = []
  let rules = 0
  for (const cfg of configs) {
    const file = join(root, cfg)
    if (!existsSync(file)) return result('rule-tests', false, [], [`${cfg} is MISSING`], true)
    const src = readFileSync(file, 'utf8')
    const base = join(file, '..')
    const tests = new Map<string, { file: string; src: string }>()
    for (const d of yamlList(src, 'testConfigs', 'testDir')) {
      for (const f of ymlFiles(join(base, d))) { const t = readFileSync(f, 'utf8'); tests.set(idOf(t), { file: f, src: t }) }
    }
    for (const d of yamlList(src, 'ruleDirs')) {
      for (const f of ymlFiles(join(base, d))) {
        rules++
        const id = idOf(readFileSync(f, 'utf8'))
        const rel = relative(root, f).split('\\').join('/')
        const t = tests.get(id)
        if (id === '') findings.push({ tool: 'rule-tests', rule: 'no-id', file: rel, line: 1, message: 'an ast-grep rule with no id:' })
        else if (t === undefined) findings.push({ tool: 'rule-tests', rule: 'untested-rule', file: rel, line: 1, message: `rule ${id} has no rule test` })
        else if (caseCount(t.src, 'valid') === 0 || caseCount(t.src, 'invalid') === 0) {
          const message = `rule ${id}: its test needs >= 1 valid and >= 1 invalid case`
          findings.push({ tool: 'rule-tests', rule: 'one-sided-test', file: relative(root, t.file), line: 1, message })
        }
      }
    }
  }
  if (rules === 0) return result('rule-tests', false, [], [`no ast-grep rule found in ${configs.join(', ')}: nothing was checked`], true)
  return result('rule-tests', true, findings, [`${rules} ast-grep rule(s) across ${configs.length} config(s), each needs a two-sided rule test`])
}

// ------------------------------------------------------------------------------------------------ squawk
/** SQL statements with their 1-based start lines (comments dropped; quoted and dollar-quoted bodies kept whole). */
export function statements(sql: string): { text: string; line: number }[] {
  const out: { text: string; line: number }[] = []
  let cur = '', start = -1, i = 0
  const flush = (): void => {
    if (cur.trim() !== '') out.push({ text: cur.trim().replace(/\s+/g, ' '), line: lineAt(sql, start) })
    cur = ''
    start = -1
  }
  while (i < sql.length) {
    const c = sql[i] ?? '', n = sql[i + 1] ?? ''
    if (c === '-' && n === '-') { while (i < sql.length && sql[i] !== '\n') i++; continue }
    if (c === '/' && n === '*') { const e = sql.indexOf('*/', i + 2); i = e < 0 ? sql.length : e + 2; cur += ' '; continue }
    if (start < 0 && !/\s/.test(c)) start = i
    const tag = c === '$' ? /^\$[A-Za-z_]*\$/.exec(sql.slice(i))?.[0] : undefined
    if (tag !== undefined || c === "'" || c === '"') {
      const q = tag ?? c
      const e = sql.indexOf(q, i + q.length)
      const end = e < 0 ? sql.length : e + q.length
      cur += sql.slice(i, end)
      i = end
      continue
    }
    if (c === ';') { flush(); i++; continue }
    cur += c
    i++
  }
  flush()
  return out
}

/** Zero-dep migration rules (always run, with or without squawk). A table created in the same file is exempt. */
export function lintMigration(sql: string, file: string): Finding[] {
  const out: Finding[] = []
  const created = new Set<string>()
  let lockTimeout = false, inTx = false
  const f = (rule: string, line: number, message: string): void => { out.push({ tool: 'migration', rule, file, line, message }) }
  const tableOf = (s: string, re: RegExp): string => (re.exec(s)?.[1] ?? '').replace(/"/g, '').toLowerCase()
  for (const { text, line } of statements(sql)) {
    const s = text.toUpperCase()
    if (/^(?:BEGIN|START\s+TRANSACTION)\b/.test(s)) { inTx = true; continue }
    if (/^(?:COMMIT|END|ROLLBACK)\b/.test(s)) { inTx = false; continue }
    if (/^SET\s+(?:LOCAL\s+|SESSION\s+)?LOCK_TIMEOUT\b/.test(s)) { lockTimeout = !/(?:=|\bTO)\s*'?0(?:MS|S|MIN)?'?\s*$/.test(s); continue }
    const ct = /^CREATE\s+(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?("?[\w.]+"?)/i.exec(text)
    if (ct !== null) { created.add((ct[1] ?? '').replace(/"/g, '').toLowerCase()); continue }
    const alterTable = tableOf(text, /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?("?[\w.]+"?)/i)
    const indexTable = tableOf(text, /^CREATE\s+(?:UNIQUE\s+)?INDEX\b.*?\bON\s+(?:ONLY\s+)?("?[\w.]+"?)/i)
    const target = alterTable !== '' ? alterTable : indexTable
    const fresh = target !== '' && created.has(target)
    const concurrent = /\bCONCURRENTLY\b/.test(s)
    const heavy = /^(?:DROP\s+(?:TABLE|INDEX(?!\s+CONCURRENTLY)|MATERIALIZED\s+VIEW)|ALTER\s+(?:INDEX|TYPE|SEQUENCE|MATERIALIZED\s+VIEW)|TRUNCATE|LOCK\s+TABLE|REINDEX(?!.*\bCONCURRENTLY\b)|VACUUM\s+FULL|CLUSTER|REFRESH\s+MATERIALIZED\s+VIEW(?!\s+CONCURRENTLY)|CREATE\s+(?:OR\s+REPLACE\s+)?TRIGGER)\b/.test(s)
    const locking = !fresh && (alterTable !== '' || (indexTable !== '' && !concurrent) || heavy)
    if (locking && !lockTimeout) f('require-lock-timeout', line, `"${text.slice(0, 60)}" takes a heavy lock with no SET lock_timeout before it, so one long query makes it queue and block every read and write behind it`)
    if (indexTable !== '' && !fresh && !concurrent) f('require-concurrent-index', line, `CREATE INDEX on existing table ${indexTable} without CONCURRENTLY blocks writes for the whole build`)
    if (concurrent && inTx) f('concurrent-index-in-transaction', line, 'CONCURRENTLY cannot run inside a transaction block')
    if (alterTable !== '' && !fresh && /\bADD\s+(?:CONSTRAINT\s+\S+\s+)?(?:FOREIGN\s+KEY|CHECK)\b/.test(s) && !/\bNOT\s+VALID\b/.test(s)) {
      f('constraint-missing-not-valid', line, 'add the constraint NOT VALID, then VALIDATE CONSTRAINT in a later migration, so existing rows are checked without a long exclusive lock')
    }
    if (alterTable !== '' && !fresh && /\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?!CONSTRAINT\b)\S+\s+[^,]*\bNOT\s+NULL\b/.test(s) && !/\bDEFAULT\b/.test(s)) {
      f('adding-not-null-without-default', line, 'a NOT NULL column with no DEFAULT fails on every existing row')
    }
  }
  return out
}

export interface SquawkOptions { readonly files: readonly string[]; readonly requireSquawk?: boolean; readonly env?: NodeJS.ProcessEnv }
export function runSquawk(o: SquawkOptions): LintResult {
  const env = o.env ?? process.env
  const floor = o.files.flatMap((f) => lintMigration(readFileSync(f, 'utf8'), f))
  const squawk = probeTool('squawk', { env })
  if (squawk.status === 'MISSING') {
    if (o.requireSquawk === true) return result('squawk', false, [{ tool: 'squawk', rule: 'squawk-required', file: '.', line: 0, message: 'squawk is required (--require-squawk) but MISSING' }, ...floor], [])
    return result('squawk', true, floor, ['squawk MISSING: the zero-dep migration rules ran alone'])
  }
  if (squawk.status === 'BROKEN') return result('squawk', false, floor, [`squawk is BROKEN: ${squawk.detail}`], true)
  const r = spawnSync(squawk.path ?? 'squawk', [...o.files], { encoding: 'utf8', env, maxBuffer: 64 << 20, timeout: 600_000 })
  const findings: Finding[] = [...floor]
  if (r.status !== 0) {
    const lines = `${r.stdout ?? ''}${r.stderr ?? ''}`.split('\n').map((l) => l.trim()).filter((l) => l !== '')
    findings.push(...(lines.length > 0 ? lines : [`squawk exited ${r.status ?? 'by signal'}`]).slice(0, 200).map((l) => ({ tool: 'squawk', rule: 'squawk', file: l.split(':')[0] ?? '?', line: 0, message: l })))
  }
  return result('squawk', true, findings, [`squawk (${squawk.version ?? '?'}) + the zero-dep migration rules`])
}

// ------------------------------------------------------------------------------------------------------- CLI
export interface CliIo { out(s: string): void; err(s: string): void }
const realIo: CliIo = { out: (s) => { process.stdout.write(`${s}\n`) }, err: (s) => { process.stderr.write(`${s}\n`) } }
const USAGE = `usage: typeaware-and-deadcode.ts <command> [--json]
  oxlint   [--root DIR] [--config FILE] [--type-aware auto|require|off] [paths...]
  floating [--root DIR] [paths...]
  deadcode [--root DIR] [--entry PATH]... [--require-knip] [--production]
  rule-tests [--root DIR] [sgconfig.yml...]
  squawk   [--require-squawk] migration.sql...`

export function main(argv: readonly string[], io: CliIo = realIo, env: NodeJS.ProcessEnv = process.env): number {
  const [cmd, ...rest] = argv
  let root = '.', json = false, requireKnip = false, requireSquawk = false, production = false
  let config: string | undefined
  let typeAware: 'auto' | 'require' | 'off' = 'require'
  const entries: string[] = [], paths: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] ?? ''
    const next = rest[i + 1]
    const takesValue = a === '--root' || a === '--config' || a === '--entry' || a === '--type-aware'
    if (takesValue && next === undefined) { io.err(`${a} needs a value\n${USAGE}`); return 2 }
    if (takesValue) i++
    if (a === '--root') root = next ?? root
    else if (a === '--config') config = next
    else if (a === '--entry') entries.push(next ?? '')
    else if (a === '--type-aware') {
      if (next !== 'auto' && next !== 'require' && next !== 'off') { io.err(`--type-aware takes auto, require or off\n${USAGE}`); return 2 }
      typeAware = next
    } else if (a === '--json') json = true
    else if (a === '--require-knip') requireKnip = true
    else if (a === '--production') production = true
    else if (a === '--require-squawk') requireSquawk = true
    else if (a.startsWith('-')) { io.err(`unknown flag ${a}\n${USAGE}`); return 2 }
    else paths.push(a)
  }
  let r: LintResult
  if (cmd === 'oxlint') r = runOxlint({ root, paths, typeAware, env, ...(config === undefined ? {} : { config: resolve(config) }) })
  else if (cmd === 'floating') r = runFloating(root, paths)
  else if (cmd === 'deadcode') r = production ? runProductionDeadcode({ root, env }) : runDeadcode({ root, entries, requireKnip, env })
  else if (cmd === 'rule-tests') r = runRuleTests(root, paths.length > 0 ? paths : ['sgconfig.yml'])
  else if (cmd === 'squawk' && paths.length > 0) r = runSquawk({ files: paths, requireSquawk, env })
  else { io.err(USAGE); return 2 }
  if (json) io.out(JSON.stringify(r, null, 2))
  else {
    for (const n of r.notes) io.out(`note: ${n}`)
    for (const f of r.findings) io.out(`${f.file}${f.line > 0 ? `:${f.line}` : ''}  ${f.tool}/${f.rule}  ${f.message}`)
    io.out(r.exit === 0 ? `${r.tool}: clean` : r.exit === 1 ? `${r.tool}: ${r.findings.length} finding(s)` : `${r.tool}: did not run`)
  }
  return r.exit
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2))
