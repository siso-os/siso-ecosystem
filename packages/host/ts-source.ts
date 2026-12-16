// ts-source: the zero-dep TypeScript source facts the lint floor and the diff-mutation runner share. Syntactic by
// design (no compiler): comments and string bodies are blanked at the same offsets, so a regex sees code only, and the
// relative-import graph is read from `import`/`export ... from`/`import()` with string-literal specifiers.
import { readdirSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

/** Where a `/` starts a regular-expression literal rather than a division (the usual previous-token rule). */
const REGEX_AFTER_CHAR = new Set('(,=:[!&|?{};+-*%<>~^')
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'void', 'yield', 'await', 'delete', 'new', 'instanceof', 'throw'])
function startsRegex(out: string): boolean {
  const before = out.trimEnd()
  const prev = before.at(-1)
  if (prev === undefined) return true
  if (REGEX_AFTER_CHAR.has(prev)) return true
  const word = /[A-Za-z_$][\w$]*$/.exec(before)?.[0]
  return word !== undefined && REGEX_AFTER_WORD.has(word)
}

/** Comments, string and template bodies and whole regex literals blanked to spaces (newlines kept), so offsets and
 *  line numbers still match the source. */
export function stripCode(src: string): string {
  let out = ''
  let i = 0, depth = 0
  // Each open `${` hole: the brace depth it opened at and where its code starts in out. The hole is read as code, so a
  // quote, regex or template inside it ends where the parser says, then blanked with the rest of the template body.
  const holes: { readonly depth: number; readonly start: number }[] = []
  function body(): void { // a template body, up to its closing backtick or its next hole
    while (i < src.length && src[i] !== '`') {
      if (src[i] === '\\') { out += src[i + 1] === '\n' ? ' \n' : '  '; i += 2; continue }
      if (src[i] === '$' && src[i + 1] === '{') { out += '  '; i += 2; holes.push({ depth, start: out.length }); return }
      out += src[i] === '\n' ? '\n' : ' '
      i++
    }
    if (i < src.length) { out += '`'; i++ }
  }
  while (i < src.length) {
    const c = src[i] ?? '', n = src[i + 1] ?? ''
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') { out += ' '; i++ }
      continue
    }
    if (c === '/' && n === '*') {
      out += '  '
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i++ }
      if (i < src.length) { out += '  '; i += 2 }
      continue
    }
    if (c === '/' && startsRegex(out)) {
      let j = i + 1, inClass = false
      while (j < src.length && src[j] !== '\n' && (inClass || src[j] !== '/')) {
        if (src[j] === '\\') j++
        else if (src[j] === '[') inClass = true
        else if (src[j] === ']') inClass = false
        j++
      }
      if (src[j] === '/') { // a complete literal on one line: blank all of it, slashes too, so `/ > /` forms no operator
        out += ' '.repeat(j - i + 1)
        i = j + 1
        continue
      }
    }
    if (c === '`') { out += c; i++; body(); continue }
    if (c === '"' || c === "'") {
      out += c
      i++
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\') {
          out += src[i + 1] === '\n' ? ' \n' : '  '
          i += 2
          continue
        }
        if (src[i] === '\n') break // an unterminated quote ends at the line, as the parser would complain
        out += ' '
        i++
      }
      if (i < src.length && src[i] === c) { out += c; i++ }
      continue
    }
    const hole = holes.at(-1)
    if (c === '}' && hole?.depth === depth) { // the hole closes: blank its code and read on in the template body
      holes.pop()
      out = `${out.slice(0, hole.start)}${out.slice(hole.start).replace(/[^\n]/g, ' ')} `
      i++
      body()
      continue
    }
    if (c === '{') depth++
    else if (c === '}') depth--
    out += c
    i++
  }
  return out
}

/** 1-based line of a character offset. */
export const lineAt = (src: string, index: number): number => {
  let line = 1
  for (let i = 0; i < index && i < src.length; i++) if (src.charCodeAt(i) === 10) line++
  return line
}

const TS_FILE = /\.(?:ts|tsx|mts|cts)$/
export const TEST_FILE = /\.(?:test|spec)\.(?:ts|tsx|mts|cts)$/
export const isSourceTs = (f: string): boolean => TS_FILE.test(f) && !/\.d\.[mc]?ts$/.test(f)

/** Every .ts source file under root (repo-relative, '/'-separated, sorted), skipping dot dirs and node_modules. */
export function walkTs(root: string): string[] {
  const out: string[] = []
  const visit = (dir: string): void => {
    for (const name of readdirSync(dir).toSorted()) {
      if (name === 'node_modules' || name.startsWith('.')) continue
      const abs = join(dir, name)
      const st = statSync(abs)
      if (st.isDirectory()) visit(abs)
      else if (st.isFile() && isSourceTs(name)) out.push(relative(root, abs).split('\\').join('/'))
    }
  }
  visit(root)
  return out
}

/** A relative specifier resolved to a known repo file (.js written for .ts, extensionless, /index.ts), else null. */
function resolveSpec(fromFile: string, spec: string, files: ReadonlySet<string>): string | null {
  if (!spec.startsWith('.')) return null
  const base = join(dirname(fromFile), spec).split('\\').join('/')
  const tries = [base, base.replace(/\.js$/, '.ts'), base.replace(/\.mjs$/, '.mts'), base.replace(/\.cjs$/, '.cts'), base.replace(/\.jsx$/, '.tsx'), `${base}.ts`, `${base}.tsx`, `${base}/index.ts`]
  return tries.find((t) => files.has(t)) ?? null
}

export interface ImportEdge { readonly target: string; readonly names: readonly string[] | 'all' }
export interface ModuleInfo { readonly exports: ReadonlyMap<string, number>; readonly imports: readonly ImportEdge[] }

const ID = '[A-Za-z_$][\\w$]*'

/** The exports a module declares (name -> line) and the repo files it imports, with the names it takes from each. */
export function moduleInfo(file: string, src: string, files: ReadonlySet<string>): ModuleInfo {
  const code = stripCode(src)
  const exports = new Map<string, number>()
  const imports: ImportEdge[] = []
  const add = (name: string, index: number): void => { if (name !== '' && !exports.has(name)) exports.set(name, lineAt(code, index)) }
  // specifiers sit in string literals, which stripCode blanks: read them from the source at the same offsets
  const specAt = (index: number): string => /^\s*['"]([^'"\n]+)['"]/.exec(src.slice(index))?.[1] ?? ''
  const edge = (index: number, names: readonly string[] | 'all'): void => {
    const target = resolveSpec(file, specAt(index), files)
    if (target !== null) imports.push({ target, names })
  }
  for (const m of code.matchAll(new RegExp(`\\bexport\\s+(?:declare\\s+)?(?:default\\s+)?(?:async\\s+)?(?:function\\s*\\*?|const|let|var|(?:abstract\\s+)?class|interface|type|enum|namespace)\\s+(${ID})`, 'g'))) {
    add(/\bdefault\b/.test(m[0]) ? 'default' : m[1] ?? '', m.index)
  }
  for (const m of code.matchAll(/\bexport\s+default\b/g)) add('default', m.index)
  for (const m of code.matchAll(/\bexport\s+(?:type\s+)?\{([^}]*)\}(\s*from\b)?/g)) {
    const parts = (m[1] ?? '').split(',').map((s) => s.trim().replace(/^type\s+/, '')).filter((s) => s !== '')
    for (const p of parts) {
      const [orig = '', alias] = p.split(/\s+as\s+/)
      add((alias ?? orig).trim(), m.index)
    }
    if (m[2] !== undefined) edge(m.index + m[0].length, parts.map((p) => (p.split(/\s+as\s+/)[0] ?? '').trim()))
  }
  for (const m of code.matchAll(/\bexport\s+(?:type\s+)?\*\s*(?:as\s+([A-Za-z_$][\w$]*)\s*)?from\b/g)) {
    if (m[1] !== undefined) add(m[1], m.index)
    edge(m.index + m[0].length, 'all')
  }
  for (const m of code.matchAll(/\bimport\s+(?:type\s+)?([^'";]*?)\s*from\b/g)) {
    const clause = (m[1] ?? '').trim()
    const at = m.index + m[0].length
    const ns = /\*\s*as\s+([A-Za-z_$][\w$]*)/.exec(clause)
    if (ns !== null) {
      const alias = (ns[1] ?? '').replace(/\$/g, '\\$')
      const uses = [...code.slice(at).matchAll(new RegExp(`(?<![\\w$.])${alias}(?![\\w$])(\\s*\\.\\s*(${ID}))?`, 'g'))]
      edge(at, uses.some((u) => u[2] === undefined) ? 'all' : uses.map((u) => u[2] ?? ''))
      continue
    }
    const names: string[] = []
    const braces = /\{([^}]*)\}/.exec(clause)
    if (braces !== null) {
      for (const part of (braces[1] ?? '').split(',')) {
        const n = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]?.trim() ?? ''
        if (n !== '') names.push(n)
      }
    }
    if (clause.replace(/\{[^}]*\}/, '').replace(/,/g, '').trim() !== '') names.push('default')
    edge(at, names)
  }
  for (const m of code.matchAll(/\bimport\s*(?=['"])/g)) edge(m.index + m[0].length, [])
  for (const m of code.matchAll(/\bimport\s*\(\s*(?=['"])/g)) edge(m.index + m[0].length, 'all')
  return { exports, imports }
}

/** For each file, every repo file it reaches through relative imports (itself included). */
export function importClosures(infos: ReadonlyMap<string, ModuleInfo>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  for (const start of infos.keys()) {
    const seen = new Set<string>([start])
    const queue = [start]
    while (queue.length > 0) {
      const f = queue.pop() ?? ''
      for (const e of infos.get(f)?.imports ?? []) if (!seen.has(e.target)) { seen.add(e.target); queue.push(e.target) }
    }
    out.set(start, seen)
  }
  return out
}
