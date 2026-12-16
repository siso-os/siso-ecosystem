// Shared zero-dep primitives: hashing, canonical JSON, tokenising, leak detection, atomic writes, tree walking.
import { isRecord, parseJson, sha256 } from '../contract/contract.api.ts';
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

export { isRecord, sha256 };

/** One JSON value, or `undefined` for text that is not JSON (a malformed or partial JSONL line carries nothing). */
export function parseJsonOrUndefined(text: string): unknown {
  try {
    return parseJson(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** Stable JSON: object keys sorted, so equal content always hashes equal. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item: unknown) => canonicalJson(item)).join(',')}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).toSorted();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function prettyJson(value: unknown): string {
  return `${JSON.stringify(parseJson(canonicalJson(value)), null, 2)}\n`;
}

const STOPWORDS = new Set(
  ('the and for with from that this into onto over under are was were has have had not but all any its our out per via '
    + 'you your they them their can will must should would could each every than then when what which who why how one two '
    + 'use used uses using new now only also more most less just make makes made get gets set sets run runs ran way ways '
    + 'yes no off too own same such very via etc vs per non pre top add adds added').split(' '),
);

/** Lowercase significant tokens (>=3 chars, not a stopword), markdown and punctuation stripped. */
function tokenize(text: string): string[] {
  const words = text.toLowerCase().replaceAll(/[`*_#>|[\](){}"'.,;:!?=+~^<\\/-]+/gu, ' ').split(/\s+/u);
  return words.filter((word) => word.length >= 3 && !STOPWORDS.has(word) && !/^\d+$/u.test(word));
}

export function tokenSet(text: string): Set<string> {
  return new Set(tokenize(text));
}

export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const token of small) if (large.has(token)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/** Normalised text key: identical meaning modulo case, punctuation and word order. */
export function normKey(text: string): string {
  return sha256([...tokenSet(text)].toSorted().join(' '));
}

export interface Leak {
  readonly kind: 'HOME_PATH' | 'EMAIL' | 'SECRET';
  readonly sample: string;
}

const HOME_PATH = /(?:^|[\s"'`(=:])(?:\/(?:Users|home)\/[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+)/u;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/u;
const SECRET_RULES: readonly RegExp[] = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/u,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/u,
  /\bgithub_pat_[A-Za-z0-9_]{40,}/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/u,
  /\bAIza[0-9A-Za-z_-]{35}\b/u,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/u,
  /\b(?:password|passwd|secret|api[_-]?key|token)\s*[:=]\s*["']?[A-Za-z0-9/+_-]{16,}/iu,
];

/** Returns every personal-path, email or secret-shaped string in `text`; samples are redacted. */
export function findLeaks(text: string): Leak[] {
  const leaks: Leak[] = [];
  const home = HOME_PATH.exec(text);
  if (home) leaks.push({ kind: 'HOME_PATH', sample: redactSample(home[0].trim()) });
  const email = EMAIL.exec(text);
  if (email) leaks.push({ kind: 'EMAIL', sample: redactSample(email[0]) });
  for (const rule of SECRET_RULES) {
    const hit = rule.exec(text);
    if (hit) leaks.push({ kind: 'SECRET', sample: redactSample(hit[0]) });
  }
  return leaks;
}

function redactSample(value: string): string {
  return `${value.slice(0, 4)}…(${value.length} chars)`;
}

/** Write via temp file + rename so a crash never leaves a half-written target. */
export function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, content);
  renameSync(temp, path);
}

const DEFAULT_SKIP_DIRS: ReadonlySet<string> = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.turbo', 'coverage']);

/** Deterministic recursive file list (posix-relative, sorted), never following symlinks. */
export function listFiles(root: string, skipDirs: ReadonlySet<string> = DEFAULT_SKIP_DIRS): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) break;
    for (const entry of readdirSync(dir).toSorted()) {
      const full = join(dir, entry);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (!skipDirs.has(entry)) stack.push(full);
      } else if (stat.isFile()) {
        out.push(relative(root, full).split(sep).join('/'));
      }
    }
  }
  return out.toSorted();
}

export function estTokens(bytes: number): number {
  return Math.ceil(bytes / 4);
}

export function round(value: number, places = 4): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}
