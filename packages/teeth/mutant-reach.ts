// Which files a test answers for itself, for `siso-diff-mutants --direct`. A helper three imports away is not its own;
// a file of its own slice behind the slice's door is, and so is a command it starts by path.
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
  for (const m of src.matchAll(/(['"`])(\.{1,2}\/[^'"`\s]+\.[cm]?tsx?)\1/g)) out.add(posix.join(posix.dirname(test), m[2] ?? ''))
  return out
}
