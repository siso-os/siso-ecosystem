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
export interface SaltedHashSet { readonly salt: string; readonly hashes: ReadonlySet<string> | readonly string[] }
export interface LeakScannerOptions {
  readonly canaries?: readonly string[];
  readonly saltedHashes?: SaltedHashSet;
  readonly extraPatterns?: readonly LeakPatternRule[];
}
export interface LeakPatternRule { readonly code: string; readonly pattern: RegExp; readonly group?: number }
export interface LeakFinding {
  readonly code: string;
  readonly surface: LeakSurface;
  readonly encoding?: LeakEncoding;
  readonly fingerprint: string;
  readonly length: number;
  readonly message: string;
}
export interface LeakScanResult { readonly clean: boolean; readonly findings: readonly LeakFinding[] }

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

const sha256Hex = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');
const fingerprint = (value: string): string => sha256Hex(value).slice(0, 12);

function encodeUriAllChars(text: string): string {
  let out = '';
  for (const byte of Buffer.from(text, 'utf8')) out += `%${byte.toString(16).padStart(2, '0')}`;
  return out;
}

function buildCanaryVariants(canary: string): CanaryVariant[] {
  if (canary.length < 4) return [];
  const canaryHash = fingerprint(canary);
  const canaryLength = canary.length;
  const buf = Buffer.from(canary, 'utf8');
  const uri = encodeURIComponent(canary);
  const uriFull = encodeUriAllChars(canary);
  const b64 = buf.toString('base64');
  const b64NoPad = b64.replace(/=+$/, '');
  const b64url = buf.toString('base64url');
  const variants: CanaryVariant[] = [{ canaryHash, canaryLength, encoding: 'raw', needle: canary }];
  const seenUri = new Set<string>();
  for (const form of [uri, uri.replaceAll('%20', '+'), uriFull]) {
    const low = form.toLowerCase();
    if (form !== canary && !seenUri.has(low)) {
      seenUri.add(low);
      variants.push({ canaryHash, canaryLength, encoding: 'uri', needle: low, caseInsensitive: true });
    }
  }
  if (b64 !== canary) variants.push({ canaryHash, canaryLength, encoding: 'base64', needle: b64 });
  if (b64NoPad !== b64 && b64NoPad !== canary && b64NoPad.length >= 6) {
    variants.push({ canaryHash, canaryLength, encoding: 'base64', needle: b64NoPad });
  }
  if (b64url !== b64 && b64url !== b64NoPad && b64url !== canary) {
    variants.push({ canaryHash, canaryLength, encoding: 'base64url', needle: b64url });
  }
  return variants;
}

const tokenize = (text: string): string[] => text.split(/[^A-Za-z0-9._-]+/).filter((t) => t.length >= 3);

function flattenHeaders(headers: OracleHeaders | undefined): string {
  if (headers === undefined) return '';
  const lines: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v === 'string') lines.push(`${k}: ${v}`);
    else for (const item of v) lines.push(`${k}: ${item}`);
  }
  return lines.join('\n');
}

const asGlobalRegex = (rx: RegExp): RegExp => new RegExp(rx.source, rx.flags.includes('g') ? rx.flags : `${rx.flags}g`);

export class LeakScanner {
  readonly #rules: readonly LeakPatternRule[];
  readonly #variants: readonly CanaryVariant[];
  readonly #salt: string | undefined;
  readonly #hashSet: ReadonlySet<string>;

  constructor(options: LeakScannerOptions = {}) {
    this.#rules = [...DEFAULT_PATTERN_RULES, ...(options.extraPatterns ?? [])];
    const variants: CanaryVariant[] = [];
    for (const canary of options.canaries ?? []) variants.push(...buildCanaryVariants(canary));
    this.#variants = variants;
    this.#salt = options.saltedHashes?.salt;
    this.#hashSet = new Set(options.saltedHashes === undefined ? [] : [...options.saltedHashes.hashes].map((h) => h.toLowerCase()));
  }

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
      for (const m of text.matchAll(asGlobalRegex(rule.pattern))) {
        const matched = m[rule.group ?? 0] ?? m[0];
        if (matched.length === 0) continue;
        const fp = fingerprint(matched);
        out.push({
          code: rule.code, surface, fingerprint: fp, length: matched.length,
          message: `${rule.code} detected on ${surface} (len=${matched.length}, fp=${fp}, value withheld)`,
        });
      }
    }
  }

  #scanCanaries(surface: LeakSurface, text: string, out: LeakFinding[]): void {
    const lower = text.toLowerCase();
    const seen = new Set<string>();
    for (const v of this.#variants) {
      const haystack = v.caseInsensitive === true ? lower : text;
      if (!haystack.includes(v.needle)) continue;
      const key = `${surface}|${v.canaryHash}|${v.encoding}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        code: 'CANARY_LEAK', surface, encoding: v.encoding, fingerprint: v.canaryHash, length: v.canaryLength,
        message: `planted canary leaked on ${surface} via ${v.encoding} (len=${v.canaryLength}, fp=${v.canaryHash}, value withheld)`,
      });
    }
  }

  #scanSaltedHashes(surface: LeakSurface, text: string, out: LeakFinding[]): void {
    if (this.#salt === undefined || this.#hashSet.size === 0) return;
    const seen = new Set<string>();
    for (const token of tokenize(text)) {
      const exactDigest = sha256Hex(`${this.#salt}${token}`);
      const lowerDigest = sha256Hex(`${this.#salt}${token.toLowerCase()}`);
      const hit = this.#hashSet.has(exactDigest) ? exactDigest : this.#hashSet.has(lowerDigest) ? lowerDigest : undefined;
      if (hit === undefined || seen.has(hit)) continue;
      seen.add(hit);
      const fp = hit.slice(0, 12);
      out.push({
        code: 'SALTED_HASH_MATCH', surface, encoding: 'salted-hash', fingerprint: fp, length: token.length,
        message: `salted-hash forbidden token detected on ${surface} (len=${token.length}, fp=${fp}, value withheld)`,
      });
    }
  }
}

export const saltedSha256 = (salt: string, value: string): string => sha256Hex(`${salt}${value}`);
