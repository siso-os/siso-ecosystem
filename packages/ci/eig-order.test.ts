import assert from 'node:assert/strict';
import { test } from 'node:test';
import { orderByEig, type EigCandidate } from './eig-order.ts';

const ids = (candidates: readonly EigCandidate[], changed: readonly string[] = []): readonly string[] =>
  orderByEig(candidates, changed).map((s) => s.item.id);
const near = (candidate: Partial<EigCandidate>, changed: string): boolean => {
  const [scored] = orderByEig([{ id: 'x', durationMs: 1, ...candidate }], [changed]);
  const [plain] = orderByEig([{ id: 'x', durationMs: 1, ...candidate }], []);
  assert.ok(scored && plain);
  return scored.eigPerMs === plain.eigPerMs * 4;
};

test('the score is the smoothed failure rate over the time a check takes', () => {
  const score = (c: Partial<EigCandidate>): number | undefined => orderByEig([{ id: 'x', durationMs: 1, ...c }], [])[0]?.eigPerMs;
  assert.equal(score({}), 1 / 11, 'no history');
  assert.equal(score({ failures: 8, runs: 10 }), 9 / 21);
  assert.equal(score({ runs: 100 }), 1 / 111);
  assert.equal(score({ failures: 3 }), 4 / 14, 'failures without a run count are runs too');
  assert.equal(score({ durationMs: 100 }), 1 / 1100);
});

test('the likeliest failure per millisecond goes first, ties go to the shorter check and then by id, and nothing is dropped', () => {
  assert.deepEqual(ids([
    { id: 'slow', durationMs: 60_000, runs: 80 },
    { id: 'flaky', durationMs: 250, failures: 6, runs: 10 },
    { id: 'middling', durationMs: 12_000, failures: 4, runs: 20 },
  ]), ['flaky', 'middling', 'slow']);
  assert.deepEqual(ids([{ id: 'c', durationMs: 5 }, { id: 'a', durationMs: 5 }, { id: 'b', durationMs: 5 }]), ['a', 'b', 'c']);
  assert.deepEqual(ids([{ id: 'a', durationMs: 4, failures: 0, runs: 1 }, { id: 'b', durationMs: 1, failures: 0, runs: 37 }]), ['b', 'a'],
    '1/12 over 4 ms and 1/48 over 1 ms are one score: the shorter first');
});

test('a check near the change is worth four times as much', () => {
  assert.equal(near({ id: 'a/one.test.ts' }, 'a/one.ts'), true, 'the test of a changed file');
  assert.equal(near({ id: 'a/one.test.ts' }, './a/two.ts'), true, 'beside a changed file');
  assert.equal(near({ id: 'a\\one.test.ts' }, 'a/two.ts'), true, 'a Windows path');
  assert.equal(near({ id: 'whole suite', touchedFiles: ['b/z.ts', './a/one.ts'] }, 'a/one.ts'), true, 'says it touches it');
  assert.equal(near({ id: 'a/one.test.ts' }, 'b/one.ts'), false);
  assert.equal(near({ id: 'one.test.ts' }, 'two.ts'), false, 'the root is no neighbourhood');
  assert.equal(near({ id: '/one.test.ts' }, 'two.ts'), false, 'a slash at index 0 is the root as well');
  assert.deepEqual(ids([{ id: 'b/x.test.ts', durationMs: 1 }, { id: 'a/x.test.ts', durationMs: 3 }], ['a/y.ts']), ['a/x.test.ts', 'b/x.test.ts']);
});
