// shape: strict readers for parsed JSON config. A read records a problem (dotted path + why) instead of throwing, so
// one pass reports every mistake; unknown keys are refused so a typo never silently falls back to a default.
import { isRecord, unknownKeys } from './strict-json.ts'

export type Obj = Readonly<Record<string, unknown>>

export interface Shape {
  readonly problems: string[]
  /** `v` as an object with only `allowed` keys (missing and `fallbackEmpty` gives {}, for optional sections). */
  obj(v: unknown, at: string, allowed: readonly string[], fallbackEmpty?: boolean): Obj
  str(o: Obj, k: string, at: string, re: RegExp, fallback?: string): string
  int(o: Obj, k: string, at: string, min: number, max: number, fallback?: number): number
  bool(o: Obj, k: string, at: string, fallback?: boolean): boolean
  strs(o: Obj, k: string, at: string, re: RegExp, max: number): string[]
}

export function shape(): Shape {
  const problems: string[] = []
  const name = (at: string, k: string): string => `${at}${k}`
  return {
    problems,
    obj(v, at, allowed, fallbackEmpty = false) {
      if (v === undefined && fallbackEmpty) return {}
      if (!isRecord(v)) { problems.push(`${at === '' ? 'config' : at.slice(0, -1)}: must be an object`); return {} }
      for (const k of unknownKeys(v, allowed)) problems.push(`${name(at, k)}: unknown key`)
      return v
    },
    str(o, k, at, re, fallback) {
      const v = o[k]
      if (v === undefined) {
        if (fallback !== undefined) return fallback
        problems.push(`${name(at, k)}: required`)
        return ''
      }
      if (typeof v !== 'string' || !re.test(v)) { problems.push(`${name(at, k)}: must be a string matching ${re.source}`); return fallback ?? '' }
      return v
    },
    int(o, k, at, min, max, fallback) {
      const v = o[k]
      if (v === undefined) {
        if (fallback !== undefined) return fallback
        problems.push(`${name(at, k)}: required`)
        return min
      }
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) { problems.push(`${name(at, k)}: must be an integer in ${min}..${max}`); return fallback ?? min }
      return v
    },
    bool(o, k, at, fallback) {
      const v = o[k]
      if (v === undefined) {
        if (fallback !== undefined) return fallback
        problems.push(`${name(at, k)}: required`)
        return false
      }
      if (typeof v !== 'boolean') { problems.push(`${name(at, k)}: must be true or false`); return fallback ?? false }
      return v
    },
    strs(o, k, at, re, max) {
      const v = o[k]
      if (!Array.isArray(v) || v.length === 0 || v.length > max) { problems.push(`${name(at, k)}: must be a list of 1..${max} strings`); return [] }
      const out: string[] = []
      for (const [i, s] of v.entries()) {
        if (typeof s !== 'string' || !re.test(s)) problems.push(`${name(at, k)}[${i}]: must match ${re.source}`)
        else if (out.includes(s)) problems.push(`${name(at, k)}[${i}]: duplicate ${s}`)
        else out.push(s)
      }
      return out
    },
  }
}
