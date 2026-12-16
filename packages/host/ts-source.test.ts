// stripCode: comments, strings, templates and regex literals blanked at the same offsets; the code around them is kept.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { stripCode } from './ts-source.ts'

/** Each case: the source and what stripCode must return for it (same length, same newlines). */
const strip = (src: string, want: string): void => {
  const got = stripCode(src)
  assert.equal(got, want, JSON.stringify(src))
  assert.equal(got.length, src.length, `offsets move in ${JSON.stringify(src)}`)
}

test('a template body and its holes are blanked; the code after it is kept', () => {
  strip('const t = `a${b}c`;\nconst d = e === f;', 'const t = `      `;\nconst d = e === f;')
  strip('x = `a` + y > z', 'x = ` ` + y > z')
  strip('const m = `one\ntwo` && ok', 'const m = `   \n   ` && ok')
})

test('a hole holding a quote, a regex or another template ends where the parser says', () => {
  // The shape that blinded the mutation planner for the rest of a file: a nested template and a regex holding a quote.
  strip("const q = (s) => `'${s.replace(/'/g, `'\\\\''`)}'`;\nconst after = a === b;",
    'const q = (s) => `                             `;\nconst after = a === b;')
  strip('const o = `${ {a: 1}.a }` + `${`x${y}`}`;\nz = p > q', 'const o = `             ` + `          `;\nz = p > q')
  strip("x = `${ '}' }` + w > v", 'x = `        ` + w > v')
  strip('x = `${ /* } */ k }` - w', 'x = `              ` - w')
  strip('x = `${ { k: `${v}` }.k }` > w', `x = \`${' '.repeat(20)}\` > w`)
})

test('escapes: an escaped backtick or dollar never ends the body or opens a hole', () => {
  strip('const q = `a\\`b`; x = y > z', 'const q = `    `; x = y > z')
  strip('const r = `\\${no hole`; z = 1 > 0', 'const r = `          `; z = 1 > 0')
  strip('const s = `a\\\nb`; c = d > e', 'const s = `  \n `; c = d > e')
})

test('a closing brace after a template closes its own block, not a finished hole', () => {
  strip('function f() { return `${a}` }\nconst g = h > i', 'function f() { return `    ` }\nconst g = h > i')
  strip('if (a) { s = `${b}` } else { t = c > d }', 'if (a) { s = `    ` } else { t = c > d }')
})

test('quotes: string bodies are blanked; an unterminated quote ends at its line', () => {
  strip("x = '>' + \"a > b\" + c", "x = ' ' + \"     \" + c")
  strip("const s = 'abc\nconst t = a > b", "const s = '   \nconst t = a > b")
  strip("x = 'it\\'s' > y", "x = '     ' > y")
})

test('an unterminated template keeps the offsets of the source', () => {
  strip('const t = `open', 'const t = `    ')
})
