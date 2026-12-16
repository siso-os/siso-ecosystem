// One comparison form for every deny-list matcher (WG02-R6) and two never-throw ingest boundaries (WG02-R3, WG02-R4).
// foldForMatching is for matching only: callers keep the original text for approved delivery. Everything here is pure:
// no wall clock (the caller injects nowMs), no randomness, no I/O.
import { err, ok } from './brand.ts';
import type { Parsed } from './brand.ts';

/** Latin, Cyrillic and Greek lookalikes folded to their ASCII twin (applied after lower-casing). */
export const CONFUSABLES: Readonly<Record<string, string>> = {
  // Cyrillic
  'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'х': 'x', 'і': 'i', 'у': 'y',
  'ѕ': 's', 'ј': 'j', 'ԁ': 'd', 'һ': 'h', 'к': 'k', 'м': 'm', 'т': 't', 'в': 'b',
  'н': 'h', 'ї': 'i', 'ґ': 'r', 'ӏ': 'l', 'ѵ': 'v', 'ԛ': 'q', 'ԝ': 'w',
  // Greek
  'α': 'a', 'ο': 'o', 'ρ': 'p', 'ν': 'v', 'ι': 'i', 'κ': 'k', 'τ': 't', 'υ': 'u',
  'χ': 'x', 'ε': 'e', 'β': 'b', 'η': 'n', 'μ': 'u', 'ω': 'w', 'γ': 'y', 'ς': 's',
  // Latin lookalikes NFKC keeps distinct
  'ı': 'i', 'ɩ': 'i', 'ɡ': 'g', 'ɑ': 'a', 'ʀ': 'r', 'ᴏ': 'o',
};

/** Digit and symbol substitutions; opt-in because they would corrupt numbers and domains. */
export const LEET: Readonly<Record<string, string>> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's', '!': 'i' };

export interface FoldOptions {
  /** Also fold digit/symbol substitutions (`fr33` -> `free`). Default false. */
  readonly leet?: boolean;
}

const FORMAT_OR_MARK = /[\p{Cf}\p{M}]/gu;
const SEPARATOR_RUN = /[\s\p{Z}]+/gu;

/** NFKD -> strip format chars and combining marks -> lower-case -> confusables (and optional leet) -> NFKC -> one space. */
export function foldForMatching(input: string, options: FoldOptions = {}): string {
  const stripped = input.normalize('NFKD').replace(FORMAT_OR_MARK, '').toLowerCase();
  let out = '';
  for (const ch of stripped) {
    const conf = Object.hasOwn(CONFUSABLES, ch) ? CONFUSABLES[ch] : undefined;
    const leet = options.leet === true && Object.hasOwn(LEET, ch) ? LEET[ch] : undefined;
    out += conf ?? leet ?? ch;
  }
  return out.normalize('NFKC').replace(FORMAT_OR_MARK, '').replace(SEPARATOR_RUN, ' ').trim();
}

const DOT_SPELLING = /\s*(?:\[\s*\.\s*\]|\(\s*\.\s*\)|\{\s*\.\s*\}|\[\s*dot\s*\]|\(\s*dot\s*\)|\s+dot\s+)\s*/gu;
const BARE_DOMAIN = /(?<![a-z0-9-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}(?![a-z0-9-])/gu;

/** Domain shapes in text after folding, so `ex­ample.com`, Cyrillic lookalikes and `example [.] com` are caught. */
export function extractBareDomains(input: string): readonly string[] {
  const folded = foldForMatching(input).replace(DOT_SPELLING, '.');
  const found = new Set<string>();
  for (const m of folded.matchAll(BARE_DOMAIN)) found.add(m[0]);
  return [...found].toSorted();
}

/**
 * Accept a remote timestamp only inside [nowMs - maxPastAgeMs, nowMs + maxFutureSkewMs]. A future-dated message would
 * otherwise pin `>=`-compared state forever; a negative one sorts to the head. Never throws.
 */
export function clampEventClock(eventMs: number, nowMs: number, maxFutureSkewMs: number, maxPastAgeMs?: number): Parsed<number> {
  if (!Number.isFinite(nowMs) || !Number.isFinite(maxFutureSkewMs) || maxFutureSkewMs < 0) return err('bad-window');
  if (maxPastAgeMs !== undefined && (!Number.isFinite(maxPastAgeMs) || maxPastAgeMs < 0)) return err('bad-window');
  if (!Number.isFinite(eventMs)) return err('non-finite');
  if (eventMs < 0) return err('negative');
  if (eventMs > nowMs + maxFutureSkewMs) return err('future');
  if (maxPastAgeMs !== undefined && eventMs < nowMs - maxPastAgeMs) return err('stale');
  return ok(eventMs);
}

const POLLUTION_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const DECIMAL_INT = /^-?(?:0|[1-9]\d{0,15})$/;

/**
 * Decode an untrusted wire value into a safe integer without ever throwing: numbers, in-range bigints and decimal
 * strings are accepted; floats, NaN, unsafe magnitudes and every object (prototype-pollution carriers included) are not.
 */
export function safeDecodeUntrustedNumber(raw: unknown): Parsed<number> {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) ? ok(raw) : err(Number.isFinite(raw) ? 'not-safe-integer' : 'non-finite');
  if (typeof raw === 'bigint') {
    const n = Number(raw);
    return Number.isSafeInteger(n) && BigInt(n) === raw ? ok(n) : err('not-safe-integer');
  }
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!DECIMAL_INT.test(s)) return err('not-decimal-integer');
    const n = Number(s);
    return Number.isSafeInteger(n) ? ok(n) : err('not-safe-integer');
  }
  if (typeof raw === 'object' && raw !== null) {
    try {
      return POLLUTION_KEYS.some((k) => Object.hasOwn(raw, k)) ? err('prototype-pollution') : err('wrong-type:object');
    } catch {
      return err('hostile-object');
    }
  }
  return err(`wrong-type:${typeof raw}`);
}
