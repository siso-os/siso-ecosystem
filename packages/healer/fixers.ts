// The healer's Class-A fixers: mechanical, deterministic, zero-LLM rewrites of one TypeScript file. Each takes the
// source and returns the source (unchanged when it is not sure). Each is conservative by construction: a name that
// shows up anywhere else (a comment, a string) counts as used, an ambiguous call is left alone.
//   dead-import    a single-line import repeated verbatim, or whose every local name is never mentioned again
//   ts-extension   a relative ESM specifier with no extension gains `.ts` when that file exists on disk
//   import-type    `import { A }` becomes `import type { A }` when every name is gone once types are stripped
//   fetch-signal   a one-line `fetch(url)` or `fetch(url, { ... })` with no signal gains AbortSignal.timeout(15_000)
import { stripTypeScriptTypes } from 'node:module'
import { codeMask } from './mask.ts'

export interface FixContext { readonly exists: (specifierPlusTs: string) => boolean }
export interface Fixer { readonly id: string; readonly fix: (src: string, ctx: FixContext) => string }

const IMPORT_LINE = /^import\s+(type\s+)?([^'";\n]+?)\s+from\s+(['"])([^'"\n]+)\3;?[ \t]*$/gm
const NAMED_ONLY = /^\{([^}]*)\}$/

/** The local names an import clause binds: `A`, `{ B as C }`, `* as D`. */
export function localNames(clause: string): string[] {
  return clause.replace(/[{}]/g, ',').split(',').map((s) => s.trim().replace(/^type\s+/, '')).filter(Boolean)
    .map((s) => /\bas\s+([\w$]+)$/.exec(s)?.[1] ?? s).filter((s) => /^[\w$]+$/.test(s))
}

const mentioned = (name: string, text: string): boolean =>
  new RegExp(`(?<![\\w$])${name.replaceAll('$', '\\$')}(?![\\w$])`).test(text)
const without = (src: string, start: number, end: number): string => src.slice(0, start) + src.slice(end)

const deadImport: Fixer = {
  id: 'dead-import',
  fix(src) {
    const seen = new Set<string>()
    const drop: [number, number][] = []
    const mask = codeMask(src)
    for (const m of src.matchAll(IMPORT_LINE)) {
      if (mask[m.index] !== 'i') continue
      const start = m.index, end = start + m[0].length
      const dup = seen.has(m[0].trim())
      seen.add(m[0].trim())
      const names = localNames(m[2] ?? '')
      const rest = without(src, start, end)
      if (dup || (names.length > 0 && !names.some((n) => mentioned(n, rest)))) drop.push([start, end])
    }
    let out = src
    for (const [start, end] of drop.toReversed()) out = without(out, start, out[end] === '\n' ? end + 1 : end)
    return out
  },
}

const tsExtension: Fixer = {
  id: 'ts-extension',
  fix(src, ctx) {
    const mask = codeMask(src)
    return src.replace(/(\bfrom\s*|^\s*import\s*|\bimport\(\s*)(['"])(\.{1,2}\/[^'"\n]+)\2/gm,
      (all, pre: string, q: string, spec: string, at: number) => (mask[at + pre.length] !== q
        || /\.[cm]?[jt]sx?$|\.json$/.test(spec) || !ctx.exists(`${spec}.ts`) ? all : `${pre}${q}${spec}.ts${q}`))
  },
}

const importType: Fixer = {
  id: 'import-type',
  fix(src) {
    const js = stripTypeScriptTypes(src, { mode: 'strip' })
    const edits: number[] = []
    const mask = codeMask(src)
    for (const m of src.matchAll(IMPORT_LINE)) {
      if (mask[m.index] !== 'i') continue
      const clause = (m[2] ?? '').trim()
      if (m[1] !== undefined || !NAMED_ONLY.test(clause) || /(^|[{,]\s*)type\s/.test(clause)) continue
      const names = localNames(clause)
      const body = without(js, m.index, m.index + m[0].length)
      if (names.length > 0 && !names.some((n) => mentioned(n, body))) edits.push(m.index)
    }
    let out = src
    for (const at of edits.toReversed()) out = `${out.slice(0, at)}import type ${out.slice(at + 'import '.length)}`
    return out
  },
}

const SIGNAL = 'signal: AbortSignal.timeout(15_000)'
/** Spans of the top-level arguments of the call whose `(` is at `open` in the mask, on one line, or null. */
function callArgs(mask: string, open: number): { readonly close: number; readonly args: [number, number][] } | null {
  let depth = 0, from = open + 1
  const args: [number, number][] = []
  for (let i = open; i < mask.length; i++) {
    const ch = mask[i] ?? ''
    if (ch === '\n') return null
    if ('([{'.includes(ch)) depth++
    else if (')]}'.includes(ch) && --depth === 0) {
      args.push([from, i])
      return { close: i, args }
    } else if (ch === ',' && depth === 1) {
      args.push([from, i])
      from = i + 1
    }
  }
  return null
}

const fetchSignal: Fixer = {
  id: 'fetch-signal',
  fix(src) {
    const mask = codeMask(src)
    const edits: [number, number, string][] = []
    for (const m of mask.matchAll(/(?<![\w$.])fetch\(/g)) {
      const call = callArgs(mask, m.index + 'fetch'.length)
      if (!call || call.args.length > 2 || src.slice(m.index, call.close).includes('signal')) continue
      const [url, opts] = call.args.map(([a, b]) => {
        const raw = src.slice(a, b)
        return { at: a + raw.length - raw.trimStart().length, text: raw.trim() }
      })
      if (url === undefined || url.text === '') continue
      if (opts === undefined) edits.push([call.close, call.close, `, { ${SIGNAL} }`])
      else if (/^\{[\s\S]*\}$/.test(opts.text) && !opts.text.includes('...')) {
        const empty = opts.text.slice(1, -1).trim() === ''
        if (empty) edits.push([opts.at, opts.at + opts.text.length, `{ ${SIGNAL} }`])
        else edits.push([opts.at + 1, opts.at + 1, ` ${SIGNAL},`])
      }
    }
    let out = src
    for (const [start, end, text] of edits.toReversed()) out = out.slice(0, start) + text + out.slice(end)
    return out
  },
}

/** Run order matters: drop dead imports first so import-type never rewrites a line about to go. */
export const CLASS_A: readonly Fixer[] = [deadImport, tsExtension, importType, fetchSignal]
