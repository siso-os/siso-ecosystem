// codeMask: the source with every comment, string, template-literal text and regex literal body blanked to spaces
// (newlines kept, same length), so a fixer only ever matches code: an `import` line inside a template string or a
// `fetch(` in a comment is invisible. Offsets are unchanged, so an edit found on the mask applies to the source.
const REGEX_AFTER = new Set('(,=:[!&|?{};+-*%<>~^')
const REGEX_WORDS = /(?:^|[^\w$])(?:return|typeof|case|do|else|in|of|void|yield|await|delete|throw|new)$/

export function codeMask(src: string): string {
  const out = src.split('')
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' '
  }
  const braces: number[] = []
  let depth = 0, i = 0, last = -1
  const template = (from: number): number => {
    for (let k = from; k < src.length; k++) {
      if (src[k] === '\\') k++
      else if (src[k] === '`') { blank(from, k); return k + 1 }
      else if (src[k] === '$' && src[k + 1] === '{') { blank(from, k); braces.push(depth++); return k + 2 }
    }
    blank(from, src.length)
    return src.length
  }
  const regexStarts = (): boolean => last < 0 || REGEX_AFTER.has(src[last] ?? '')
    || REGEX_WORDS.test(src.slice(Math.max(0, last - 7), last + 1))
  while (i < src.length) {
    const ch = src[i] ?? '', nx = src[i + 1]
    if (ch === '/' && (nx === '/' || nx === '*')) {
      const e = nx === '/' ? src.indexOf('\n', i) : src.indexOf('*/', i + 2)
      const end = e < 0 ? src.length : nx === '/' ? e : e + 2
      blank(i, end)
      i = end
      continue
    }
    let end = -1
    if (ch === '"' || ch === "'" || (ch === '/' && regexStarts())) {
      let j = i + 1, cls = false
      while (j < src.length && src[j] !== '\n' && (src[j] !== ch || cls)) {
        if (ch === '/' && src[j] === '[') cls = true
        else if (ch === '/' && src[j] === ']') cls = false
        j += src[j] === '\\' ? 2 : 1
      }
      blank(i + 1, j)
      end = j + 1
    } else if (ch === '`') end = template(i + 1)
    else if (ch === '{') depth++
    else if (ch === '}' && --depth === braces.at(-1)) {
      braces.pop()
      end = template(i + 1)
    }
    if (!/\s/.test(ch)) last = end < 0 ? i : end - 1
    i = end < 0 ? i + 1 : end
  }
  return out.join('')
}
