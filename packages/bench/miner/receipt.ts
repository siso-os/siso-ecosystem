// The public key is pinned by the verifier. A receipt never gets to choose its own trust root.
import { sign, verify, type KeyObject } from 'node:crypto';
import { isRecord, parseStrictJson, sha256, unknownKeys } from '../../contract/contract.api.ts';
import { canonicalJson } from '../../contract/reliability.api.ts';

export const RECEIPT_SCHEMA = 'siso.bench-receipt/2';
export interface Measurement {
  readonly id: string;
  readonly unit: string;
  readonly value: number;
  readonly passed: boolean;
}
export interface Commitment {
  readonly id: string;
  readonly version: string;
  readonly caseCount: number;
  readonly digest: string;
}
export interface ReceiptBody {
  readonly schema: typeof RECEIPT_SCHEMA;
  readonly revision: string;
  /** Digest of the run evidence, including the host profile and raw outputs. */
  readonly evidenceSha256: string;
  readonly suite: Commitment;
  readonly metrics: readonly Measurement[];
  readonly sequence: number;
  readonly previousHead: string | null;
  readonly nonce: string;
}
export interface SignedReceipt {
  readonly body: ReceiptBody;
  readonly witness: string;
  readonly ed25519: string;
}

export function fields(v: unknown, keys: string[]): Record<string, unknown> {
  if (!isRecord(v) || unknownKeys(v, keys).length || keys.some(k => !Object.hasOwn(v, k))) {
    throw new TypeError(`expected exactly ${keys.join(', ')}`);
  }
  return v;
}

export const HEX = /^[a-f0-9]{64}$/;
export function text(v: unknown, pattern = /^\S+$/): string {
  if (typeof v !== 'string' || !pattern.test(v)) throw new TypeError('invalid identifier or digest');
  return v;
}

export function finite(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > Number.MAX_SAFE_INTEGER) throw new TypeError('unsafe metric');
  return v;
}

function positive(v: unknown): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) throw new TypeError('expected positive integer');
  return v;
}

export function byId<T extends { readonly id: string }>(rows: unknown, read: (v: unknown) => T): T[] {
  if (!Array.isArray(rows) || !rows.length) throw new TypeError('expected nonempty set');
  const result = Array.from(rows, read);
  if (new Set(result.map(r => r.id)).size !== result.length) throw new TypeError('duplicate id');
  return result.toSorted((a, b) => a.id < b.id ? -1 : 1);
}

function measurement(v: unknown): Measurement {
  const row = fields(v, ['id', 'unit', 'value', 'passed']);
  const passed = row['passed'];
  if (typeof passed !== 'boolean') throw new TypeError('missing metric result');
  return { id: text(row['id']), unit: text(row['unit']), value: finite(row['value']), passed };
}

function parseBody(v: unknown): ReceiptBody {
  const o = fields(v, ['schema', 'revision', 'evidenceSha256', 'suite', 'metrics', 'sequence', 'previousHead', 'nonce']);
  if (o['schema'] !== RECEIPT_SCHEMA) throw new TypeError('invalid receipt schema');
  const s = fields(o['suite'], ['id', 'version', 'caseCount', 'digest']);
  return {
    schema: RECEIPT_SCHEMA, revision: text(o['revision'], /^[a-f0-9]{40}$/), evidenceSha256: text(o['evidenceSha256'], HEX),
    suite: { id: text(s['id']), version: text(s['version']), caseCount: positive(s['caseCount']), digest: text(s['digest'], HEX) },
    metrics: byId(o['metrics'], measurement), sequence: positive(o['sequence']), nonce: text(o['nonce']),
    previousHead: o['previousHead'] === null ? null : text(o['previousHead'], HEX),
  };
}

export function canonicalBody(body: ReceiptBody): string {
  return canonicalJson(parseBody(body));
}

export function witness(body: ReceiptBody): string {
  return sha256(RECEIPT_SCHEMA + '\0' + canonicalBody(body));
}

// Teeth signs the UTF-8 lowercase hex witness and stores the Ed25519 signature in base64.
export function signReceipt(input: ReceiptBody, key: KeyObject): SignedReceipt {
  if (key.asymmetricKeyType !== 'ed25519' || key.type !== 'private') throw new TypeError('expected Ed25519 private key');
  const body = parseBody(input);
  const hash = witness(body);
  return { body, witness: hash, ed25519: sign(null, Buffer.from(hash), key).toString('base64') };
}

export function decode(input: unknown): unknown {
  if (typeof input !== 'string') return input;
  const parsed = parseStrictJson(input);
  if (!parsed.ok) throw new TypeError(parsed.error);
  return parsed.value;
}

/** Supply original wire text to reject duplicate JSON keys before any lossy decoding. */
export function verifyReceipt(input: unknown, key: KeyObject): SignedReceipt {
  if (key.asymmetricKeyType !== 'ed25519' || key.type !== 'public') throw new TypeError('expected Ed25519 public key');
  const o = fields(decode(input), ['body', 'witness', 'ed25519']);
  const body = parseBody(o['body']);
  const hash = witness(body);
  if (hash !== o['witness']) throw new TypeError('witness mismatch');
  const ed25519 = text(o['ed25519'], /^[A-Za-z0-9+/]{86}==$/);
  const bytes = Buffer.from(ed25519, 'base64');
  if (bytes.toString('base64') !== ed25519 || !verify(null, Buffer.from(hash), key, bytes)) throw new TypeError('invalid signature');
  return { body, witness: hash, ed25519 };
}
