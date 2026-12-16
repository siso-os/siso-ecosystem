// strict-json: the parser for untrusted JSON (release configs, release manifests, deploy state). JSON.parse keeps the
// LAST of two duplicate keys, so `{"killSwitch": true, ..., "killSwitch": false}` silently clears a kill switch; this
// parser refuses duplicates, refuses the prototype-shaped keys (__proto__, constructor, prototype), caps nesting depth
// and returns plain null-prototype-free objects built with defineProperty. It never throws: problems come back as data.
import { err, ok, type Parsed } from './index.ts'

export const JSON_LIMITS = { maxDepth: 64, maxBytes: 4 * 1024 * 1024 } as const
const BANNED_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

class JsonError extends Error {}

/** Parse `text` as JSON with duplicate keys, banned keys and over-deep nesting refused. */
export function parseStrictJson(text: string, limits: { maxDepth?: number; maxBytes?: number } = {}): Parsed<unknown> {
  const maxDepth = limits.maxDepth ?? JSON_LIMITS.maxDepth
  const maxBytes = limits.maxBytes ?? JSON_LIMITS.maxBytes
  if (Buffer.byteLength(text, 'utf8') > maxBytes) return err(`json: ${Buffer.byteLength(text, 'utf8')} bytes is over the ${maxBytes}-byte cap`)
  let i = 0
  const fail = (m: string): never => { throw new JsonError(`json: ${m} at offset ${i}`) }
  const ws = (): void => { while (i < text.length && ' \t\n\r'.includes(text[i] ?? '')) i++ }
  const str = (): string => {
    if (text[i] !== '"') fail('expected a string')
    i++
    let out = ''
    while (i < text.length) { // each pass consumes at least one character
      const c = text[i]
      if (c === undefined) return fail('unterminated string')
      if (c === '"') { i++; return out }
      if (c < ' ') fail('control character in string')
      if (c !== '\\') { out += c; i++; continue }
      const e = text[i + 1]
      i += 2
      if (e === 'u') {
        const hex = text.slice(i, i + 4)
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('bad \\u escape')
        out += String.fromCharCode(Number.parseInt(hex, 16))
        i += 4
      } else {
        const map: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }
        const m = e === undefined ? undefined : map[e]
        if (m === undefined) fail('bad escape')
        else out += m
      }
    }
    return fail('unterminated string')
  }
  const value = (depth: number): unknown => {
    if (depth > maxDepth) fail(`nesting deeper than ${maxDepth}`)
    ws()
    const c = text[i]
    if (c === '{') {
      i++
      const obj: Record<string, unknown> = {}
      const seen = new Set<string>()
      ws()
      if (text[i] === '}') { i++; return obj }
      while (i < text.length) { // each member consumes input
        ws()
        const k = str()
        if (BANNED_KEYS.has(k)) fail(`key "${k}" is refused`)
        if (seen.has(k)) fail(`duplicate key "${k}"`)
        seen.add(k)
        ws()
        if (text[i] !== ':') fail('expected ":"')
        i++
        Object.defineProperty(obj, k, { value: value(depth + 1), enumerable: true, writable: true, configurable: true })
        ws()
        if (text[i] === ',') { i++; continue }
        if (text[i] === '}') { i++; return obj }
        fail('expected "," or "}"')
      }
      return fail('unterminated object')
    }
    if (c === '[') {
      i++
      const arr: unknown[] = []
      ws()
      if (text[i] === ']') { i++; return arr }
      while (i < text.length) { // each element consumes input
        arr.push(value(depth + 1))
        ws()
        if (text[i] === ',') { i++; continue }
        if (text[i] === ']') { i++; return arr }
        fail('expected "," or "]"')
      }
      return fail('unterminated array')
    }
    if (c === '"') return str()
    if (text.startsWith('true', i)) { i += 4; return true }
    if (text.startsWith('false', i)) { i += 5; return false }
    if (text.startsWith('null', i)) { i += 4; return null }
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i, i + 64))
    if (!m) return fail('unexpected token')
    i += m[0].length
    const n = Number(m[0])
    if (!Number.isFinite(n)) fail('number out of range')
    return n
  }
  try {
    const v = value(0)
    ws()
    if (i !== text.length) fail('trailing characters')
    return ok(v)
  } catch (e) {
    if (e instanceof JsonError) return err(e.message)
    if (e instanceof RangeError) return err('json: too deeply nested')
    throw e
  }
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Names of keys in `v` that are not in `allowed` (an unknown key is a typo or an attack, never ignored). */
export const unknownKeys = (v: Record<string, unknown>, allowed: readonly string[]): string[] => Object.keys(v).filter((k) => !allowed.includes(k))
