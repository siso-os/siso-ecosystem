// SPDX-License-Identifier: MIT
// Catches: a share of the work that is not the proved one, so a test that runs on no shard or on two. shard-core/ holds the rule in Rattle:
// proved for up to 64 shards that every item goes to exactly one shard that there is, heaviest first, and that no shard carries more than
// another by more than the heaviest item weighs. inShard asks shard.wasm, the same source without its promises; parseShard reads there.bin, the
// proved program's answer to every index and count there is. Here all three answer the same.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { lowFirst, provedCore } from '../contract/bounded.ts'
import { inShard, parseShard } from '../contract/contract.api.ts'

/** sha256 of the proved program's answers to `ASKED`. Where it runs (Linux x64) it is asked again. */
const PROVED = '3f9b6cd6104f16817e8128ebe40bf806f57432f2d465601c74cf78a25196d4bb'
const KEPT = process.platform === 'linux' && process.arch === 'x64' ? join(import.meta.dirname, 'shard-core', 'shard-linux-x64') : null
/** prove-core.sh puts programs with a planted mistake here: this file must then be red. */
const PROGRAM = process.env['PROGRAM'] ?? KEPT
interface Lot { readonly count: number; readonly weights: readonly number[] }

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
const NAMES = Array.from({ length: 67 * 67 }, (_, k) => [Math.floor(k / 67), k % 67] as const), ASKED = lots(600, 20261224)
const named = NAMES.map(([index, count]) => parseShard(`${String(index)}/${String(count)}`) === null ? 0 : 1)
const sha = (all: Uint8Array): string => createHash('sha256').update(all).digest('hex')
const lot = ({ count, weights }: Lot): number[] => [1, count, ...lowFirst(weights.length, 2), ...weights.flatMap((w) => lowFirst(w, 5))]
const asked = (all: readonly Lot[]): Uint8Array => Uint8Array.from([...NAMES.flatMap((n) => [0, ...n]), ...all.flatMap(lot)])
const file = provedCore(() => readFileSync(join(import.meta.dirname, 'shard-core', 'shard.wasm')))
function proved(program: string, question: Uint8Array): Uint8Array {
  const { status, stdout } = spawnSync(program, { input: question, maxBuffer: 1 << 26, timeout: 20_000 })
  assert.equal(status, 0)
  return new Uint8Array(stdout)
}

test('the shards of a list, and which shards there are, are those of the proved program', () => {
  const ours = file(asked(ASKED))
  assert.deepEqual([...ours.subarray(0, NAMES.length)], named)
  assert.equal(sha(ours), PROVED)
  if (PROGRAM === null) return
  assert.equal(sha(proved(PROGRAM, asked(ASKED))), PROVED)
  const more = asked([...lots(2000, 5), { count: 7, weights: Array.from({ length: 700 }, (_, k) => k * k % 9973) }]) // 700 is more than one byte counts
  assert.equal(sha(proved(PROGRAM, more)), sha(file(more)))
  const heavy = asked([{ count: 3, weights: [5, 1e12, 1] }, { count: 2, weights: [1e12, 0] }])
  assert.deepEqual([...proved(PROGRAM, heavy)], [...named, 0, 0, 0, 1, 2], 'more than 10^12 together is not shared out')
})

test('inShard gives each shard the items that the core gives it', () => {
  for (const { count, weights } of ASKED.slice(0, 40)) {
    const on = file(lot({ count, weights })), items = weights.map((_, k) => k)
    for (let index = 1; index <= count; index++) {
      assert.deepEqual(inShard(items, { index, count }, (k) => weights[k] ?? 0), items.filter((k) => on[k] === index), `${String(index)}/${String(count)}`)
    }
  }
})

test('no item is lost when a weight is endless, no number or below zero; a shard that there is not, or a list too long, is refused', () => {
  const odd = [Infinity, Number.NaN, -5, 1e300, 0.4, 7], items = odd.map((_, k) => k)
  const parts = [1, 2, 3].map((index) => inShard(items, { index, count: 3 }, (k) => odd[k] ?? 0))
  assert.deepEqual(parts, [[0], [3], [1, 2, 4, 5]])
  for (const [index, count] of [[0, 2], [3, 2], [1, 65], [1.5, 64]] as const) assert.throws(() => inShard(items, { index, count }), /no shard/)
  assert.throws(() => inShard(Array.from({ length: 65_536 }, () => 0), { index: 1, count: 1 }), /65536 items/)
  for (const name of ['257/258', '1/257', '256/256', `1/${'9'.repeat(400)}`]) assert.equal(parseShard(name), null, name) // 257 is 1 in one byte
})

test('the kept tables are of the kept source and program', () => {
  const core = join(import.meta.dirname, 'shard-core'), rows = readFileSync(join(core, 'tables.sha256'), 'utf8').trim().split('\n').map((l) => l.split('  '))
  assert.deepEqual(rows.map(([, file]) => file), ['src/main.rt', 'shard-linux-x64', 'tables.txt', 'there.bin'])
  for (const [is, file = ''] of rows) assert.equal(sha(readFileSync(join(core, file))), is, `${file}: KEEP=1 packages/formal/lut-core.sh shard`)
  if (KEPT !== null) assert.equal(spawnSync('bash', [join(import.meta.dirname, 'lut-core.sh'), 'shard'], { timeout: 60_000 }).status, 0, 'the program answers otherwise')
})
