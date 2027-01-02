import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDbMerkle, diffDbMerkle, parseDbSnapshot } from './index.ts';

test('equiv planted regression: reversing two DB rows with distinct UUIDs keeps unchanged DB equal', () => {
  const u1 = '11111111-1111-4111-8111-111111111111';
  const u2 = '22222222-2222-4222-8222-222222222222';
  const rowA = { id: u1, item: 'espresso', cents: 450, created_at: '2026-01-01T00:00:00Z' };
  const rowB = { id: u2, item: 'matcha', cents: 650, created_at: '2026-01-02T00:00:00Z' };

  const forward = buildDbMerkle({ orders: [rowA, rowB] });
  const reversed = buildDbMerkle({ orders: [rowB, rowA] });
  assert.equal(diffDbMerkle(forward, reversed).equal, true, 'row reversal must not trigger false DB drift');
  assert.equal(forward.rootHash, reversed.rootHash);

  // Also invariant under fresh alpha-renamed UUIDs + reversed row order simultaneously
  const freshReversed = buildDbMerkle({
    orders: [
      { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', item: 'matcha', cents: 650, created_at: '2026-12-10T01:00:00Z' },
      { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', item: 'espresso', cents: 450, created_at: '2026-12-10T02:00:00Z' },
    ],
  });
  assert.equal(diffDbMerkle(forward, freshReversed).equal, true);
  assert.equal(forward.rootHash, freshReversed.rootHash);
});

test('equiv multi-table FK invariance: reversed rows + fresh UUIDs match, while rewired FK fails', () => {
  const o1 = '11111111-1111-4111-8111-111111111111';
  const o2 = '22222222-2222-4222-8222-222222222222';
  const p1 = '33333333-3333-4333-8333-333333333333';
  const p2 = '44444444-4444-4444-8444-444444444444';

  const left = buildDbMerkle({
    orders: [
      { id: o1, sku: 'A' },
      { id: o2, sku: 'B' },
    ],
    payments: [
      { id: p1, order_id: o1, cents: 500 },
      { id: p2, order_id: o2, cents: 900 },
    ],
  });

  const o1b = 'aaaa1111-1111-4111-8111-111111111111';
  const o2b = 'bbbb2222-2222-4222-8222-222222222222';
  const p1b = 'cccc3333-3333-4333-8333-333333333333';
  const p2b = 'dddd4444-4444-4444-8444-444444444444';
  const rightSame = buildDbMerkle({
    orders: [
      { id: o2b, sku: 'B' },
      { id: o1b, sku: 'A' },
    ],
    payments: [
      { id: p2b, order_id: o2b, cents: 900 },
      { id: p1b, order_id: o1b, cents: 500 },
    ],
  });
  assert.equal(diffDbMerkle(left, rightSame).equal, true);

  // Rewire FK: payment 900 now points to sku A instead of sku B -> MUST fail
  const rightRewired = buildDbMerkle({
    orders: [
      { id: o2b, sku: 'B' },
      { id: o1b, sku: 'A' },
    ],
    payments: [
      { id: p2b, order_id: o1b, cents: 900 },
      { id: p1b, order_id: o2b, cents: 500 },
    ],
  });
  const diff = diffDbMerkle(left, rightRewired);
  assert.equal(diff.equal, false);
  assert.ok(diff.changedTables.includes('payments'));
});

test('parseDbSnapshot rejects JSON primitives like 42, arrays, and non-object rows', () => {
  assert.throws(() => parseDbSnapshot(42, 'num.json'), /expected a JSON object/);
  assert.throws(() => parseDbSnapshot(null, 'null.json'), /expected a JSON object/);
  assert.throws(() => parseDbSnapshot([], 'arr.json'), /expected a JSON object/);
  assert.throws(() => parseDbSnapshot({ orders: 'not-array' }, 'bad.json'), /expected an array/);
  assert.throws(() => parseDbSnapshot({ orders: [42] }, 'badrow.json'), /expected a row object/);
});
