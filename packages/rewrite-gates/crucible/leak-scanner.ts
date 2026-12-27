// LeakScanner: detects credential patterns, planted canaries (raw, URI-encoded, base64, base64url), and optional
// salted-hash tokens across HTTP body, headers, stdout, and stderr.
// CRITICAL INVARIANT: findings NEVER retain or print any raw secret, credential, or canary value.
import { createHash } from 'node:crypto';
import type { OracleHeaders } from './oracles.ts';

export type LeakSurface = 'body' | 'headers' | 'stdout' | 'stderr';
export type LeakEncoding = 'raw' | 'uri' | 'base64' | 'base64url' | 'salted-hash';

export interface LeakTarget {
  readonly body?: string;
  readonly headers?: OracleHeaders;
  readonly stdout?: string;
  readonly stderr?: string;
}

export interface SaltedHashSet {
  readonly salt: string;
  readonly hashes: ReadonlySet<string> | readonly string[];
}

export interface LeakScannerOptions {
  /** Planted synthetic canaries checked in raw, URI-encoded, base64, and base64url forms. */
  readonly canaries?: readonly string[];
  /** Optional salted SHA-256 digests of forbidden tokens (lowercase hex). */
  readonly saltedHashes?: SaltedHashSet;
  /** Optional extra regex rules supplied by the caller. */
  readonly extraPatterns?: readonly LeakPatternRule[];
}

export interface LeakPatternRule {
  readonly code: string;
  readonly pattern: RegExp;
  /** Optional capture group index containing the sensitive value (defaults to 0). */
  readonly group?: number;
}

export interface LeakFinding {
  readonly code: string;
  readonly surface: LeakSurface;
  readonly encoding?: LeakEncoding;
  /** Short SHA-256 prefix for correlation only; never the raw value. */
  readonly fingerprint: string;
  readonly length: number;
  readonly message: string;
}

export interface LeakScanResult {
  readonly clean: boolean;
  readonly findings: readonly LeakFinding[];
}

const DEFAULT_PATTERN_RULES: readonly LeakPatternRule[] = [
  { code: 'PRIVATE_KEY', pattern: /-{5}BEGIN [A-Z ]*PRIVATE KEY-{5}/g },
  { code: 'BEARER_TOKEN', pattern: /authorization\s*:\s*bearer\s+([A-Za-z0-9._~+/=-]{16,})/gi, group: 1 },
  {
    code: 'API_KEY_PREFIX',
    pattern: new RegExp(
      String.raw`\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|\bsk-[A-Za-z0-9_-]{20,}`
        + String.raw`|\bgh[pousr]_[A-Za-z0-9]{30,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b`,
      'g',
    ),
  },
  { code: 'JWT', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { code: 'DB_URL_CREDENTIALS', pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:@\s/]+:[^@\s/]+@[^\s/]+/gi },
  {
    code: 'SECRET_ASSIGNMENT',
    pattern: /\b(?:api[_-]?key|secret|token|passw(?:or)?d|access[_-]?key)\s*[:=]\s*['"]?([A-Za-z0-9+/=._-]{12,})/gi,
    group: 1,
  },
];

interface CanaryVariant {
  readonly canaryHash: string;
  readonly canaryLength: number;
  readonly encoding: Exclude<LeakEncoding, 'salted-hash'>;
  readonly needle: string;
  readonly caseInsensitive?: boolean;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function fingerprint(value: string): string {
  return sha256Hex(value).slice(0, 12);
}

function encodeUriAllChars(text: string): string {
  let out = '';
  for (const byte of Buffer.from(text, 'utf8')) {
    out += `%${byte.toString(16).padStart(2, '0')}`;
  }
  return out;
}

function buildCanaryVariants(canary: string): CanaryVariant[] {
  const trimmed = canary;
  if (trimmed.length < 4) return [];
  const canaryHash = fingerprint(trimmed);
  const canaryLength = trimmed.length;
  const buf = Buffer.from(trimmed, 'utf8');
  const uri = encodeURIComponent(trimmed);
  const uriFull = encodeUriAllChars(trimmed);
  const b64 = buf.toString('base64');
  const b64NoPad = b64.replace(/=+$/, '');
  const b64url = buf.toString('base64url');
  const variants: CanaryVariant[] = [
    { canaryHash, canaryLength, encoding: 'raw', needle: trimmed },
  ];
  const seenUri = new Set<string>();
  for (const form of [uri, uri.replaceAll('%20', '+'), uriFull]) {
    const low = form.toLowerCase();
    if (form !== trimmed && !seenUri.has(low)) {
      seenUri.add(low);
      variants.push({ canaryHash, canaryLength, encoding: 'uri', needle: low, caseInsensitive: true });
    }
  }
  if (b64 !== trimmed) {
    variants.push({ canaryHash, canaryLength, encoding: 'base64', needle: b64 });
  }
  if (b64NoPad !== b64 && b64NoPad !== trimmed && b64NoPad.length >= 6) {
    variants.push({ canaryHash, canaryLength, encoding: 'base64', needle: b64NoPad });
  }
  if (b64url !== b64 && b64url !== b64NoPad && b64url !== trimmed) {
    variants.push({ canaryHash, canaryLength, encoding: 'base64url', needle: b64url });
  }
  return variants;
}

function tokenize(text: string): string[] {
  return text.split(/[^A-Za-z0-9._-]+/).filter((t) => t.length >= 3);
}

function flattenHeaders(headers: OracleHeaders | undefined): string {
  if (headers === undefined) return '';
  const lines: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v === 'string') {
      lines.push(`${k}: ${v}`);
    } else {
      for (const item of v) lines.push(`${k}: ${item}`);
    }
  }
  return lines.join('\n');
}

function asGlobalRegex(rx: RegExp): RegExp {
  const flags = rx.flags.includes('g') ? rx.flags : `${rx.flags}g`;
  return new RegExp(rx.source, flags);
}

export class LeakScanner {
  readonly #rules: readonly LeakPatternRule[];
  readonly #variants: readonly CanaryVariant[];
  readonly #salt: string | undefined;
  readonly #hashSet: ReadonlySet<string>;

  constructor(options: LeakScannerOptions = {}) {
    this.#rules = [...DEFAULT_PATTERN_RULES, ...(options.extraPatterns ?? [])];
    const variants: CanaryVariant[] = [];
    for (const canary of options.canaries ?? []) {
      variants.push(...buildCanaryVariants(canary));
    }
    this.#variants = variants;
    this.#salt = options.saltedHashes?.salt;
    this.#hashSet = new Set(
      options.saltedHashes === undefined
        ? []
        : [...options.saltedHashes.hashes].map((h) => h.toLowerCase()),
    );
  }

  /** Scan body, headers, stdout, and stderr. Returned findings never contain raw secret or canary text. */
  scan(target: LeakTarget): LeakScanResult {
    const surfaces: Array<[LeakSurface, string]> = [
      ['body', target.body ?? ''],
      ['headers', flattenHeaders(target.headers)],
      ['stdout', target.stdout ?? ''],
      ['stderr', target.stderr ?? ''],
    ];
    const findings: LeakFinding[] = [];
    for (const [surface, text] of surfaces) {
      if (text.length === 0) continue;
      this.#scanPatterns(surface, text, findings);
      this.#scanCanaries(surface, text, findings);
      this.#scanSaltedHashes(surface, text, findings);
    }
    return { clean: findings.length === 0, findings };
  }

  #scanPatterns(surface: LeakSurface, text: string, out: LeakFinding[]): void {
    for (const rule of this.#rules) {
      const rx = asGlobalRegex(rule.pattern);
      for (const m of text.matchAll(rx)) {
        const idx = rule.group ?? 0;
        const matched = m[idx] ?? m[0];
        if (matched.length === 0) continue;
        const fp = fingerprint(matched);
        out.push({
          code: rule.code,
          surface,
          fingerprint: fp,
          length: matched.length,
          message: `${rule.code} detected on ${surface} (len=${matched.length}, fp=${fp}, value withheld)`,
        });
      }
    }
  }

  #scanCanaries(surface: LeakSurface, text: string, out: LeakFinding[]): void {
    const lower = text.toLowerCase();
    const seen = new Set<string>();
    for (const variant of this.#variants) {
      const haystack = variant.caseInsensitive === true ? lower : text;
      if (!haystack.includes(variant.needle)) continue;
      const dedupeKey = `${surface}|${variant.canaryHash}|${variant.encoding}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push({
        code: 'CANARY_LEAK',
        surface,
        encoding: variant.encoding,
        fingerprint: variant.canaryHash,
        length: variant.canaryLength,
        message: `planted canary leaked on ${surface} via ${variant.encoding} (len=${variant.canaryLength}, fp=${variant.canaryHash}, value withheld)`,
      });
    }
  }

  #scanSaltedHashes(surface: LeakSurface, text: string, out: LeakFinding[]): void {
    if (this.#salt === undefined || this.#hashSet.size === 0) return;
    const seen = new Set<string>();
    for (const token of tokenize(text)) {
      const exactDigest = sha256Hex(`${this.#salt}${token}`);
      const lowerDigest = sha256Hex(`${this.#salt}${token.toLowerCase()}`);
      const hit = this.#hashSet.has(exactDigest)
        ? exactDigest
        : this.#hashSet.has(lowerDigest)
          ? lowerDigest
          : undefined;
      if (hit === undefined || seen.has(hit)) continue;
      seen.add(hit);
      const fp = hit.slice(0, 12);
      out.push({
        code: 'SALTED_HASH_MATCH',
        surface,
        encoding: 'salted-hash',
        fingerprint: fp,
        length: token.length,
        message: `salted-hash forbidden token detected on ${surface} (len=${token.length}, fp=${fp}, value withheld)`,
      });
    }
  }
}

/** Convenience helper to compute a salted SHA-256 hex digest matching LeakScanner's salted-hash convention. */
export function saltedSha256(salt: string, value: string): string {
  return sha256Hex(`${salt}${value}`);
}
