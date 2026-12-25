// The draw takes a line of every file and the same lines each time, and the bound it gives is wrong for 5 draws in 100 at most.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { atLeast, draw, leastCaught } from './mutants.api.ts'

const lines = (sizes: Readonly<Record<string, number>>): { file: string; place: number }[] =>
  Object.entries(sizes).flatMap(([file, n]) => Array.from({ length: n }, (_, i) => ({ file, place: i + 1 })))

test('a draw: every line when they fit, else a line of every file, the same for the same seed, in the order given', () => {
  const all = lines({ a: 300, b: 1, c: 60, z: 2 }), one = draw(all, 100, 'x')
  assert.deepEqual(draw(all, all.length, 'x'), { drawn: all, files: 4, missed: 0 })
  assert.equal(one.drawn.length, 100); assert.deepEqual(new Set(one.drawn.map((l) => l.file)), new Set(['a', 'b', 'c', 'z']))
  assert.deepEqual(one.drawn, all.filter((l) => one.drawn.includes(l)))
  assert.deepEqual(draw(all, 100, 'x'), one); assert.notDeepEqual(draw(all, 100, 'y').drawn, one.drawn)
  assert.deepEqual([draw(all, 3, 'x').drawn.length, draw(all, 3, 'x').missed, draw(all, 4, 'x').missed], [3, 1, 0])
  const seen = new Set(Array.from({ length: 200 }, (_, i) => draw(all, 100, `${i}`).drawn).flat())
  assert.equal(seen.size, all.length, 'no line is out of reach')
})

/** Pascal's triangle: the ways to take k of n, without the logarithms under test. */
const ways = (n: number, k: number): number => {
  let row = [1]
  for (let i = 0; i < n; i++) row = [1, ...row.slice(1).map((v, j) => v + (row[j] ?? 0)), 1]
  return row[k] ?? 0
}
test('the bound: for any number of caught lines it claims too much in at most 5 draws of 100, and it is the best that does', () => {
  const all = 40, size = 15, chance = (caught: number, x: number): number => (ways(caught, x) * ways(all - caught, size - x)) / ways(all, size)
  const claims = Array.from({ length: size + 1 }, (_, x) => leastCaught(x, size, all))
  const wrong = Array.from({ length: all + 1 }, (_, caught) => claims.reduce((p, c, x) => p + (c > caught ? chance(caught, x) : 0), 0))
  assert.ok(wrong.every((p) => p < 0.05 + 1e-9), `${Math.max(...wrong)}`); assert.ok(Math.max(...wrong) > 0.04)
  assert.deepEqual(claims, claims.toSorted((a, b) => a - b))
  assert.deepEqual([leastCaught(15, 15, 15), leastCaught(9, 15, 15), leastCaught(0, 0, 30), leastCaught(0, 15, 40)], [15, 9, 0, 0])
})

test('the whole change: a draw proves less than it scores, and a full measurement exactly its score', () => {
  const all = lines({ a: 500, b: 100, c: 5 }), judged = draw(all, 400, 's').drawn.map((l) => ({ ...l, caught: l.place % 10 !== 0 }))
  const bound = atLeast(judged, 205, 's'), score = (judged.filter((l) => l.caught).length / 400) * 100
  assert.ok(bound < score && bound > score - 3, `${bound} of ${score}`)
  // The known line of a file is the one the same seed drew first: the bound may not take another line for it.
  const some = lines({ a: 20 }), known = draw(some, 1, 's').drawn[0]
  assert.equal(atLeast(some.map((l) => ({ ...l, caught: l !== known })), 20, 's'), (leastCaught(19, 19, 39) / 40) * 100)
  assert.equal(atLeast(lines({ a: 10 }).map((l) => ({ ...l, caught: l.place > 2 })), 0, 's'), 80)
})
