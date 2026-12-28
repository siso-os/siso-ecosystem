// SPDX-License-Identifier: MIT
// One durable directory per resource. Writers never reclaim a lock by age.
// Only the draining side signs completion. Sign after all work at that epoch has stopped.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, parseJson, sha256 } from '../contract/contract.api.ts';

export type CutoverSide = 'legacy' | 'target';
export type CutoverState = 'legacy-owned' | 'draining-legacy' | 'both-disabled' | 'target-owned' | 'draining-target';
export interface OwnershipKeys {
  readonly ledger: Uint8Array;
  readonly legacy: Uint8Array;
  readonly target: Uint8Array;
}
export interface DrainReceipt {
  readonly resourceId: string;
  readonly epoch: number;
  readonly fromSide: CutoverSide;
  readonly signature: string;
}
export interface TargetAttestation {
  readonly kind: 'born-on-target';
  readonly resourceId: string;
  readonly epoch: 1;
  readonly signature: string;
}
export interface OwnershipRecord {
  readonly resourceId: string;
  readonly epoch: number;
  readonly state: CutoverState;
  readonly proof: DrainReceipt | TargetAttestation | null;
  readonly signature: string;
}
export interface CutoverRequest {
  readonly resourceId: string;
  readonly expectedEpoch: number;
  readonly to: CutoverState;
  readonly receipt?: DrainReceipt;
  readonly attestation?: TargetAttestation;
}

function requireValid(ok: boolean, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function checkKeys(keys: OwnershipKeys): void {
  const all = [keys.ledger, keys.legacy, keys.target];
  requireValid(all.every(k => k instanceof Uint8Array && k.byteLength === 32), 'expected three 32-byte keys');
  requireValid(!timingSafeEqual(keys.legacy, keys.target) && !timingSafeEqual(keys.ledger, keys.legacy)
    && !timingSafeEqual(keys.ledger, keys.target), 'ownership keys must be distinct');
}

function mac(key: Uint8Array, ...fields: readonly unknown[]): string {
  requireValid(key instanceof Uint8Array && key.byteLength === 32, 'expected a 32-byte key');
  return createHmac('sha256', key).update(JSON.stringify(fields)).digest('hex');
}

function matches(actual: unknown, expected: string): boolean {
  return typeof actual === 'string' && /^[a-f0-9]{64}$/.test(actual)
    && timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
}

function checkId(id: unknown): asserts id is string {
  requireValid(typeof id === 'string' && id.length > 0 && id.trim() === id, 'invalid resource id');
}

export function signDrainReceipt(key: Uint8Array, resourceId: string, epoch: number, fromSide: CutoverSide): DrainReceipt {
  checkId(resourceId);
  requireValid(Number.isSafeInteger(epoch) && epoch >= 2 && (fromSide === 'legacy' || fromSide === 'target'), 'invalid drain');
  return { resourceId, epoch, fromSide, signature: mac(key, 'drain', resourceId, epoch, fromSide) };
}

/** The ledger authority attests that this resource has never had a previous owner. */
export function signBornOnTarget(key: Uint8Array, resourceId: string): TargetAttestation {
  checkId(resourceId);
  return { kind: 'born-on-target', resourceId, epoch: 1, signature: mac(key, 'born-on-target', resourceId, 1) };
}

function drain(keys: OwnershipKeys, proof: unknown, id: string, epoch: number, side: CutoverSide): DrainReceipt {
  const expected = signDrainReceipt(keys[side], id, epoch, side);
  requireValid(isRecord(proof) && proof['resourceId'] === id && proof['epoch'] === epoch && proof['fromSide'] === side
    && matches(proof['signature'], expected.signature), 'invalid drain receipt');
  return expected;
}

function birth(keys: OwnershipKeys, proof: unknown, id: string): TargetAttestation {
  const expected = signBornOnTarget(keys.ledger, id);
  requireValid(isRecord(proof) && proof['kind'] === expected.kind && proof['resourceId'] === id && proof['epoch'] === 1
    && matches(proof['signature'], expected.signature), 'invalid target attestation');
  return expected;
}

function seal(keys: OwnershipKeys, resourceId: string, epoch: number, state: CutoverState, proof: OwnershipRecord['proof']): OwnershipRecord {
  requireValid(Number.isSafeInteger(epoch) && epoch > 0, 'invalid epoch');
  return { resourceId, epoch, state, proof, signature: mac(keys.ledger, 'ownership', resourceId, epoch, state, proof) };
}

// A drain signed at n is stored at n+1 and carried into ownership at n+2.
// The record MAC also protects initial legacy ownership and intermediate states with no proof.
function verified(keys: OwnershipKeys, raw: unknown, id: string, epoch: number): OwnershipRecord {
  requireValid(isRecord(raw) && raw['resourceId'] === id && raw['epoch'] === epoch, 'stale or missing record');
  const state = raw['state'], p = raw['proof'];
  let proof: OwnershipRecord['proof'] = null;
  switch (state) {
    case 'legacy-owned':
    case 'target-owned':
      if (epoch > 1) proof = drain(keys, p, id, epoch - 2, state === 'legacy-owned' ? 'target' : 'legacy');
      else if (state === 'target-owned') proof = birth(keys, p, id);
      break;
    case 'both-disabled': {
      const side = isRecord(p) && p['fromSide'];
      requireValid(side === 'legacy' || side === 'target', 'missing drain side');
      proof = drain(keys, p, id, epoch - 1, side);
      break;
    }
    case 'draining-legacy':
    case 'draining-target':
      requireValid(epoch > 1, 'invalid draining epoch');
      break;
    default: throw new Error('invalid ownership state');
  }
  const expected = seal(keys, id, epoch, state, proof);
  requireValid(matches(raw['signature'], expected.signature) && JSON.stringify(raw) === JSON.stringify(expected), 'invalid ownership record');
  return expected;
}

/** Pure CAS. Epoch zero means create only. No transition expires or restores an owner on timeout. */
export function transitionOwnership(current: OwnershipRecord | null, q: CutoverRequest, keys: OwnershipKeys): OwnershipRecord {
  checkKeys(keys);
  const { resourceId: id, expectedEpoch: epoch, to, receipt, attestation } = q;
  checkId(id);
  requireValid((current === null ? 0 : current.epoch) === epoch, 'stale epoch');
  if (current === null) {
    requireValid(receipt === undefined && (to === 'target-owned' || (to === 'legacy-owned' && attestation === undefined)), 'invalid initial ownership');
    return seal(keys, id, 1, to, to === 'target-owned' ? birth(keys, attestation, id) : null);
  }
  const { state, proof } = verified(keys, current, id, epoch);
  requireValid(attestation === undefined, 'resource already recorded');
  if (state === 'draining-legacy' || state === 'draining-target') {
    requireValid(to === 'both-disabled', 'both sides must be disabled first');
    return seal(keys, id, epoch + 1, to, drain(keys, receipt, id, epoch, state === 'draining-legacy' ? 'legacy' : 'target'));
  }
  requireValid(receipt === undefined, 'unexpected receipt');
  if (state === 'both-disabled') {
    requireValid(proof !== null && 'fromSide' in proof && to === (proof.fromSide === 'legacy' ? 'target-owned' : 'legacy-owned'), 'wrong destination');
    return seal(keys, id, epoch + 1, to, proof);
  }
  requireValid(to === (state === 'legacy-owned' ? 'draining-legacy' : 'draining-target'), 'owner must drain first');
  return seal(keys, id, epoch + 1, to, null);
}

function owns(record: OwnershipRecord, side: CutoverSide): boolean {
  return (side === 'legacy' && record.state === 'legacy-owned') || (side === 'target' && record.state === 'target-owned');
}

export function admitOwnership(record: unknown, resourceId: string, side: CutoverSide, expectedEpoch: number, keys: OwnershipKeys): boolean {
  try {
    checkKeys(keys);
    checkId(resourceId);
    return owns(verified(keys, record, resourceId, expectedEpoch), side);
  } catch {
    return false;
  }
}

function syncDirectory(dir: string): void {
  const fd = openSync(dir, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function publish(dir: string, record: OwnershipRecord): void {
  const tmp = join(dir, 'pending');
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(record));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(tmp, join(dir, `${record.epoch}.json`));
  syncDirectory(dir);
  // Keep only the current epoch. Losing it must never expose a previous owner.
  if (record.epoch > 1) {
    unlinkSync(join(dir, `${record.epoch - 1}.json`));
    syncDirectory(dir);
  }
}

/**
 * Use a private, durable local directory shared by all callers. Never remove a resource directory.
 * A crash can leave a lock or pending write. Inspect it offline before unlocking.
 * A restored filesystem needs an independent trusted epoch before resuming admission.
 */
export class OwnershipLedger {
  readonly #dir: string;
  readonly #keys: OwnershipKeys;

  constructor(dir: string, keys: OwnershipKeys) {
    checkKeys(keys);
    this.#dir = dir;
    this.#keys = { ledger: Uint8Array.from(keys.ledger), legacy: Uint8Array.from(keys.legacy), target: Uint8Array.from(keys.target) };
  }

  #path(id: string): string {
    checkId(id);
    return join(this.#dir, sha256(JSON.stringify(id)));
  }

  #read(dir: string, id: string): OwnershipRecord | null {
    const entry = lstatSync(dir, { throwIfNoEntry: false });
    if (!entry) return null;
    requireValid(entry.isDirectory(), 'invalid ownership directory');
    const names = readdirSync(dir);
    const name = names[0];
    requireValid(names.length === 1 && name !== undefined, 'missing or ambiguous ownership record');
    const epoch = Number(name.split('.')[0]);
    requireValid(Number.isSafeInteger(epoch) && epoch > 0 && name === `${epoch}.json`, 'invalid epoch file');
    const path = join(dir, name);
    requireValid(lstatSync(path).isFile(), 'invalid ownership file');
    const text = readFileSync(path, 'utf8');
    const record = verified(this.#keys, parseJson(text), id, epoch);
    requireValid(text === JSON.stringify(record), 'corrupt ownership record');
    return record;
  }

  read(resourceId: string): OwnershipRecord | null {
    const dir = this.#path(resourceId);
    const record = this.#read(dir, resourceId);
    requireValid(!lstatSync(`${dir}.lock`, { throwIfNoEntry: false }), 'ownership locked');
    return record;
  }

  /** Pin the caller's epoch. A prior decision never authorizes work at a later epoch. */
  admit(resourceId: string, side: CutoverSide, expectedEpoch: number): boolean {
    try {
      const record = this.read(resourceId);
      return record !== null && record.epoch === expectedEpoch && owns(record, side);
    } catch {
      return false;
    }
  }

  move(q: CutoverRequest): OwnershipRecord {
    const dir = this.#path(q.resourceId), lock = `${dir}.lock`;
    mkdirSync(lock, { mode: 0o700 });
    try {
      const current = this.#read(dir, q.resourceId);
      const next = transitionOwnership(current, q, this.#keys);
      if (current === null) {
        mkdirSync(dir, { mode: 0o700 });
        syncDirectory(this.#dir);
      }
      publish(dir, next);
      return next;
    } finally {
      rmdirSync(lock);
    }
  }
}
