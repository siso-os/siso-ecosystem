import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { sha256 } from '../../contract/contract.api.ts';
import {
  judge, RECEIPT_SCHEMA, signReceipt, suiteCommitment, type Challenge, type MetricRule,
  type ReceiptBody, type SignedReceipt, type SuiteManifest,
} from './index.ts';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const revision = '1'.repeat(40);
const speed: MetricRule = {
  id: 'p95', unit: 'ms', kind: 'numeric', best: 1000, direction: 'min', tolerance: 150, partnerIds: ['wrong', 'recall'],
};
const recall: MetricRule = {
  id: 'recall', unit: '%', kind: 'semantic', best: 75, direction: 'max', tolerance: 0, partnerIds: [],
};
const wrong: MetricRule = { ...recall, id: 'wrong', unit: 'count', kind: 'hard-zero', best: 0, direction: 'min' };
function suiteOf(count: number): SuiteManifest {
  const cases = Array.from({ length: count }, (_, i) => ({ id: 'B' + String(i + 1).padStart(2, '0'), sha256: sha256('task-' + i) }));
  return { id: 'B' + count, version: 'v2', cases, metrics: [speed, recall, wrong] };
}
const suite = suiteOf(20);
const commitment = suiteCommitment(suite);
function readings(ms: number, quality = 75, errors = 0) {
  return [
    { id: 'p95', unit: 'ms', value: ms, passed: true },
    { id: 'recall', unit: '%', value: quality, passed: true },
    { id: 'wrong', unit: 'count', value: errors, passed: true },
  ];
}
function receipt(change: Partial<ReceiptBody> = {}, previous?: SignedReceipt): SignedReceipt {
  const sequence = (previous?.body.sequence ?? 0) + 1;
  return signReceipt({
    schema: RECEIPT_SCHEMA, suite: commitment, revision, evidenceSha256: sha256('run-' + sequence),
    sequence, previousHead: previous?.witness ?? null, nonce: 'run-' + sequence, metrics: readings(900), ...change,
  }, privateKey);
}
function check(candidate: unknown, ledger: readonly SignedReceipt[] = [], change: Partial<Challenge> = {}) {
  return judge({ publicKey, suite, candidate, ledger, revision, expectedHead: ledger.at(-1)?.witness ?? null, ...change });
}

test('exact metric set, units and every partner must pass, even when the target improves', () => {
  const rows = readings(800);
  const other = { id: 'unrelated', unit: 'ms', value: 12, passed: true };
  assert.deepEqual(check(receipt()), { verdict: 'KEEP', reason: 'improved p95' });
  assert.equal(check(receipt({ metrics: rows.toReversed() })).verdict, 'KEEP');
  for (const metrics of [
    rows.slice(1), rows.slice(0, 2), [...rows, other], [...rows.slice(1), other], [...rows.slice(0, 2), other],
    rows.map(r => ({ ...r, unit: 'ns' })), ...rows.map(fail => rows.map(r => ({ ...r, passed: r !== fail }))),
  ]) assert.equal(check(receipt({ metrics })).verdict, 'REVERT');
  assert.throws(() => suiteCommitment({ ...suite, metrics: [speed, recall] }), /missing partner/);
  assert.equal(check(receipt(), [], { revision: '2'.repeat(40) }).verdict, 'REVERT');
});

test('five 149 ms deteriorations never reset the tolerance, debt relief alone is neutral', () => {
  const ledger: SignedReceipt[] = [];
  for (let i = 1; i <= 5; i++) {
    const candidate = receipt({ metrics: readings(1000 + 149 * i, 75 + i) }, ledger.at(-1));
    const result = check(candidate, ledger);
    assert.equal(result.verdict, i === 1 ? 'KEEP' : 'REVERT');
    if (i !== 1) assert.match(result.reason, /p95/);
    ledger.push(candidate);
  }
  const next = (ms: number) => check(receipt({ metrics: readings(ms, 76) }, ledger.at(-1)), ledger).verdict;
  assert.equal(next(1151), 'REVERT');
  assert.equal(next(1150), 'PASS');
  assert.equal(next(1050), 'PASS');
  assert.equal(next(1000), 'PASS');
  assert.equal(next(999), 'KEEP');
});

test('best tightens only on an accepted run and invariants have no slack in either direction', () => {
  const first = receipt({ metrics: readings(700, 80) });
  for (const metrics of [readings(650, 79.99), readings(650, 80, 1), readings(650, 80, -1), readings(851, 81)]) {
    assert.equal(check(receipt({ metrics }, first), [first]).verdict, 'REVERT');
  }
  assert.equal(check(receipt({ metrics: readings(850, 81) }, first), [first]).verdict, 'KEEP');
  const bad = receipt({ metrics: readings(50, 70) }, first);
  assert.equal(check(receipt({ metrics: readings(699, 80) }, bad), [first, bad]).verdict, 'KEEP');
});

test('an external anchor rejects suffix deletion or a fully re-signed alternate history', () => {
  const a = receipt(), b = receipt({}, a), c = receipt({}, b);
  const pinned = { expectedHead: b.witness };
  assert.equal(check(c, [a, b], pinned).verdict, 'PASS');
  assert.match(check(b, [a], pinned).reason, /head mismatch/);
  assert.match(check(a, [], pinned).reason, /head mismatch/);
  const rewrite = receipt({ metrics: readings(750) }, a);
  assert.match(check(receipt({}, rewrite), [a, rewrite], pinned).reason, /head mismatch/);
  assert.equal(check(c, [b], pinned).verdict, 'REVERT');
  assert.equal(check(c, [b, a], pinned).verdict, 'REVERT');
});

test('every link including the candidate needs the next sequence, prior witness, fresh nonce and trusted signature', () => {
  const a = receipt(), b = receipt({}, a);
  const forged = signReceipt(a.body, generateKeyPairSync('ed25519').privateKey);
  assert.match(check(receipt({}, b), [forged, b]).reason, /signature/);
  assert.match(check(b, [{ ...a, body: { ...a.body, nonce: 'new' } }]).reason, /witness/);
  for (const bad of [
    receipt({ nonce: a.body.nonce }, a), receipt({ sequence: 1 }, a), receipt({ sequence: 3 }, a),
    receipt({ previousHead: null }, a), receipt({ previousHead: '0'.repeat(64) }, a),
    receipt({ metrics: readings(900).slice(1) }, a),
  ]) {
    assert.equal(check(bad, [a]).verdict, 'REVERT');
    assert.equal(check(receipt({}, bad), [a, bad]).verdict, 'REVERT');
  }
  assert.match(check(receipt({ nonce: a.body.nonce }, b), [a, b]).reason, /replayed nonce/);
  assert.equal(check(forged).verdict, 'REVERT');
});

test('suite digest covers every case, metric, partner and version in canonical order', () => {
  for (const n of [20, 32, 40]) {
    const s = suiteOf(n), cases = s.cases.toReversed(), full = suiteCommitment(s);
    const metrics = [wrong, recall, { ...speed, partnerIds: speed.partnerIds.toReversed() }];
    assert.deepEqual(suiteCommitment({ ...s, cases, metrics }), full);
    assert.notEqual(suiteCommitment({ ...s, version: 'v3' }).digest, full.digest);
    assert.notEqual(suiteCommitment({ ...s, metrics: [wrong, recall] }).digest, full.digest);
    assert.notEqual(suiteCommitment({ ...s, cases: cases.map((c, i) => i ? c : { ...c, sha256: sha256('edited') }) }).digest, full.digest);
    assert.throws(() => suiteCommitment({ ...s, cases: cases.slice(1) }), /count/);
    for (const id of ['A01', 'B99', 'B1', 'B02']) {
      assert.throws(() => suiteCommitment({ ...s, cases: cases.map(c => c.id === 'B01' ? { ...c, id } : c) }));
    }
    assert.equal(check(receipt({ suite: full }), [], { suite: s }).verdict, 'KEEP');
  }
  const malformed = suite.cases.map(c => ({ ...c, sha256: 'incomplete' }));
  assert.throws(() => suiteCommitment({ ...suite, cases: malformed }), /digest/);
  assert.throws(() => suiteCommitment({ ...suite, id: 'b20', cases: suite.cases.map(c => ({ ...c, id: c.id.toLowerCase() })) }));
  const larger = suiteOf(40), full = suiteCommitment(larger);
  for (const change of [{ digest: commitment.digest }, { caseCount: 32 }, { version: 'v1' }, { id: 'A40' }]) {
    assert.match(check(receipt({ suite: { ...full, ...change } }), [], { suite: larger }).reason, /suite commitment/);
  }
});

test('invalid trusted policy cannot turn a regression into an improvement', () => {
  for (const bad of [
    { ...wrong, best: 1 }, { ...wrong, direction: 'max' }, { ...wrong, tolerance: 1 }, { ...recall, tolerance: 1 },
    { ...speed, tolerance: -1 }, { ...speed, partnerIds: ['p95'] }, { ...speed, partnerIds: ['wrong', 'wrong'] },
  ] as const) {
    const metrics = suite.metrics.map(m => m.id === bad.id ? bad : m);
    assert.throws(() => suiteCommitment({ ...suite, metrics }));
  }
});
