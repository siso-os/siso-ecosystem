// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  admitOwnership, OwnershipLedger, signBornOnTarget, signDrainReceipt, transitionOwnership,
  type CutoverSide, type CutoverState, type DrainReceipt,
} from './index.ts';

const resourceId = 'worker/a';
const initial = { resourceId, expectedEpoch: 0, to: 'legacy-owned' } as const;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'cutover-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keys = { ledger: randomBytes(32), legacy: randomBytes(32), target: randomBytes(32) };
  const ledger = new OwnershipLedger(dir, keys);
  const move = (expectedEpoch: number, to: CutoverState, receipt?: DrainReceipt) =>
    ledger.move({ resourceId, expectedEpoch, to, ...(receipt ? { receipt } : {}) });
  const signed = (epoch: number, side: CutoverSide) => signDrainReceipt(keys[side], resourceId, epoch, side);
  function owner(epoch: number, side: CutoverSide | null) {
    const reopened = new OwnershipLedger(dir, keys);
    assert.equal(reopened.admit(resourceId, 'legacy', epoch), side === 'legacy');
    assert.equal(reopened.admit(resourceId, 'target', epoch), side === 'target');
  }
  function directory() {
    const [name] = readdirSync(dir);
    assert.ok(name);
    return join(dir, name);
  }
  const born = { resourceId, expectedEpoch: 0, to: 'target-owned', attestation: signBornOnTarget(keys.ledger, resourceId) } as const;
  return { dir, directory, keys, ledger, move, signed, owner, born };
}

test('each persisted cutover and rollback step admits at most one side, even after reopening', t => {
  const { ledger, move, signed, owner } = fixture(t);
  assert.equal(ledger.move(initial).epoch, 1);
  owner(1, 'legacy');
  assert.equal(move(1, 'draining-legacy').epoch, 2);
  owner(2, null);
  assert.equal(move(2, 'both-disabled', signed(2, 'legacy')).epoch, 3);
  owner(3, null);
  assert.throws(() => move(3, 'legacy-owned'), /wrong destination/);
  assert.equal(move(3, 'target-owned').epoch, 4);
  owner(4, 'target');
  owner(3, null);
  assert.equal(move(4, 'draining-target').epoch, 5);
  owner(5, null);
  assert.equal(move(5, 'both-disabled', signed(5, 'target')).epoch, 6);
  owner(6, null);
  assert.throws(() => move(6, 'target-owned'), /wrong destination/);
  assert.equal(move(6, 'legacy-owned').epoch, 7);
  owner(7, 'legacy');
  move(7, 'draining-legacy');
  assert.throws(() => move(8, 'both-disabled', signed(2, 'legacy')), /invalid drain/);
  owner(8, null);
});

test('missing and damaged records deny both sides and a lost record cannot be enrolled again', t => {
  const { directory, ledger, move, owner, born } = fixture(t);
  owner(1, null);
  assert.throws(() => move(1, 'draining-legacy'), /stale epoch/);
  ledger.move(initial);
  const file = join(directory(), '1.json');
  for (const text of ['{', 'null', '{}', '{"epoch":1,"state":"legacy-owned"}']) {
    writeFileSync(file, text);
    owner(1, null);
    assert.throws(() => ledger.move(born));
  }
  unlinkSync(file);
  owner(1, null);
  assert.throws(() => ledger.move(born), /missing/);
  assert.throws(() => ledger.move(initial), /missing/);
});

test('only a receipt from the actual draining side for this id and epoch can disable both', t => {
  const { keys, ledger, move, signed, owner } = fixture(t);
  ledger.move(initial);
  move(1, 'draining-legacy');
  const valid = signed(2, 'legacy');
  for (const proof of [
    undefined, signed(2, 'target'), signed(3, 'legacy'),
    signDrainReceipt(keys.legacy, 'worker/b', 2, 'legacy'),
    signDrainReceipt(keys.target, resourceId, 2, 'legacy'),
    { ...valid, signature: '00'.repeat(32) }, { ...valid, signature: valid.signature + 'x' },
  ]) {
    assert.throws(() => move(2, 'both-disabled', proof), /invalid drain/);
    owner(2, null);
  }
  assert.throws(() => move(2, 'target-owned'), /disabled first/);
  move(2, 'both-disabled', valid);
  owner(3, null);
});

test('recheck the stored proof when leaving both-disabled and on every admission', t => {
  const { keys, directory, ledger, move, signed, owner } = fixture(t);
  ledger.move(initial);
  move(1, 'draining-legacy');
  const proof = signed(2, 'legacy');
  const disabled = move(2, 'both-disabled', proof);
  const file = join(directory(), '3.json');
  const forged = { ...proof, signature: 'ff'.repeat(32) };
  writeFileSync(file, JSON.stringify({ ...disabled, proof: forged }));
  assert.throws(() => move(3, 'target-owned'), /invalid drain/);
  owner(3, null);
  writeFileSync(file, JSON.stringify(disabled));
  const enabled = move(3, 'target-owned');
  assert.equal(admitOwnership(enabled, resourceId, 'target', 4, keys), true);
  for (const record of [
    { ...enabled, proof: forged }, { ...enabled, proof: null }, { ...enabled, proof: signed(2, 'target') },
    { ...enabled, signature: '00'.repeat(32) }, { ...enabled, state: 'legacy-owned' }, disabled,
  ]) {
    writeFileSync(join(directory(), '4.json'), JSON.stringify(record));
    owner(4, null);
    owner(3, null);
    assert.equal(admitOwnership(record, resourceId, 'target', 4, keys), false);
  }
});

test('birth on the target requires a signed epoch-one attestation for an unrecorded id', t => {
  const { keys, ledger, born, owner, move, directory } = fixture(t);
  assert.throws(() => move(0, 'target-owned'), /attestation/);
  assert.throws(() => ledger.move({ ...born, attestation: signBornOnTarget(keys.ledger, 'worker/b') }), /attestation/);
  assert.throws(() => ledger.move({ ...born, attestation: signBornOnTarget(keys.target, resourceId) }), /attestation/);
  owner(1, null);
  const record = ledger.move(born);
  owner(1, 'target');
  assert.throws(() => ledger.move(born), /stale epoch/);
  assert.throws(() => ledger.move(initial), /stale epoch/);
  writeFileSync(join(directory(), '1.json'), JSON.stringify({ ...record, proof: null }));
  owner(1, null);
});

test('existing legacy ownership cannot be skipped or replaced by a signed birth', t => {
  const { ledger, born, owner, move } = fixture(t);
  const before = ledger.move(initial);
  assert.throws(() => ledger.move(born), /stale epoch/);
  assert.throws(() => ledger.move({ ...born, expectedEpoch: 1 }), /already recorded/);
  assert.throws(() => move(1, 'target-owned'), /drain first/);
  assert.throws(() => move(1, 'both-disabled'), /drain first/);
  assert.deepEqual(ledger.read(resourceId), before);
  owner(1, 'legacy');
});

test('two independent writers racing on one snapshot cannot both commit and a held lock never expires', t => {
  const { dir, keys, directory, ledger, owner } = fixture(t);
  const other = new OwnershipLedger(dir, keys);
  const snapshot = ledger.move(initial);
  assert.deepEqual(other.read(resourceId), snapshot);
  const request = { resourceId, expectedEpoch: snapshot.epoch, to: 'draining-legacy' } as const;
  const expected = transitionOwnership(snapshot, request, keys);
  assert.deepEqual(ledger.move(request), expected);
  assert.throws(() => other.move(request), /stale epoch/);
  const file = join(directory(), '2.json');
  const before = readFileSync(file);
  mkdirSync(`${directory()}.lock`);
  assert.throws(() => other.move(request), /EEXIST/);
  assert.deepEqual(readFileSync(file), before);
  owner(2, null);
});

test('separate resources have independent epochs and mismatched keys fail closed', t => {
  const { dir, keys, ledger, move } = fixture(t);
  ledger.move(initial);
  ledger.move({ ...initial, resourceId: '../b' });
  move(1, 'draining-legacy');
  assert.equal(ledger.admit('../b', 'legacy', 1), true);
  assert.equal(new OwnershipLedger(dir, { ...keys, ledger: randomBytes(32) }).admit('../b', 'legacy', 1), false);
  assert.throws(() => new OwnershipLedger(dir, { ...keys, legacy: keys.target }), /distinct/);
});

test('publishing each epoch leaves just the current record with owner-only access', t => {
  const { directory, ledger, move } = fixture(t);
  ledger.move(initial);
  const dir = directory();
  assert.deepEqual(readdirSync(dir), ['1.json']);
  assert.equal(statSync(join(dir, '1.json')).mode & 0o777, 0o600);
  move(1, 'draining-legacy');
  assert.deepEqual(readdirSync(dir), ['2.json']);
  assert.equal(statSync(join(dir, '2.json')).mode & 0o777, 0o600);
});

test('an interrupted write or held lock blocks an otherwise valid owner', t => {
  const { directory, ledger, move, owner } = fixture(t);
  ledger.move(initial);
  const dir = directory();
  owner(1, 'legacy');
  for (const partial of ['pending', '.2.json.0123456789ab.tmp']) {
    writeFileSync(join(dir, partial), '{');
    owner(1, null);
    assert.throws(() => move(1, 'draining-legacy'), /ambiguous/);
    unlinkSync(join(dir, partial));
  }
  mkdirSync(`${dir}.lock`);
  owner(1, null);
  assert.throws(() => move(1, 'draining-legacy'), /EEXIST/);
});
