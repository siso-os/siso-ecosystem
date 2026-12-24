// SPDX-License-Identifier: MIT
// The questions that tell a wrong shard program from the right one (prove-core.sh): every name of a shard up to 66/66, then 400 lots.
import { writeSync } from 'node:fs'

let seed = 7
const next = (n: number): number => {
  seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0
  return ((seed ^ (seed >>> 13)) >>> 0) % n
}
/** An item weighs five bytes, the low one first; every seventh lot has items that are too heavy together. */
const item = (k: number): number[] => [next([2, 4, 256][k % 3] ?? 2), k % 5 === 0 ? next(256) : 0, 0, 0, k % 7 === 0 ? next(256) : 0]
const names = Array.from({ length: 67 * 67 }, (_, k) => [0, Math.floor(k / 67), k % 67])
const lots = Array.from({ length: 400 }, (_, k) => {
  const count = 1 + next(6), items = Array.from({ length: next(20) }, () => item(k))
  return [1, count, items.length, ...items.flat()]
})
writeSync(1, Buffer.from([...names, ...lots].flat()))
