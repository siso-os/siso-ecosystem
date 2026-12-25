// Which files a test answers for itself, for `siso-diff-mutants --direct`. A helper three imports away is not its own;
// a file of its own slice behind the slice's door is, and so is a command it starts by path. When no test at all answers for a file,
// the tests of what imports it do: it was split off, or serves one program, and is tested through that.
import { posix } from 'node:path'
import type { ModuleInfo } from '../host/index.ts'

const DOOR = /(?:^|\/)index\.ts$|\.api\.ts$/
const slice = (f: string): string => /^(?:packages\/)?[^/]+(?=\/)/.exec(f)?.[0] ?? ''

export function directReach(test: string, src: string, files: readonly string[], info: ReadonlyMap<string, ModuleInfo>): Set<string> {
  const out = new Set(files.filter((f) => src.includes(f)))
  for (const { target, names } of info.get(test)?.imports ?? []) {
    out.add(target)
    if (!DOOR.test(target) || slice(target) !== slice(test)) continue
    for (const behind of info.get(target)?.imports ?? []) {
      const given = behind.names === 'all' ? [...info.get(behind.target)?.exports.keys() ?? []] : behind.names
      if (names === 'all' || names.some((n) => given.includes(n))) out.add(behind.target)
    }
  }
  // A program beside the test, by its parts: join(import.meta.dirname, '../bin', 'pay.ts').
  for (const m of src.matchAll(/\b(?:join|resolve)\(import\.meta\.dirname,((?:\s*(['"])[^'"]+\2,?)+)\s*\)/g)) {
    out.add(posix.join(posix.dirname(test), ...[...(m[1] ?? '').matchAll(/['"]([^'"]+)['"]/g)].map((p) => p[1] ?? '')))
  }
  for (const m of src.matchAll(/(['"`])(\.{1,2}\/[^'"`\s]+\.[cm]?tsx?)\1/g)) out.add(posix.join(posix.dirname(test), m[2] ?? ''))
  return out
}

/** The tests that measure a file: those that answer for it, or else those that answer for the nearest files that import it. */
export function measuredBy(reach: ReadonlyMap<string, ReadonlySet<string>>, info: ReadonlyMap<string, ModuleInfo>): (file: string) => string[] {
  const users = new Map<string, string[]>(), known = new Map<string, string[]>()
  for (const [f, m] of info) for (const { target } of m.imports) users.set(target, [...users.get(target) ?? [], f])
  const look = (file: string): string[] => {
    const seen = new Set([file])
    for (let near = [file]; near.length > 0;) {
      const tests = [...reach].flatMap(([t, own]) => (near.some((f) => own.has(f)) ? [t] : []))
      if (tests.length > 0) return tests
      near = [...new Set(near.flatMap((f) => users.get(f) ?? []))].filter((f) => !seen.has(f))
      for (const f of near) seen.add(f)
    }
    return []
  }
  return (file) => known.get(file) ?? known.set(file, look(file)).get(file) ?? []
}
