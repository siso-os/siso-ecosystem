import { isRecord, sha256 } from '../../contract/contract.api.ts';

export interface RetiredClaim {
  readonly id: string;
  readonly pattern: string;
  readonly reason: string;
  readonly receipt: string;
  readonly catch: readonly string[];
  readonly pass: readonly string[];
  readonly allowed?: Readonly<Record<string, number>>;
}

export interface ClaimFinding {
  readonly code: 'retired-claim' | 'stale-cap';
  readonly id: string;
  readonly file: string;
  readonly actual: number;
  readonly allowed: number;
}

function required(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${field} must be a nonempty string`);
  return value;
}

function fixtures(value: unknown, field: string, rx: RegExp, expected: boolean): string[] {
  if (!Array.isArray(value) || !value.length) throw new TypeError(`${field} needs samples`);
  return Array.from(value, (sample: unknown, i) => {
    const at = `${field}[${i}]`;
    const text = required(sample, at);
    if (rx.test(text) !== expected) throw new TypeError(`${at} should ${expected ? 'match' : 'pass'}`);
    return text;
  });
}

function caps(value: unknown, id: string): Record<string, number> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new TypeError(`${id}.allowed must map paths to counts`);
  return Object.fromEntries(Object.entries(value).map(([path, count]) => {
    if (!path.trim() || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      throw new TypeError(`${id}.allowed needs a path and a nonnegative integer`);
    }
    return [path, count];
  }));
}

/** Parse { claims: [...] } or throw before a broken rule can produce a clean scan. */
export function validateRetiredClaimsSchema(doc: unknown): RetiredClaim[] {
  if (!isRecord(doc) || !Array.isArray(doc['claims'])) throw new TypeError('expected a claims array');
  const ids = new Set<string>();
  return Array.from(doc['claims'], (row: unknown, i) => {
    if (!isRecord(row)) throw new TypeError(`claims[${i}] must be an object`);
    const id = required(row['id'], `claims[${i}].id`);
    if (ids.has(id)) throw new TypeError(`duplicate claim id: ${id}`);
    ids.add(id);
    const pattern = required(row['pattern'], `${id}.pattern`);
    let rx: RegExp;
    try {
      rx = new RegExp(pattern, 'iu');
    } catch {
      throw new TypeError(`${id}.pattern is invalid`);
    }
    return {
      id, pattern, reason: required(row['reason'], `${id}.reason`), receipt: required(row['receipt'], `${id}.receipt`),
      catch: fixtures(row['catch'], `${id}.catch`, rx, true),
      pass: fixtures(row['pass'], `${id}.pass`, rx, false),
      allowed: caps(row['allowed'], id),
    };
  });
}

/** Files are keyed by exact repo-relative path. Count occurrences, including repeats on one line. */
export function scanRetiredClaims(claims: readonly RetiredClaim[], files: Readonly<Record<string, string>>): ClaimFinding[] {
  const findings: ClaimFinding[] = [];
  const paths = Object.keys(files);
  for (const claim of validateRetiredClaimsSchema({ claims })) {
    const rx = new RegExp(claim.pattern, 'giu');
    const capsByPath = new Map(Object.entries(claim.allowed ?? {}));
    for (const file of new Set([...paths, ...capsByPath.keys()])) {
      const allowed = capsByPath.get(file) ?? 0;
      const missing = !Object.hasOwn(files, file);
      let actual = 0;
      if (!missing) for (const _ of (files[file] ?? '').matchAll(rx)) actual++;
      if (missing || actual !== allowed) {
        findings.push({ code: actual > allowed ? 'retired-claim' : 'stale-cap', id: claim.id, file, actual, allowed });
      }
    }
  }
  return findings;
}

export interface QuantityLeak {
  readonly line: number;
  readonly claim: string;
  readonly value: number;
}

// A percentage is quoted in percentage points. Currency and time units do not rescale the verified value.
const QUANTITY = new RegExp(
  [
    "(?:(?<![\\p{L}\\p{N}_.])|(?<=\\d[dhms]))",
    "((?:[+−-]\\p{Sc}?|\\p{Sc}[+−-]?)?(?:(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?|\\.\\d+)(?:[eE][+-]?\\d+)?)",
    "(?:[ \\t]*(?:%|[dhms](?=\\d)|(?:ms|s|sec|m|mins?|h|hrs?|days?|hours?|minutes?|seconds?)\\b))?",
  ].join(""),
  "giu",
);

/** Check visible prose against numeric values extracted from the verified metrics. Lines are one-based. */
export function checkQuantityLeaks(markdown: string, verifiedNumbers: Iterable<number>): QuantityLeak[] {
  const verified = new Set(verifiedNumbers);
  const leaks: QuantityLeak[] = [];
  let fence = '';
  for (const [i, line] of markdown.split('\n').entries()) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = '';
      continue;
    }
    if (marker) { fence = marker; continue; }
    const prose = line.replace(/`[^`]*`|\]\([^)]*\)|https?:\/\/\S+|^ {0,3}\d+[.)]\s+/g, ' ');
    for (const [claim, amount] of prose.matchAll(QUANTITY)) {
      const value = Number(amount?.replace(/[,\p{Sc}]/gu, '').replace('−', '-'));
      if (!verified.has(value)) leaks.push({ line: i + 1, claim, value });
    }
  }
  return leaks;
}

function words(text: string): string[] {
  return text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? [];
}

function* phrases(tokens: readonly string[], size: number): Generator<string> {
  for (let i = 0; i + size <= tokens.length; i++) yield tokens.slice(i, i + size).join(' ');
}

/** Hash normalized words joined by one space. Return only distinct digests, never the matched text.
 * Set maxWords to the longest phrase used when generating the ban list. */
export function scanHashedBanList(text: string, sha256Hashes: Iterable<string>, maxWords = 3): string[] {
  if (!Number.isSafeInteger(maxWords) || maxWords < 1) throw new RangeError('maxWords must be a positive integer');
  const pending = new Set<string>();
  for (const hash of sha256Hashes) {
    if (!/^[a-f0-9]{64}$/i.test(hash)) throw new TypeError('expected a SHA-256 hex digest');
    pending.add(hash.toLowerCase());
  }
  const hits: string[] = [];
  const tokens = words(text);
  for (let size = 1; size <= Math.min(maxWords, tokens.length); size++) {
    for (const phrase of phrases(tokens, size)) {
      if (!pending.size) return hits;
      const digest = sha256(phrase);
      if (pending.delete(digest)) hits.push(digest);
    }
  }
  return hits;
}

export interface NearDuplicate {
  readonly left: number;
  readonly right: number;
  readonly similarity: number;
}

/** Unique zero-based index pairs at or above the threshold. Short entries have no three-word shingles. */
export function findNearDuplicates(items: readonly string[], threshold = 0.6): NearDuplicate[] {
  if (!(threshold >= 0 && threshold <= 1)) throw new RangeError('threshold must be between 0 and 1');
  const sets = items.map((item) => new Set(phrases(words(item), 3)));
  const matches: NearDuplicate[] = [];
  for (const [left, a] of sets.entries()) {
    if (!a.size) continue;
    for (let right = left + 1; right < sets.length; right++) {
      const b = sets[right];
      if (!b?.size) continue;
      let shared = 0;
      for (const phrase of a) if (b.has(phrase)) shared++;
      const similarity = shared / (a.size + b.size - shared);
      if (similarity >= threshold) matches.push({ left, right, similarity });
    }
  }
  return matches;
}
