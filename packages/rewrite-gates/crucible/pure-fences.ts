// Pure security fences: SSRF look-alike allow-lists, Unicode/NBSP CSV formula neutralization, strict parseJson with
// prototype-pollution and NUL guards, strict decimal parsing, and capability prototype-name defense.
// Zero I/O, zero wall clock, zero randomness.
import { err, ok, parseCapability, type Capability, type Parsed } from '../../contract/index.ts';
import { parseStrictJson } from '../../contract/contract.api.ts';

const PROTOTYPE_NAMES = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  'tolocalestring',
  '__definegetter__',
  '__definesetter__',
  '__lookupgetter__',
  '__lookupsetter__',
]);

const LEADING_SPACE_OR_FORMAT = /^[\s\p{Z}\p{Cf}\u00a0\u1680\u2000-\u200f\u2028-\u202f\u205f\u2060\u3000\ufeff]+/gu;
const CSV_FORMULA_TRIGGERS = /^[=+\-@\t\r\n|%]/;

function isPrivateOrSpecialIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return true; // octal/leading-zero/non-decimal treated as unsafe
    const n = Number(part);
    if (n < 0 || n > 255) return true;
    nums.push(n);
  }
  const a = nums[0] ?? -1;
  const b = nums[1] ?? -1;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isAmbiguousIpLiteral(host: string): boolean {
  if (/^\d+$/.test(host)) return true; // decimal integer IP e.g. 2130706433
  if (/^0x[0-9a-f]+$/i.test(host)) return true; // hex IP e.g. 0x7f000001
  if (/^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){1,2}$/i.test(host)) return true; // short IPv4 e.g. 127.1
  if (host.split('.').length === 4 && host.split('.').every((p) => /^0x[0-9a-f]+$/i.test(p) || /^0\d+$/.test(p) || /^\d+$/.test(p))) {
    return isPrivateOrSpecialIpv4(host);
  }
  return false;
}

/**
 * Validate an outbound URL against an exact host allow-list while rejecting SSRF look-alikes: non-HTTP(S) schemes,
 * userinfo (`allowed.example@evil.example`), backslash authority tricks, numeric/hex/octal IPs, IPv6/loopback/private
 * addresses, percent-encoded hostnames, and suffix/substring spoof hosts.
 */
export function checkSsrfUrl(rawUrl: string, allowHosts: readonly string[]): Parsed<URL> {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return err('ssrf: url must be a non-empty string');
  if (/[\0\r\n\t]/.test(rawUrl)) return err('ssrf: control character in url');
  const trimmed = rawUrl.trim();
  const schemeEnd = trimmed.indexOf('://');
  if (schemeEnd === -1) return err('ssrf: missing scheme separator');
  const authorityPart = trimmed.slice(schemeEnd + 3).split(/[/?#]/, 1)[0] ?? '';
  if (authorityPart.includes('\\')) return err('ssrf: backslash in url authority');
  if (authorityPart.includes('@')) return err('ssrf: userinfo in url authority is forbidden');
  if (authorityPart.includes('%')) return err('ssrf: percent-encoding in url authority is forbidden');

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return err('ssrf: invalid url');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return err(`ssrf: scheme "${parsed.protocol}" is forbidden`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return err('ssrf: url credentials are forbidden');
  }
  const rawHost = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (rawHost === '') return err('ssrf: empty hostname');
  if (rawHost.startsWith('[') || rawHost.includes(':')) {
    return err('ssrf: raw IPv6 literals are forbidden');
  }
  if (rawHost === 'localhost' || rawHost.endsWith('.localhost')) {
    return err('ssrf: localhost is forbidden');
  }
  if (isAmbiguousIpLiteral(rawHost)) {
    return err('ssrf: numeric, private, or ambiguous IP literal is forbidden');
  }
  if (!/^[a-z0-9.-]+$/.test(rawHost)) {
    return err('ssrf: non-ASCII characters in hostname are forbidden');
  }

  const allowed = new Set(allowHosts.map((h) => h.trim().toLowerCase().replace(/\.$/, '')));
  if (!allowed.has(rawHost)) {
    return err(`ssrf: host "${rawHost}" is not in exact allow-list`);
  }
  return ok(parsed);
}

/**
 * Neutralize spreadsheet formula injection even when obfuscated with leading NBSP, Unicode spaces, zero-width/BOM
 * characters, or fullwidth operator lookalikes (`＝`, `＋`, `－`, `＠`, `｜`).
 */
export function neutralizeCsvCell(raw: string): string {
  const stripped = raw.replace(LEADING_SPACE_OR_FORMAT, '');
  const folded = stripped.normalize('NFKC');
  if (CSV_FORMULA_TRIGGERS.test(raw) || CSV_FORMULA_TRIGGERS.test(stripped) || CSV_FORMULA_TRIGGERS.test(folded)) {
    return `'${raw}`;
  }
  return raw;
}

/** Neutralize formula injection and RFC-4180 quote a single CSV field. */
export function escapeCsvField(raw: string): string {
  const safe = neutralizeCsvCell(raw);
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function containsNulDeep(value: unknown, depth: number): boolean {
  if (depth > 64) return true;
  if (typeof value === 'string') return value.includes('\0');
  if (Array.isArray(value)) return value.some((item) => containsNulDeep(item, depth + 1));
  if (typeof value === 'object' && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      if (k.includes('\0') || containsNulDeep(v, depth + 1)) return true;
    }
  }
  return false;
}

/**
 * Strict JSON parser enforcing prototype-pollution rejection (`__proto__`, `constructor`, `prototype`), duplicate-key
 * rejection, depth/byte caps, and both raw and JSON-escaped NUL byte rejection.
 */
export function safeParseJson(raw: unknown, limits?: { maxDepth?: number; maxBytes?: number }): Parsed<unknown> {
  if (typeof raw !== 'string') return err('json: expected string input');
  if (raw.includes('\0')) return err('json: raw NUL byte refused');
  const parsed = parseStrictJson(raw, limits);
  if (!parsed.ok) return parsed;
  if (containsNulDeep(parsed.value, 0)) return err('json: escaped NUL byte refused');
  return parsed;
}

export interface DecimalOptions {
  readonly maxScale?: number;
  readonly allowNegative?: boolean;
  readonly allowPlus?: boolean;
  readonly maxDigits?: number;
}

/**
 * Strict decimal string parser. Refuses floats with garbage suffixes, NaN/Infinity, scientific notation, hex/octal/binary
 * prefixes, commas, leading/trailing garbage, excessive precision, or disallowed signs. Returns canonical decimal text.
 */
export function parseDecimal(raw: unknown, options: DecimalOptions = {}): Parsed<string> {
  if (typeof raw !== 'string') return err('decimal: expected string input');
  if (raw.includes('\0')) return err('decimal: NUL byte refused');
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed !== raw) return err('decimal: empty or surrounding whitespace refused');
  const allowNegative = options.allowNegative ?? true;
  const allowPlus = options.allowPlus ?? false;
  const maxScale = options.maxScale ?? 18;
  const maxDigits = options.maxDigits ?? 32;

  const match = /^([+-])?(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (match === null) return err('decimal: invalid decimal syntax');
  const sign = match[1] ?? '';
  const intRaw = match[2] ?? '';
  const fracRaw = match[3] ?? '';
  if (sign === '+' && !allowPlus) return err('decimal: leading plus sign is refused');
  if (sign === '-' && !allowNegative) return err('decimal: negative value is refused');
  if (fracRaw.length > maxScale) return err(`decimal: fractional scale ${fracRaw.length} exceeds max ${maxScale}`);
  if (intRaw.length + fracRaw.length > maxDigits) return err(`decimal: digit count exceeds max ${maxDigits}`);

  const intPart = intRaw.replace(/^0+(?=\d)/, '');
  const fracPart = fracRaw.replace(/0+$/, '');
  const isZero = intPart === '0' && fracPart === '';
  const canonicalSign = sign === '-' && !isZero ? '-' : '';
  return ok(fracPart === '' ? `${canonicalSign}${intPart}` : `${canonicalSign}${intPart}.${fracPart}`);
}

/**
 * Parse a capability string through the contract grammar and additionally reject Object.prototype / pollution names
 * in every segment (case-insensitive).
 */
export function parseSafeCapability(raw: unknown): Parsed<Capability> {
  if (typeof raw !== 'string') return err('capability: expected string');
  if (raw.includes('\0')) return err('capability: NUL byte refused');
  const segments = raw.toLowerCase().split(/[:.]/);
  for (const seg of segments) {
    if (PROTOTYPE_NAMES.has(seg)) {
      return err(`capability: prototype property segment "${seg}" is forbidden`);
    }
  }
  return parseCapability(raw);
}
