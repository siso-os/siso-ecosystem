// Wire-safety primitives for Bedrock parts: canonical base64url MAC verification, bounded fail-closed replay ledger,
// NUL-byte JSON reviver with null-prototype field-error bags, and Unicode/NBSP CSV formula neutralization.
// Pure apart from explicit in-memory ledger state: no ambient wall clock (nowMs is always passed in), no randomness, no I/O.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { err, ok, type Parsed } from './brand.ts';

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

/** True iff `token` is unpadded base64url with zero non-canonical spare bits (round-trips identically). */
export function isCanonicalBase64Url(token: string): boolean {
  if (typeof token !== 'string' || token.length === 0) return false;
  if (token.length % 4 === 1) return false;
  if (!BASE64URL_RE.test(token)) return false;
  const decoded = Buffer.from(token, 'base64url');
  return decoded.toString('base64url') === token;
}

/** Decode unpadded canonical base64url bytes, refusing padding, non-alphabet chars, and spare-bit respellings. */
export function decodeCanonicalBase64Url(token: string, expectedBytes?: number): Parsed<Uint8Array> {
  if (typeof token !== 'string' || token.length === 0) return err('empty-token');
  if (token.length % 4 === 1 || !BASE64URL_RE.test(token)) return err('invalid-base64url');
  const decoded = Buffer.from(token, 'base64url');
  if (decoded.toString('base64url') !== token) return err('non-canonical-base64url');
  if (expectedBytes !== undefined && decoded.byteLength !== expectedBytes) return err('wrong-byte-length');
  return ok(decoded);
}

/** Constant-time MAC verifier that rejects spare-bit base64url respellings before comparing digests. */
export function verifyCanonicalBase64UrlMac(provided: string, expectedMac: Uint8Array): Parsed<Uint8Array> {
  const decoded = decodeCanonicalBase64Url(provided, expectedMac.byteLength);
  if (!decoded.ok) return decoded;
  if (!timingSafeEqual(decoded.value, expectedMac)) return err('mac-mismatch');
  return ok(decoded.value);
}

/** Verify an HMAC-SHA256 digest encoded as canonical unpadded base64url. */
export function verifyHmacBase64Url(
  message: string | Uint8Array,
  secret: string | Uint8Array,
  providedMac: string,
): Parsed<true> {
  const expected = createHmac('sha256', secret).update(message).digest();
  const checked = verifyCanonicalBase64UrlMac(providedMac, expected);
  return checked.ok ? ok(true) : err(checked.error);
}

export interface ReplayLedgerOptions {
  readonly maxEntries: number;
  readonly defaultTtlMs?: number;
}

export type ReplayCheckResult =
  | { readonly ok: true; readonly status: 200; readonly key: string; readonly expiresAtMs: number; readonly size: number }
  | { readonly ok: false; readonly status: 409; readonly reason: 'replay'; readonly key: string; readonly size: number }
  | { readonly ok: false; readonly status: 503; readonly reason: 'ledger-full'; readonly key: string; readonly size: number }
  | { readonly ok: false; readonly status: 400; readonly reason: 'invalid-input'; readonly detail: string; readonly size: number };

export interface ReplayLedger {
  readonly maxEntries: number;
  checkAndRecord(key: string, nowMs: number, ttlMs?: number): ReplayCheckResult;
  sweep(nowMs: number): number;
  has(key: string, nowMs: number): boolean;
  size(nowMs?: number): number;
  clear(): void;
}

/**
 * Bounded, fail-closed replay ledger with caller-injected `nowMs`.
 * Always sweeps expired entries as `nowMs` advances, always rejects live replays with 409 even when full,
 * and returns 503 without evicting live entries when at capacity.
 */
export function createReplayLedger(options: ReplayLedgerOptions): ReplayLedger {
  if (!Number.isSafeInteger(options.maxEntries) || options.maxEntries <= 0) {
    throw new RangeError('ReplayLedger maxEntries must be a positive safe integer');
  }
  const defaultTtlMs = options.defaultTtlMs ?? 300_000;
  if (!Number.isFinite(defaultTtlMs) || defaultTtlMs <= 0) {
    throw new RangeError('ReplayLedger defaultTtlMs must be a positive finite number');
  }

  const maxEntries = options.maxEntries;
  const entries = new Map<string, number>();
  let minExpiresAtMs = Number.POSITIVE_INFINITY;

  const sweep = (nowMs: number): number => {
    if (!Number.isFinite(nowMs) || entries.size === 0 || nowMs < minExpiresAtMs) return 0;
    let removed = 0;
    let nextMin = Number.POSITIVE_INFINITY;
    for (const [k, exp] of entries) {
      if (exp <= nowMs) {
        entries.delete(k);
        removed++;
      } else if (exp < nextMin) {
        nextMin = exp;
      }
    }
    minExpiresAtMs = nextMin;
    return removed;
  };

  return {
    maxEntries,
    sweep,
    checkAndRecord(key: string, nowMs: number, ttlMs?: number): ReplayCheckResult {
      if (typeof key !== 'string' || key.length === 0) {
        return { ok: false, status: 400, reason: 'invalid-input', detail: 'empty-key', size: entries.size };
      }
      if (!Number.isFinite(nowMs)) {
        return { ok: false, status: 400, reason: 'invalid-input', detail: 'non-finite-nowMs', size: entries.size };
      }
      const effectiveTtl = ttlMs ?? defaultTtlMs;
      if (!Number.isFinite(effectiveTtl) || effectiveTtl <= 0) {
        return { ok: false, status: 400, reason: 'invalid-input', detail: 'invalid-ttl', size: entries.size };
      }

      sweep(nowMs);

      const existing = entries.get(key);
      if (existing !== undefined && existing > nowMs) {
        return { ok: false, status: 409, reason: 'replay', key, size: entries.size };
      }

      if (entries.size >= maxEntries) {
        return { ok: false, status: 503, reason: 'ledger-full', key, size: entries.size };
      }

      const expiresAtMs = nowMs + effectiveTtl;
      entries.set(key, expiresAtMs);
      if (expiresAtMs < minExpiresAtMs) minExpiresAtMs = expiresAtMs;
      return { ok: true, status: 200, key, expiresAtMs, size: entries.size };
    },
    has(key: string, nowMs: number): boolean {
      if (!Number.isFinite(nowMs)) return false;
      sweep(nowMs);
      const exp = entries.get(key);
      return exp !== undefined && exp > nowMs;
    },
    size(nowMs?: number): number {
      if (nowMs !== undefined) sweep(nowMs);
      return entries.size;
    },
    clear(): void {
      entries.clear();
      minExpiresAtMs = Number.POSITIVE_INFINITY;
    },
  };
}

/**
 * JSON.parse reviver that rejects NUL bytes (`\u0000`) in both object keys and string values.
 * Prevents silent truncation and Postgres 22021 errors on untrusted wire JSON.
 */
export function nulSafeJsonReviver(key: string, value: unknown): unknown {
  if (key.includes('\0')) {
    throw new SyntaxError('json-nul-byte-in-key');
  }
  if (typeof value === 'string' && value.includes('\0')) {
    throw new SyntaxError('json-nul-byte-in-value');
  }
  return value;
}

/** Parse JSON while rejecting NUL bytes in any key or string value; never throws. */
export function parseJsonNoNul(text: string): Parsed<unknown> {
  if (typeof text !== 'string') return err('not-a-string');
  if (text.includes('\0')) return err('json-nul-byte-raw');
  try {
    const parsed: unknown = JSON.parse(text, nulSafeJsonReviver);
    return ok(parsed);
  } catch (e) {
    if (e instanceof SyntaxError) {
      return err(e.message.startsWith('json-nul-byte-') ? e.message : 'invalid-json');
    }
    return err('invalid-json');
  }
}

export type FieldErrorBag = Record<string, string>;

/** Create a null-prototype dictionary so `constructor`, `__proto__`, and `toString` are safe field names. */
export function createFieldErrors(): FieldErrorBag {
  return Object.create(null) as FieldErrorBag;
}

/** Define a field error as an own enumerable data property without touching any prototype chain. */
export function setFieldError(bag: FieldErrorBag, field: string, message: string): FieldErrorBag {
  Object.defineProperty(bag, field, {
    value: message,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return bag;
}

/** Read an own field error safely; returns `undefined` for inherited names like `constructor` or `toString`. */
export function getFieldError(bag: Readonly<FieldErrorBag>, field: string): string | undefined {
  return Object.hasOwn(bag, field) ? bag[field] : undefined;
}

/** Build a fresh null-prototype field-error bag from key/message pairs. */
export function fieldErrorsFromEntries(entries: Iterable<readonly [string, string]>): FieldErrorBag {
  const bag = createFieldErrors();
  for (const [field, message] of entries) {
    setFieldError(bag, field, message);
  }
  return bag;
}

/** True iff the bag holds at least one own field error. */
export function hasFieldErrors(bag: Readonly<FieldErrorBag>): boolean {
  return Object.keys(bag).length > 0;
}

/** Fifteen canonical ASCII and Unicode whitespace spellings that spreadsheets may strip before formula evaluation. */
export const CSV_WHITESPACE_SPELLINGS = [
  '\u0009', // CHARACTER TABULATION (HT)
  '\u000A', // LINE FEED (LF)
  '\u000B', // LINE TABULATION (VT)
  '\u000C', // FORM FEED (FF)
  '\u000D', // CARRIAGE RETURN (CR)
  '\u0020', // SPACE
  '\u00A0', // NO-BREAK SPACE (NBSP)
  '\u1680', // OGHAM SPACE MARK
  '\u2000', // EN QUAD
  '\u2002', // EN SPACE
  '\u2003', // EM SPACE
  '\u2009', // THIN SPACE
  '\u202F', // NARROW NO-BREAK SPACE
  '\u205F', // MEDIUM MATHEMATICAL SPACE
  '\u3000', // IDEOGRAPHIC SPACE
] as const;

const LEADING_CSV_WS_RE = /^[\s\p{White_Space}\p{Cf}]+/u;
const CSV_FORMULA_PREFIXES = new Set(['=', '+', '-', '@', '\uFF1D', '\uFF0B', '\uFF0D', '\uFF20']);
const CSV_CONTROL_HEADS = new Set(['\t', '\r', '\n']);

/**
 * Neutralize spreadsheet formula injection across ASCII, NBSP, and Unicode whitespace/format prefixes.
 * Prefixes matching cells with a leading apostrophe (`'`).
 */
export function neutralizeCsvFormula(cell: string): string {
  if (cell.length === 0) return cell;
  const rawHead = cell[0];
  if (rawHead !== undefined && CSV_CONTROL_HEADS.has(rawHead)) {
    return `'${cell}`;
  }
  const stripped = cell.replace(LEADING_CSV_WS_RE, '');
  const head = stripped[0];
  if (head !== undefined && CSV_FORMULA_PREFIXES.has(head)) {
    return `'${cell}`;
  }
  return cell;
}

/** Neutralize formula prefixes and apply RFC 4180 quoting when needed. */
export function escapeCsvCell(value: unknown): string {
  const raw =
    value === null || value === undefined
      ? ''
      : typeof value === 'string'
        ? value
        : typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint'
          ? String(value)
          : '';
  const safe = neutralizeCsvFormula(raw);
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}
