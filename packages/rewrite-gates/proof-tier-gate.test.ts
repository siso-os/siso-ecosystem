import assert from 'node:assert/strict';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { checkProofLedger, checkProofLedgerAt, pathFact, proofRows, proofTierLines } from './proof-tier-gate.ts';
import type { PathFact } from './proof-tier-gate.ts';
import { codes, tempTree } from './test-util.ts';

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id, title: `${id} title`, status: 'WIRED', proofTier: 'UNIT_ONLY', test: `tests/${id}.test.ts`, owner: 'lane-a', ...over,
});
const ledger = (innovations: unknown[], over: Record<string, unknown> = {}) => ({ innovations, owedCeiling: 0, ...over });
const files = (present: Readonly<Record<string, PathFact>>) => (rel: string): PathFact => present[rel] ?? 'missing';
const ALL_TESTS: Readonly<Record<string, PathFact>> = {
  'tests/a.test.ts': 'file', 'tests/b.test.ts': 'file', 'tests/c.test.ts': 'file', 'receipts/c.txt': 'file',
};

test('a ledger whose rows name real tests and honest tiers passes, with a per-tier breakdown', () => {
  const raw = ledger([row('a'), row('b', { proofTier: 'LOOPBACK_PG16' }), row('c', { proofTier: 'LIVE_PROVEN', liveReceipt: 'receipts/c.txt' })]);
  const r = checkProofLedger(raw, files(ALL_TESTS), { required: ['a', 'b'], requireLive: ['c'] });
  assert.equal(r.ok, true, codes(r).join());
  assert.deepEqual(r.stats, { rows: 3, live: 1, UNIT_ONLY: 1, LOOPBACK_PG16: 1, LIVE_PROVEN: 1 });
  assert.deepEqual(proofTierLines(proofRows(raw)), [
    'proof tiers (1/3 live-proven; a green unit or loopback test is not a live proof):',
    '  UNIT_ONLY 1: a',
    '  LOOPBACK_PG16 1: b',
    '  LIVE_PROVEN 1: c (receipts/c.txt)',
  ]);
});

test('planted fake proofs: LIVE_PROVEN without a receipt, with an empty one, or one outside the repo is red', () => {
  const live = (liveReceipt?: string) => ledger([row('c', { proofTier: 'LIVE_PROVEN', ...(liveReceipt === undefined ? {} : { liveReceipt }) })]);
  const facts = files({ ...ALL_TESTS, 'receipts/empty.txt': 'empty', '../elsewhere.txt': 'outside', 'receipts/': 'not-file' });
  for (const receipt of [undefined, '', 'receipts/missing.txt', 'receipts/empty.txt', '../elsewhere.txt', 'receipts/']) {
    assert.deepEqual(codes(checkProofLedger(live(receipt), facts)), ['LIVE_WITHOUT_RECEIPT'], `receipt ${String(receipt)}`);
  }
  // A unit test promoted to a live proof by label alone must not satisfy a cutover's go list.
  const r = checkProofLedger(ledger([row('c')]), files(ALL_TESTS), { requireLive: ['c'] });
  assert.deepEqual(codes(r), ['NOT_LIVE_PROVEN']);
});

test('every row is whole, unique, in a known status and tier, and names a test that exists', () => {
  const r = checkProofLedger(ledger([
    row('a'), row('a'), { id: 'x', title: 'no owner', test: 'tests/a.test.ts', proofTier: 'UNIT_ONLY' },
    row('b', { status: 'DONE' }), row('c', { proofTier: 'PROBABLY_FINE' }), row('gone'),
  ]), files(ALL_TESTS));
  assert.deepEqual(codes(r), ['BAD_STATUS', 'BAD_TIER', 'DUPLICATE_ID', 'ROW_INCOMPLETE', 'TEST_MISSING']);
  assert.deepEqual(codes(checkProofLedger(ledger([row('a', { test: 'tests/a.test.ts' })]), files({ 'tests/a.test.ts': 'empty' }))), ['TEST_MISSING']);
  const soft = checkProofLedger(ledger([row('a', { liveReceipt: 'receipts/c.txt' })]), files(ALL_TESTS));
  assert.deepEqual([soft.ok, codes(soft)], [true, ['RECEIPT_ON_UNPROVEN_TIER']]);
});

test('rows never leave, the ledger is never empty, and owedCeiling is a ratchet that only goes down', () => {
  assert.deepEqual(codes(checkProofLedger(ledger([row('a')]), files(ALL_TESTS), { required: ['a', 'retired-quietly'] })), ['REQUIRED_MISSING']);
  assert.deepEqual(codes(checkProofLedger(ledger([]), files({}))), ['VACUOUS_LEDGER']);
  assert.deepEqual(codes(checkProofLedger([], files({}))), ['LEDGER_UNREADABLE']);
  assert.deepEqual(codes(checkProofLedger(ledger([row('a')], { owedCeiling: 1 }), files(ALL_TESTS))), ['OWED_CEILING_RAISED']);
  assert.equal(checkProofLedger(ledger([row('a')], { owedCeiling: 1 }), files(ALL_TESTS), { owedCeilingMax: 1 }).ok, true);
  for (const bad of [-1, 0.5, '0', null]) {
    assert.deepEqual(codes(checkProofLedger(ledger([row('a')], { owedCeiling: bad }), files(ALL_TESTS))), ['OWED_CEILING_INVALID']);
  }
  assert.deepEqual(codes(checkProofLedger(ledger([row('a')]), files(ALL_TESTS), { owedCount: 1 })), ['OWED_OVER_CEILING']);
});

test('on disk: a receipt is a non-empty regular file inside the repo, and a symlink out of it does not count', () => {
  const outside = tempTree({ 'proof.txt': 'seen on the box' });
  const repo = tempTree({
    'ledger.json': JSON.stringify(ledger([row('a', { test: 'a.test.ts', proofTier: 'LIVE_PROVEN', liveReceipt: 'receipts/a.txt' })])),
    'a.test.ts': 'test', 'receipts/a.txt': 'box receipt', 'receipts/empty.txt': '',
  });
  after(() => { repo.cleanup(); outside.cleanup(); });
  symlinkSync(join(outside.dir, 'proof.txt'), join(repo.dir, 'receipts/escape.txt'));
  symlinkSync(join(repo.dir, 'receipts/a.txt'), join(repo.dir, 'receipts/inside.txt'));
  assert.equal(checkProofLedgerAt(repo.dir, 'ledger.json').ok, true);
  assert.deepEqual([pathFact(repo.dir, 'receipts/a.txt'), pathFact(repo.dir, 'receipts/inside.txt')], ['file', 'file']);
  assert.equal(pathFact(repo.dir, 'receipts/escape.txt'), 'outside');
  assert.equal(pathFact(repo.dir, 'receipts/empty.txt'), 'empty');
  assert.equal(pathFact(repo.dir, 'receipts'), 'not-file');
  assert.equal(pathFact(repo.dir, '../x'), 'outside');
  assert.equal(pathFact(repo.dir, join(outside.dir, 'proof.txt')), 'outside');
  assert.equal(pathFact(repo.dir, 'receipts/none.txt'), 'missing');
  assert.deepEqual(codes(checkProofLedgerAt(repo.dir, 'missing.json')), ['LEDGER_UNREADABLE']);
});
