// The changed lines that no plain operator of diff-mutants.ts breaks. They are of two kinds.
// Structure: the line opens or closes a block, a list or a function and says nothing that can be wrong by itself (`try {`, `return [`,
// `const f = (a) => {`). `isStructure` is the whole rule: closed, on the program node runs (types gone). Such a line leaves the score
// and is listed in the report.
// Behaviour: everything else. REACH changes what such a line does: the way a choice falls, a list that is walked, a part of a template,
// one property, one spread, one default, one string, and last the whole statement. A line none of them can change still counts as missed.
import { stripCode } from '../host/index.ts'

const ID = String.raw`[A-Za-z_$][\w$]*`
const PARAMS = String.raw`(?:${ID}|\( ?(?:(?:\.\.\.)?${ID}(?: ?, ?(?:\.\.\.)?${ID})*)? ?\))`
const BIND = String.raw`(?:(?:export )?(?:default )?(?:const|let|var) ${ID} ?= ?|export default |${ID}: |return ?)?`
const STRUCTURE: readonly RegExp[] = [
  /^[\s{}()[\];,]*$/,
  new RegExp(String.raw`^[\s})\];,]*(?:try|finally|else|do|catch(?: ?\( ?${ID} ?\))?) ?\{$`),
  new RegExp(String.raw`^${BIND}[{[(]+$`),
  new RegExp(String.raw`^${BIND}\(?(?:(?:async )?${PARAMS} ?=> ?)+\(?[{[]$`),
]
/** Whether a line, as `runtimeOf` gives it (types erased, spacing collapsed), holds structure only. */
export const isStructure = (runtime: string): boolean => STRUCTURE.some((re) => re.test(runtime.trim()))

/** `code` (stripCode of `src`) with the expressions inside template literals written back, their own strings blanked. */
export function openTemplates(src: string, code: string): string {
  const out = code.split('')
  const open = (from: number, to: number): void => {
    for (let i = from; i < to; i++) {
      if (src[i] === '\\') { i++; continue }
      if (src[i] !== '$' || src[i + 1] !== '{') continue
      const inner = stripCode(src.slice(i + 2, to)), end = closing(`{${inner}`, 0)
      if (end === -1) return
      const piece = openTemplates(src.slice(i + 2, i + 1 + end), inner.slice(0, end - 1))
      for (const [k, c] of `\${${piece}}`.split('').entries()) out[i + k] = c
      i += end + 1
    }
  }
  for (let i = code.indexOf('`'); i !== -1;) {
    const end = code.indexOf('`', i + 1)
    if (end === -1) break
    open(i + 1, end)
    i = code.indexOf('`', end + 1)
  }
  return out.join('')
}

const OPEN = '([{', CLOSE = ')]}'
/** Where the bracket that opens at `at` closes, or -1 when that is not on this line. */
function closing(s: string, at: number): number {
  for (let i = at, depth = 0; i < s.length; i++) {
    if (OPEN.includes(s[i] ?? ' ')) depth++
    else if (CLOSE.includes(s[i] ?? ' ') && --depth === 0) return i
  }
  return -1
}
/** Where the value that starts at `at` ends: the comma, semicolon or closing bracket behind it, or -1 when the line ends first. */
function valueEnd(s: string, at: number): number {
  for (let i = at; i < s.length; i++) {
    const c = s[i] ?? ' '
    if (OPEN.includes(c)) { i = closing(s, i); if (i === -1) return -1 } else if (CLOSE.includes(c) || c === ',' || c === ';') return i
  }
  return -1
}
const cut = (text: string, from: number, to: number, put = ''): string => `${text.slice(0, from)}${put}${text.slice(to)}`
/** Up to and with the comma behind a dropped item. */
const past = (s: string, end: number): number => end + (/^,\s*/.exec(s.slice(end))?.[0].length ?? 0)
const each = (code: string, re: RegExp, make: (m: RegExpExecArray) => string | null): string[] =>
  [...code.matchAll(re)].flatMap((m) => make(m) ?? [])

export interface Reach { readonly id: string; readonly make: (code: string, text: string) => readonly string[] }
/** In this order; each gives its ways to change the line, and the first that parses and is another program is the mutant. `code` is the
 *  line with types and strings blanked and template expressions open; it has the columns of `text`. */
export const REACH: readonly Reach[] = [
  { id: 'fix-choice', make: (code, text) => each(code, / \? /g, (m) => cut(text, m.index, m.index, ' && false'))
    .concat(each(code, / \? /g, (m) => cut(text, m.index, m.index, ' || true'))) },
  { id: 'empty-loop', make: (code, text) => each(code, /\bfor (?:await )?(\()(?:const|let) .+? of /g, (m) => {
    const end = closing(code, m.index + m[0].indexOf('('))
    return end === -1 ? null : cut(text, m.index + m[0].length, end, '[]')
  }) },
  { id: 'empty-walk', make: (code, text) => each(code, /\.(?=(?:map|flatMap|filter|forEach|some|every|find)\()/g, (m) =>
    cut(text, m.index, m.index, '.slice(0, 0)')) },
  { id: 'drop-spread', make: (code, text) => each(code, /\.\.\./g, (m) => {
    const end = valueEnd(code, m.index)
    return end === -1 || /^\)\s*(?:=>|\{)/.test(code.slice(end)) ? null : cut(text, m.index, past(code, end))
  }) },
  { id: 'empty-piece', make: (code, text) => each(code, /\$\{/g, (m) => {
    const end = closing(code, m.index + 1)
    return end === -1 ? null : cut(text, m.index, end + 1)
  }) },
  { id: 'drop-default', make: (code, text) => each(code, /\s+= /g, (m) => {
    const end = valueEnd(code, m.index + m[0].length)
    return end === -1 || !')},'.includes(code[end] ?? ' ') ? null : cut(text, m.index, end)
  }) },
  { id: 'drop-property', make: (code, text) => each(code, /(?<=^\s*|[{,]\s*)[\w$]+: /g, (m) => {
    const end = valueEnd(code, m.index + m[0].length)
    return end === -1 || code[end] === ';' ? null : cut(text, m.index, past(code, end))
  }) },
  { id: 'empty-block', make: (code, text) => each(code, /\{ (?=[^\s}])/g, (m) => {
    const end = closing(code, m.index)
    return end === -1 || !/;\s*$/.test(code.slice(m.index, end)) ? null : cut(text, m.index + 1, end)
  }) },
  { id: 'empty-string', make: (code, text) => each(code, /(['"])(\s+)\1/g, (m) => cut(text, m.index + 1, m.index + m[0].length - 1)) },
  { id: 'skip-statement', make: (code, text) =>
    each(code, /^\s*(?=(?:return|await|throw)\b|[\w$.]+\()/g, (m) => cut(text, m[0].length, m[0].length, 'if (0) ')) },
  { id: 'void-value', make: (code, text) =>
    each(code, /^\s*(?:export )?(?:const|let) [^=]+ = /g, (m) => cut(text, m[0].length, m[0].length, 'undefined && ')) },
]
