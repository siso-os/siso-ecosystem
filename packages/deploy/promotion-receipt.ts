// Exclusive-create, SHA-bound promotion receipt writer and verifier.
// Binds commit SHA, denominator key-set digest (keysSha256), gate failure counter === 0, freshness age cap,
// and rejects future-dated timestamps and overwrites.
import { closeSync, constants as fsConstants, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isRecord, parseStrictJson, sha256, unknownKeys } from '../contract/contract.api.ts';

export const PROMOTION_RECEIPT_SCHEMA = 'siso.promotion-receipt/1';
export const DEFAULT_MAX_FUTURE_SKEW_MS = 60_000;

const SHA40_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ALLOWED_RECEIPT_KEYS = [
  'schema',
  'sha',
  'producedAtMs',
  'gateFailures',
  'keysSha256',
  'denominatorCount',
  'env',
  'signer',
] as const;

export interface PromotionReceipt {
  readonly schema: typeof PROMOTION_RECEIPT_SCHEMA;
  readonly sha: string;
  readonly producedAtMs: number;
  readonly gateFailures: number;
  readonly keysSha256: string;
  readonly denominatorCount: number;
  readonly env?: string;
  readonly signer?: string;
}

export interface PromotionReceiptExpectation {
  readonly sha: string;
  readonly nowMs: number;
  readonly maxAgeMs: number;
  readonly expectedKeysSha256: string;
  readonly maxFutureSkewMs?: number;
}

export interface PromotionReceiptVerdict {
  readonly allow: boolean;
  readonly reasons: readonly string[];
}

export type ExclusiveWriteResult =
  | { readonly ok: true; readonly path: string; readonly bytes: number }
  | { readonly ok: false; readonly reason: 'already-exists' | 'invalid-receipt' | 'io-error'; readonly detail: string };

/** Compute a deterministic SHA-256 digest over a sorted, duplicate-free denominator key list. */
export function computeKeysSha256(keys: readonly string[]): string {
  if (keys.length === 0) throw new TypeError('denominator keys list must not be empty');
  const seen = new Set<string>();
  for (const key of keys) {
    if (typeof key !== 'string' || key.length === 0) {
      throw new TypeError('denominator key must be a non-empty string');
    }
    if (seen.has(key)) throw new TypeError(`duplicate denominator key: ${key}`);
    seen.add(key);
  }
  return sha256(JSON.stringify([...keys].toSorted()));
}

function validateReceiptShape(raw: unknown): { readonly ok: true; readonly value: PromotionReceipt } | { readonly ok: false; readonly reasons: readonly string[] } {
  if (!isRecord(raw)) return { ok: false, reasons: ['receipt must be a JSON object'] };
  const extra = unknownKeys(raw, ALLOWED_RECEIPT_KEYS);
  const reasons: string[] = [];
  if (extra.length > 0) reasons.push(`unknown receipt fields: ${extra.join(', ')}`);
  if (raw['schema'] !== PROMOTION_RECEIPT_SCHEMA) reasons.push(`schema must be ${PROMOTION_RECEIPT_SCHEMA}`);
  if (typeof raw['sha'] !== 'string' || !SHA40_RE.test(raw['sha'])) reasons.push('sha must be a 40-char lowercase hex commit SHA');
  if (typeof raw['producedAtMs'] !== 'number' || !Number.isSafeInteger(raw['producedAtMs']) || raw['producedAtMs'] < 0) {
    reasons.push('producedAtMs must be a non-negative safe integer');
  }
  if (typeof raw['gateFailures'] !== 'number' || !Number.isSafeInteger(raw['gateFailures'])) {
    reasons.push('gateFailures must be a finite integer');
  }
  if (typeof raw['keysSha256'] !== 'string' || !SHA256_RE.test(raw['keysSha256'])) {
    reasons.push('keysSha256 must be a 64-char lowercase hex SHA-256 digest');
  }
  if (typeof raw['denominatorCount'] !== 'number' || !Number.isSafeInteger(raw['denominatorCount']) || raw['denominatorCount'] <= 0) {
    reasons.push('denominatorCount must be a positive safe integer');
  }
  if (raw['env'] !== undefined && typeof raw['env'] !== 'string') reasons.push('env must be a string when present');
  if (raw['signer'] !== undefined && typeof raw['signer'] !== 'string') reasons.push('signer must be a string when present');
  if (reasons.length > 0) return { ok: false, reasons };

  const base: PromotionReceipt = {
    schema: PROMOTION_RECEIPT_SCHEMA,
    sha: raw['sha'] as string,
    producedAtMs: raw['producedAtMs'] as number,
    gateFailures: raw['gateFailures'] as number,
    keysSha256: raw['keysSha256'] as string,
    denominatorCount: raw['denominatorCount'] as number,
    ...(typeof raw['env'] === 'string' ? { env: raw['env'] } : {}),
    ...(typeof raw['signer'] === 'string' ? { signer: raw['signer'] } : {}),
  };
  return { ok: true, value: base };
}

/** Verify a parsed promotion receipt purely against expected commit SHA, denominator digest, gate counter, and freshness window. */
export function verifyPromotionReceipt(raw: unknown, expected: PromotionReceiptExpectation): PromotionReceiptVerdict {
  const parsed = validateReceiptShape(raw);
  if (!parsed.ok) return { allow: false, reasons: parsed.reasons };
  const receipt = parsed.value;
  const reasons: string[] = [];

  if (!SHA40_RE.test(expected.sha)) reasons.push('expected sha must be a 40-char lowercase hex commit SHA');
  if (!SHA256_RE.test(expected.expectedKeysSha256)) reasons.push('expectedKeysSha256 must be a 64-char lowercase hex SHA-256 digest');
  if (!Number.isFinite(expected.nowMs)) reasons.push('nowMs must be finite');
  if (!Number.isFinite(expected.maxAgeMs) || expected.maxAgeMs <= 0) reasons.push('maxAgeMs must be positive and finite');
  const maxFutureSkewMs = expected.maxFutureSkewMs ?? DEFAULT_MAX_FUTURE_SKEW_MS;
  if (!Number.isFinite(maxFutureSkewMs) || maxFutureSkewMs < 0) reasons.push('maxFutureSkewMs must be finite and non-negative');

  if (receipt.sha !== expected.sha) {
    reasons.push(`sha mismatch: receipt=${receipt.sha} expected=${expected.sha}`);
  }
  if (receipt.gateFailures !== 0) {
    reasons.push(`gateFailures must be 0, got ${receipt.gateFailures}`);
  }
  if (receipt.keysSha256 !== expected.expectedKeysSha256) {
    reasons.push(`denominator keysSha256 mismatch: receipt=${receipt.keysSha256} expected=${expected.expectedKeysSha256}`);
  }

  if (Number.isFinite(expected.nowMs) && Number.isFinite(maxFutureSkewMs) && maxFutureSkewMs >= 0) {
    if (receipt.producedAtMs > expected.nowMs + maxFutureSkewMs) {
      reasons.push(`future-dated receipt: producedAtMs=${receipt.producedAtMs} > nowMs+skew=${expected.nowMs + maxFutureSkewMs}`);
    }
  }
  if (Number.isFinite(expected.nowMs) && Number.isFinite(expected.maxAgeMs) && expected.maxAgeMs > 0) {
    const ageMs = expected.nowMs - receipt.producedAtMs;
    if (ageMs > expected.maxAgeMs) {
      reasons.push(`expired receipt: ageMs=${ageMs} > maxAgeMs=${expected.maxAgeMs}`);
    }
  }

  return { allow: reasons.length === 0, reasons };
}

/** Atomically create a promotion receipt with O_CREAT | O_EXCL so an existing receipt can never be overwritten. */
export function writePromotionReceiptExclusive(filePath: string, receipt: PromotionReceipt): ExclusiveWriteResult {
  const checked = validateReceiptShape(receipt);
  if (!checked.ok) {
    return { ok: false, reason: 'invalid-receipt', detail: checked.reasons.join('; ') };
  }
  const encoded = `${JSON.stringify(checked.value, null, 2)}\n`;
  let fd: number | undefined;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    fd = openSync(filePath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
    writeFileSync(fd, encoded, 'utf8');
    fsyncSync(fd);
    return { ok: true, path: filePath, bytes: Buffer.byteLength(encoded, 'utf8') };
  } catch (e) {
    const code = isRecord(e) && typeof e['code'] === 'string' ? e['code'] : undefined;
    if (code === 'EEXIST') {
      return { ok: false, reason: 'already-exists', detail: `promotion receipt already exists at ${filePath}` };
    }
    return { ok: false, reason: 'io-error', detail: e instanceof Error ? e.message : String(e) };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Read, strictly parse, and verify a promotion receipt file from disk. */
export function verifyPromotionReceiptFile(filePath: string, expected: PromotionReceiptExpectation): PromotionReceiptVerdict {
  let rawText: string;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch (e) {
    return { allow: false, reasons: [`cannot read receipt: ${e instanceof Error ? e.message : String(e)}`] };
  }
  const parsed = parseStrictJson(rawText);
  if (!parsed.ok) return { allow: false, reasons: [parsed.error] };
  return verifyPromotionReceipt(parsed.value, expected);
}
