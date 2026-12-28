import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sha256 } from '../../contract/contract.api.ts';
import { IdempotencyLedger } from '../../contract/reliability.api.ts';
import { actionVerification } from '../index.ts';
import {
  EVIDENCE_FAMILIES, RECOVERY_OBJECTS,
  type EvidencePolicy, type EvidenceReceipt, type GateVerdict, type Invariant, type RecoveryManifest, type SabotagePin,
  type EvidenceFamily, type EvidenceTier, type RecoveryObject, type VerificationInput, type VerificationProof,
  type WriteChecks, type WriteIntent, type WriteOutcome, type WriteRequest, type WriteResult, type WriteSender,
} from './index.ts';

const { admitEvidence, canonicalWriteKey, guardWrite, solveVerification, verifyRecovery, verifyWrite } = actionVerification;
const accepted = { verdict: 'ACCEPT', failingInvariantIds: [] };

function rejects(result: VerificationProof, ...ids: string[]): void {
  assert.deepEqual(result, { verdict: 'REJECT', failingInvariantIds: ids });
}

// Simulate truncated and malformed boundary data without weakening the public types.
function corrupt<T>(item: T, key: keyof T, value?: unknown): T {
  if (value !== undefined) return { ...item, [key]: value };
  const damaged = { ...item };
  delete damaged[key];
  return damaged;
}

const approval: GateVerdict = { gateId: 'approve', status: 'PASS', verified: true, receiptId: 'receipt-1' };
const fit: GateVerdict = { ...approval, gateId: 'host', receiptId: 'receipt-2' };
const scope: Invariant = { id: 'scope', gateId: 'approve', test: gate => gate.receiptId === 'receipt-1' };
const closure: Invariant = { id: 'ports', gateId: 'host', test: () => true };
const plan = [scope, closure];
const verdicts = [approval, fit];

test('structured gates and predicates must all pass through the production door', () => {
  assert.deepEqual(solveVerification(plan, { verdicts }), accepted);
  assert.deepEqual(solveVerification(plan.toReversed(), { verdicts: verdicts.toReversed() }), accepted);
  rejects(solveVerification([], { verdicts }), 'plan');
  rejects(solveVerification(plan, { verdicts: [] }), 'ports', 'scope');
  rejects(solveVerification(plan, { verdicts: [fit] }), 'scope');
  rejects(solveVerification(plan, { verdicts: [approval, approval, fit] }), 'scope');
  rejects(solveVerification([...plan, scope], { verdicts }), 'scope');
  rejects(solveVerification([...plan, { ...scope, id: ' ' }], { verdicts }), 'plan');
  rejects(solveVerification([...plan, { ...scope, gateId: '' }], { verdicts }), 'plan');
  rejects(solveVerification([scope], { verdicts }), 'unexpected.host');
});

test('missing fields, prose, overrides, VOID and unverified verdicts cannot pass', () => {
  const solve = (gate: GateVerdict) => solveVerification(plan, { verdicts: [gate, fit] });
  for (const key of ['status', 'verified', 'receiptId'] as const) rejects(solve(corrupt(approval, key)), 'scope');
  rejects(solve(corrupt(approval, 'gateId')), 'scope', 'verdicts');
  rejects(solve({ ...approval, status: 'VOID' }), 'scope');
  rejects(solve({ ...approval, status: 'FAIL' }), 'scope');
  rejects(solve({ ...approval, verified: false }), 'scope');
  rejects(solve({ ...approval, receiptId: 'wrong-subject' }), 'scope');
  rejects(solve(corrupt(approval, 'verified', 'true')), 'scope');
  rejects(solve(corrupt(approval, 'status', 'looks good')), 'scope');
  const forged = { ...approval, override: 'approved' };
  rejects(solve(forged), 'scope');
  rejects(solveVerification(plan, corrupt({ verdicts }, 'verdicts', 'approved')), 'ports', 'scope', 'verdicts');
  const tampered: VerificationInput = { verdicts };
  Reflect.set(tampered, 'override', 'approved');
  rejects(solveVerification(plan, tampered), 'override');
});

test('failed and throwing predicates give the same exact IDs in either order', () => {
  const broken = [
    { ...closure, test: () => { throw new Error('missing port'); } },
    { ...scope, test: () => false },
  ];
  rejects(solveVerification(broken, { verdicts }), 'ports', 'scope');
  rejects(solveVerification(broken.toReversed(), { verdicts: verdicts.toReversed() }), 'ports', 'scope');
  rejects(solveVerification([corrupt(scope, 'test')], { verdicts: [approval] }), 'scope');
  rejects(solveVerification([corrupt(scope, 'test', () => 'true')], { verdicts: [approval] }), 'scope');
});

const subject = { artifactHash: sha256('release'), environment: 'production', tier: 4 } as const;
const policy: EvidencePolicy = { ...subject, nowMs: 100 };
const receipts: EvidenceReceipt[] = EVIDENCE_FAMILIES.map(family => ({
  ...subject, family, receiptId: 'proof-' + family, issuedAtMs: 90, expiresAtMs: 101, passed: true, verified: true, mock: false,
}));

test('all nine families are mandatory by default, even when the other eight have top-tier evidence', () => {
  const expected: EvidenceFamily[] = ['static', 'unit', 'contract', 'mutation', 'privacy', 'perf', 'rollback', 'parity', 'runtime'];
  assert.deepEqual(EVIDENCE_FAMILIES, expected);
  assert.deepEqual(admitEvidence(policy, receipts), accepted);
  assert.deepEqual(admitEvidence(policy, receipts.toReversed()), accepted);
  for (const receipt of receipts) {
    const rest = receipts.filter(entry => entry !== receipt);
    rejects(admitEvidence(policy, rest), receipt.family);
    rejects(admitEvidence(policy, [...receipts, receipt]), receipt.family);
    for (const damage of [
      { passed: false }, { mock: true }, { verified: false }, { tier: 1 as const }, { issuedAtMs: 101 }, { expiresAtMs: 100 },
      { environment: 'staging' }, { artifactHash: sha256('other') }, { receiptId: ' ' }, { issuedAtMs: -1 }, { expiresAtMs: Infinity },
    ]) rejects(admitEvidence(policy, [...rest, { ...receipt, ...damage }]), receipt.family);
  }
});

test('the weakest required family determines the highest admissible tier', () => {
  const tiers: EvidenceTier[] = [1, 2, 3, 4];
  for (const floor of tiers) {
    const mixed = receipts.map(entry => entry.family === 'runtime' ? { ...entry, tier: floor } : entry);
    for (const tier of tiers) {
      const result = admitEvidence({ ...policy, tier }, mixed);
      if (tier <= floor) assert.deepEqual(result, accepted);
      else rejects(result, 'runtime');
    }
  }
});

test('tier subsets are explicit, unique, nonempty and pinned to a time, artifact and environment', () => {
  const small: EvidencePolicy = { ...policy, tier: 1, requiredByTier: { 1: ['static', 'unit'] } };
  const pair = receipts.slice(0, 2);
  assert.deepEqual(admitEvidence(small, pair), accepted);
  assert.deepEqual(admitEvidence({ ...small, nowMs: 90 }, pair), accepted);
  assert.deepEqual(admitEvidence({ ...small, nowMs: 0 }, pair.map(entry => ({ ...entry, issuedAtMs: 0 }))), accepted);
  rejects(admitEvidence({ ...small, tier: 2 }, pair), 'contract', 'mutation', 'parity', 'perf', 'privacy', 'rollback', 'runtime');
  rejects(admitEvidence({ ...small, requiredByTier: { 1: [] } }, pair), 'policy.families');
  rejects(admitEvidence({ ...small, requiredByTier: { 1: ['static', 'static'] } }, pair), 'policy.families');
  rejects(admitEvidence(corrupt(small, 'requiredByTier', { 1: ['other'] }), pair), 'policy.families');
  for (const damage of [{ nowMs: NaN }, { nowMs: -1 }, { environment: '' }, { artifactHash: 'text' }]) {
    rejects(admitEvidence({ ...small, ...damage }, pair), 'policy');
  }
  rejects(admitEvidence(corrupt(small, 'tier', 0), pair), 'policy');
  const unit = pair.at(1);
  assert.ok(unit);
  rejects(admitEvidence(small, [...pair, { ...unit, family: 'privacy', receiptId: 'extra', passed: false }]), 'privacy');
  rejects(admitEvidence(small, [...pair, corrupt(unit, 'family', 'other')]), 'family');
  rejects(admitEvidence(small, pair.map(item => ({ ...item, receiptId: 'same' }))), 'static', 'unit');
  for (const key of ['passed', 'verified', 'mock', 'issuedAtMs', 'expiresAtMs', 'receiptId', 'tier'] as const) {
    rejects(admitEvidence(small, [...pair.slice(0, 1), corrupt(unit, key)]), 'unit');
  }
});

const day = 24 * 3600;
const recovery: RecoveryManifest = {
  maxRecoverySeconds: 60, supportSeconds: day, runtimeOwner: 'worker',
  windows: { code: 7 * day, config: day, secrets: day, schema: day, data: day, donorRevision: day, route: day, connectorCredentials: day },
  stateFence: { boundary: 'queue', writers: ['worker'] },
  rollback: { action: 'restore', receiptId: 'drill-1', verified: true, durationSeconds: 50 },
  healthProbe: { id: 'ready', timeoutSeconds: 10 },
};

test('recovery cannot exceed its independent budget or the shortest of eight rollback windows', () => {
  assert.deepEqual(verifyRecovery(recovery, 60), accepted);
  const objects: RecoveryObject[] = ['code', 'config', 'secrets', 'schema', 'data', 'donorRevision', 'route', 'connectorCredentials'];
  assert.deepEqual(RECOVERY_OBJECTS, objects);
  rejects(verifyRecovery(recovery, 59), 'maxRecoverySeconds');
  rejects(verifyRecovery({ ...recovery, maxRecoverySeconds: 59 }, 60), 'recovery.duration');
  for (const object of RECOVERY_OBJECTS) {
    for (const value of [undefined, Infinity, day - 1]) {
      rejects(verifyRecovery({ ...recovery, windows: corrupt(recovery.windows, object, value) }, 60), 'window.' + object);
    }
  }
  const longer = { ...recovery, supportSeconds: day + 3600 };
  rejects(verifyRecovery(longer, 60), ...RECOVERY_OBJECTS.filter(key => key !== 'code').map(key => 'window.' + key).toSorted());
  const short = { ...recovery, supportSeconds: 1, windows: { ...recovery.windows, data: 59 } };
  rejects(verifyRecovery(short, 60), 'window.data');
});

test('unbounded horizons, dual writers, missing probes and unproven restores block deployment', () => {
  for (const value of [0, -1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    rejects(verifyRecovery(recovery, value), 'recovery.policy');
    const invalid = verifyRecovery({ ...recovery, maxRecoverySeconds: value }, 60);
    assert.equal(invalid.verdict, 'REJECT');
    assert.ok(invalid.failingInvariantIds.includes('maxRecoverySeconds'));
    assert.equal(verifyRecovery({ ...recovery, supportSeconds: value }, 60).verdict, 'REJECT');
  }
  for (const key of ['maxRecoverySeconds', 'supportSeconds', 'rollback', 'stateFence', 'healthProbe'] as const) {
    rejects(verifyRecovery(corrupt(recovery, key), 60), key);
  }
  const { rollback, stateFence, healthProbe } = recovery;
  for (const damage of [{ action: ' ' }, { receiptId: '' }, { verified: false }, { durationSeconds: 0 }, { durationSeconds: NaN }]) {
    rejects(verifyRecovery({ ...recovery, rollback: { ...rollback, ...damage } }, 60), 'rollback');
  }
  for (const damage of [{ boundary: '' }, { writers: [] }, { writers: ['other'] }, { writers: ['worker', 'other'] }]) {
    rejects(verifyRecovery({ ...recovery, stateFence: { ...stateFence, ...damage } }, 60), 'stateFence');
  }
  rejects(verifyRecovery({ ...recovery, runtimeOwner: '' }, 60), 'runtimeOwner', 'stateFence');
  for (const damage of [{ id: '' }, { timeoutSeconds: 0 }, { timeoutSeconds: Infinity }]) {
    rejects(verifyRecovery({ ...recovery, healthProbe: { ...healthProbe, ...damage } }, 60), 'healthProbe');
  }
  rejects(verifyRecovery({ ...recovery, rollback: { ...rollback, durationSeconds: 60 } }, 60), 'recovery.duration');
  rejects(verifyRecovery({ ...recovery, healthProbe: { ...healthProbe, timeoutSeconds: 60 } }, 60), 'recovery.duration');
});

const intent: WriteIntent = { channel: 'external', accountId: 'account-1', operation: 'dispatch', intentId: 'order-1' };
const request: WriteRequest = {
  ...intent, mode: 'write', idempotencyKey: canonicalWriteKey(intent), payload: 'one', payloadHash: sha256('one'),
};

function pin(write: WriteRequest): SabotagePin {
  return { key: write.idempotencyKey, payloadHash: write.payloadHash, status: 'PASS', mutationApplied: true, triggeredCheck: 'payload-drift' };
}

const control = pin(request);
const checks: WriteChecks = { authorized: true, rateAllowed: true, pins: [control] };

test('external and outbox keys bind the exact account, operation and intent without delimiter collisions', () => {
  assert.equal(request.idempotencyKey, sha256('["external","account-1","dispatch","order-1"]'));
  assert.deepEqual(verifyWrite(request, checks), accepted);
  assert.notEqual(canonicalWriteKey({ ...intent, operation: 'a:b', intentId: 'c' }), canonicalWriteKey({ ...intent, operation: 'a', intentId: 'b:c' }));
  for (const key of ['accountId', 'operation', 'intentId', 'channel'] as const) {
    rejects(verifyWrite(corrupt(request, key), checks), 'intent');
    const altered = corrupt(request, key, key === 'channel' ? 'outbox' : 'new');
    rejects(verifyWrite(altered, checks), 'idempotencyKey', 'pin.missing');
  }
  rejects(verifyWrite(corrupt(request, 'idempotencyKey'), checks), 'idempotencyKey');
  rejects(verifyWrite({ ...request, idempotencyKey: 'VOID' }, checks), 'idempotencyKey');
  rejects(verifyWrite(corrupt(request, 'mode'), checks), 'mode');
  rejects(verifyWrite({ ...request, payloadHash: sha256('other') }, checks), 'payloadHash');
  rejects(verifyWrite({ ...request, payload: 'other' }, checks), 'payloadHash', 'pin.digest');
});

test('negative controls require one matching subject, the right digest, a real mutation and the expected failure', () => {
  const other = { ...control, key: 'other' };
  const verify = (...pins: SabotagePin[]) => verifyWrite(request, { ...checks, pins });
  assert.deepEqual(verify(other, control), accepted);
  assert.deepEqual(verify(control, other), accepted);
  rejects(verify(), 'pin.missing');
  rejects(verify(other), 'pin.missing');
  rejects(verify({ ...control, key: 'VOID' }), 'pin.missing');
  rejects(verify(control, control), 'pin.ambiguous');
  rejects(verify({ ...control, payloadHash: sha256('two') }), 'pin.digest');
  rejects(verify({ ...control, status: 'VOID' }), 'pin.void');
  rejects(verify({ ...control, mutationApplied: false }), 'pin.sabotage');
  rejects(verify({ ...control, triggeredCheck: 'unrelated' }), 'pin.sabotage');
});

test('preview, unauthorized, throttled and sabotaged requests cannot claim or replay a key', async () => {
  const store = new IdempotencyLedger<WriteOutcome>({ maxKeys: 10 });
  let calls = 0;
  const send = async (): Promise<WriteOutcome> => { calls++; return 'succeeded'; };
  const deny = async () => {
    for (const damage of [{ authorized: false }, { rateAllowed: false }, { pins: [] }]) {
      const result = await guardWrite(store, request, { ...checks, ...damage }, send);
      assert.equal(result.kind, 'rejected');
    }
  };
  await deny();
  assert.deepEqual(await guardWrite(store, { ...request, mode: 'preview_only' }, checks, send), { kind: 'preview' });
  assert.equal(store.size, 0);
  assert.equal(calls, 0);
  assert.deepEqual(await guardWrite(store, request, checks, send), { kind: 'applied', value: 'succeeded' });
  await deny();
  assert.equal(calls, 1);
});

test('concurrent duplicates write once, identical retries replay and even re-pinned payload drift is refused', async () => {
  const store = new IdempotencyLedger<WriteOutcome>({ maxKeys: 10 });
  const sent: WriteRequest[] = [];
  const send: WriteSender = async bound => { sent.push(bound); return 'succeeded'; };
  const outbox: WriteRequest = { ...request, channel: 'outbox', idempotencyKey: canonicalWriteKey({ ...intent, channel: 'outbox' }) };
  for (const write of [request, outbox]) {
    const run = (entry: WriteRequest): Promise<WriteResult> => guardWrite(store, entry, { ...checks, pins: [pin(entry)] }, send);
    const [first, second] = await Promise.all([run(write), run(write)]);
    assert.deepEqual(first, { kind: 'applied', value: 'succeeded' });
    assert.equal(second.kind, 'conflict');
    assert.deepEqual(await run(write), { kind: 'replayed', value: 'succeeded' });
    assert.equal((await run({ ...write, payload: 'two', payloadHash: sha256('two') })).kind, 'mismatch');
  }
  assert.deepEqual(sent, [request, outbox]);
});

test('a definite failure or lost acknowledgement is retained until reconciliation', async () => {
  for (const outcome of ['failed', 'reconcile'] as const) {
    const store = new IdempotencyLedger<WriteOutcome>({ maxKeys: 10 });
    let calls = 0;
    const attempt = () => guardWrite(store, request, checks, async () => {
      calls++;
      if (outcome === 'reconcile') throw new Error('acknowledgement lost');
      return outcome;
    });
    assert.deepEqual(await attempt(), { kind: 'applied', value: outcome });
    assert.deepEqual(await attempt(), { kind: 'replayed', value: outcome });
    assert.equal(calls, 1);
  }
});
