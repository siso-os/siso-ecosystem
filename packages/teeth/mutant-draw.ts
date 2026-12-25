// A change with more lines to break than a run measures is judged by a draw: one line of every file, then lines from all that are left,
// each as likely as the next. What the change adds and removes decides the draw (`changeSum`), and a line counts by its place among its file's
// lines to break. So the queue draws what the pull request drew, and another commit message or a main that moved buys no second try. The one line
// of each file is known and the rest is a plain random sample, so what the whole change catches at least follows without weights (the exact
// hypergeometric bound).
import { createHash } from 'node:crypto'

interface Line { readonly file: string; readonly place: number }
export interface Draw<T> {
  /** What to measure, in the order given. */
  readonly drawn: readonly T[]
  /** How many files have a line to break, and how many of them have none drawn: only when there are more files than `most`. */
  readonly files: number; readonly missed: number
}
/** The lines in the order the seed gives them, and the first of each file in it. */
function ordered<T extends Line>(lines: readonly T[], seed: string): { readonly first: readonly T[]; readonly rest: readonly T[] } {
  const rank = (l: Line): string => createHash('sha256').update(`${seed}\0${l.file}\0${l.place}`).digest('hex')
  const order = lines.map((l) => ({ l, at: rank(l) })).toSorted((a, b) => (a.at < b.at ? -1 : 1)).map((x) => x.l), seen = new Set<string>()
  const first = new Set(order.filter((l) => !seen.has(l.file) && seen.add(l.file)))
  return { first: [...first], rest: order.filter((l) => !first.has(l)) }
}

/** Every line when `most` holds them all, else `most` of them. */
export function draw<T extends Line>(lines: readonly T[], most: number, seed: string): Draw<T> {
  const files = new Set(lines.map((l) => l.file)).size
  if (lines.length <= most) return { drawn: lines, files, missed: 0 }
  const { first, rest } = ordered(lines, seed), taken = new Set([...first, ...rest].slice(0, most))
  return { drawn: lines.filter((l) => taken.has(l)), files, missed: Math.max(0, files - most) }
}

/** The least part of the whole change, in percent, that its tests catch, wrong for 5 draws in 100 at most. `results` are the lines that were
 *  measured, `left` how many were not. With none left it is the score itself. */
export function atLeast(results: readonly (Line & { readonly caught: boolean })[], left: number, seed: string): number {
  const { first, rest } = ordered(results, seed), caught = (of: readonly { readonly caught: boolean }[]): number => of.filter((l) => l.caught).length
  return ((caught(first) + leastCaught(caught(rest), rest.length, rest.length + left)) / (results.length + left)) * 100
}

/** The fewest caught lines among `all` with which a sample of `size` still shows `seen` or more of them 5 times in 100. */
export function leastCaught(seen: number, size: number, all: number): number {
  const logs = [0]
  for (let i = 1; i <= all; i++) logs.push((logs[i - 1] ?? 0) + Math.log(i))
  const ways = (n: number, k: number): number => (k < 0 || k > n ? -Infinity : (logs[n] ?? 0) - (logs[k] ?? 0) - (logs[n - k] ?? 0))
  const chance = (caught: number): number => {
    let p = 0
    for (let x = seen; x <= size; x++) p += Math.exp(ways(caught, x) + ways(all - caught, size - x) - ways(all, size))
    return p
  }
  let low = seen, high = all - (size - seen) // more caught lines make `seen` likelier: halve the range
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (chance(mid) >= 0.05) high = mid
    else low = mid + 1
  }
  return low
}
