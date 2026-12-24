// SPDX-License-Identifier: MIT
// Catches: a share of the work that is not the proved one, so a test that runs on no shard or on two. shard-core/ holds the rule in Rattle:
// proved for up to 64 shards that every item goes to exactly one shard that there is, heaviest first, and that no shard carries more than
// another by more than the heaviest item weighs. Here inShard, parseShard and the proved program answer the same questions.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { test } from 'node:test'
import { inShard, parseShard, type Shard } from '../contract/contract.api.ts'

/** sha256 of the proved program's answers to `ASKED`. Where it runs (Linux x64) it is asked again; elsewhere the code is held to this. */
const PROVED = '3f9b6cd6104f16817e8128ebe40bf806f57432f2d465601c74cf78a25196d4bb'
const KEPT = process.platform === 'linux' && process.arch === 'x64' ? join(import.meta.dirname, 'shard-core', 'shard-linux-x64') : null
/** prove-core.sh puts programs with a planted mistake here: this file must then be red. */
const PROGRAM = process.env['PROGRAM'] ?? KEPT
interface Lot { readonly count: number; readonly weights: readonly number[] }
type Share = (items: readonly number[], shard: Shard, weight: (k: number) => number) => number[]

/** Lots of items: up to 40, for 1 to 64 shards, often as heavy as one another, now and then very heavy. */
function lots(many: number, start: number): Lot[] {
  let seed = start
  const next = (n: number): number => {
    seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0
    return ((seed ^ (seed >>> 13)) >>> 0) % n
  }
  return Array.from({ length: many }, () => {
    const count = 1 + next([4, 8, 64][next(3)] ?? 4), most = [1, 3, 100, 65_536][next(4)] ?? 1
    return { count, weights: Array.from({ length: next(41) }, () => next(most)) }
  })
}
/** Which shard each item goes to: 0 when none takes it, 255 when more than one does. */
function shared({ count, weights }: Lot, share: Share = inShard): number[] {
  const on = weights.map(() => 0), items = weights.map((_, k) => k)
  for (let index = 1; index <= count; index++) for (const k of share(items, { index, count }, (i) => weights[i] ?? 0)) on[k] = on[k] === 0 ? index : 255
  return on
}
const NAMES = Array.from({ length: 67 * 67 }, (_, k) => [Math.floor(k / 67), k % 67] as const), ASKED = lots(600, 20261224)
const named = NAMES.map(([index, count]) => parseShard(`${String(index)}/${String(count)}`) === null ? 0 : 1)
const digest = (all: readonly number[]): string => createHash('sha256').update(Buffer.from(all)).digest('hex')
/** Five bytes, the low one first. */
const low = (w: number): number[] => Array.from({ length: 5 }, (_, k) => Math.floor(w / 256 ** k) % 256)
function proved(program: string, asked: readonly Lot[]): number[] {
  const input = Buffer.from([...NAMES.flatMap((n) => [0, ...n]), ...asked.flatMap(({ count, weights }) => [1, count, weights.length, ...weights.flatMap(low)])])
  const { status, stdout } = spawnSync(program, { input, maxBuffer: 1 << 26, timeout: 20_000 })
  assert.equal(status, 0)
  return [...stdout]
}

test('the shards of a list, and which shards there are, are those of the proved program', () => {
  const ours = [...named, ...ASKED.flatMap((lot) => shared(lot))]
  if (PROGRAM !== null) {
    assert.deepEqual(proved(PROGRAM, ASKED), ours)
    const more = lots(5000, 5)
    assert.deepEqual(proved(PROGRAM, more), [...named, ...more.flatMap((lot) => shared(lot))])
    const heavy = [{ count: 3, weights: [5, 1e12, 1] }, { count: 2, weights: [1e12, 0] }]
    assert.deepEqual(proved(PROGRAM, heavy), [...named, 0, 0, 0, 1, 2], 'more than 10^12 together is not shared out')
  }
  assert.equal(digest(ours), PROVED)
})

test('a share that forgets an item, gives one twice, or does not take the heaviest first is told apart', () => {
  const right = ASKED.map((lot) => shared(lot).join())
  const wrong: Readonly<Record<string, Share>> = {
    'forgets the last': (items, shard, weight) => inShard(items.slice(0, -1), shard, weight),
    'the first shard takes all': (items, shard, weight) => shard.index === 1 ? [...items] : inShard(items, shard, weight),
    'every nth, whatever it weighs': (items, shard) => inShard(items, shard),
    'the lightest first': (items, shard, weight) => inShard(items, shard, (k) => 65_536 - weight(k)),
    'the later of two as heavy': (items, shard, weight) => inShard(items.toReversed(), shard, weight),
  }
  assert.deepEqual(Object.entries(wrong).filter(([, share]) => ASKED.every((lot, i) => shared(lot, share).join() === right[i])).map(([name]) => name), [])
})
