// Shared text primitives: normalisation, terms, a token estimate, binary sniffing, hashing, a bounded tree walk and the
// redactor that keeps real people out of every generated artifact. Zero dependencies.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, openSync, readFileSync, readSync, closeSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const STOP = new Set(['a', 'an', 'and', 'the', 'of', 'for', 'to', 'in', 'on', 'is', 'are', 'how', 'what', 'why', 'does',
  'do', 'we', 'it', 'its', 'at', 'by', 'or', 'be', 'with', 'from', 'as', 'that', 'this', 'which', 'where', 'when', 'who']);

export const worldNorm = (s: string): string => s.normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase()
  .replaceAll('đ', 'd').replaceAll('ł', 'l').replaceAll('ø', 'o').replaceAll('ß', 'ss').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
export const compact = (s: string, normalize = norm): string => normalize(s).replace(/ /g, '');
export const terms = (s: string, normalize = norm): string[] => normalize(s).split(' ').filter((t) => t !== '' && !STOP.has(t));

/**
 * Tokens an LLM pays to read `chars` characters of English/code: ceil(chars / 4). The heuristic every tokenizer vendor
 * publishes for English prose (cl100k/o200k/Claude land within ±15% on Markdown); good enough for ratios, never billing.
 */
const CHARS_PER_TOKEN = 4;
export const tokensOfChars = (chars: number): number => Math.ceil(chars / CHARS_PER_TOKEN);
export const tokensOf = (text: string): number => tokensOfChars(text.length);

export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

const BINARY_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'bmp', 'tif', 'tiff', 'heic', 'svgz', 'mp4', 'webm',
  'mov', 'mkv', 'avi', 'mp3', 'wav', 'ogg', 'flac', 'm4a', 'woff', 'woff2', 'ttf', 'otf', 'eot', 'pdf', 'zip', 'gz', 'tgz', 'bz2',
  'xz', 'zst', '7z', 'tar', 'sqlite', 'db', 'wasm', 'bin', 'dmg', 'psd', 'sketch', 'fig']);

export const extOf = (path: string): string => {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
};

/** Binary by extension, else by a NUL byte in the first 8 KiB (git's own rule). */
export function isBinaryFile(abs: string): boolean {
  if (BINARY_EXT.has(extOf(abs))) return true;
  const fd = openSync(abs, 'r');
  try {
    const buf = Buffer.alloc(8192);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).includes(0);
  } finally {
    closeSync(fd);
  }
}

export interface WalkedFile {
  /** Path relative to the walk root, always with `/`. */
  readonly rel: string;
  readonly abs: string;
  readonly bytes: number;
}

export interface WalkOptions {
  /** Directory names never entered (anywhere in the tree). */
  readonly skipDirs?: ReadonlySet<string>;
  /** Stop after this many files: a walk is bounded, never open-ended. */
  readonly maxFiles?: number;
}

const DEFAULT_SKIP = new Set(['node_modules', '.git', '.out', 'dist', 'coverage', '.bedrock', '.siso-kit', '.next', '.turbo',
  '.cache', '.credentials']);

/** Every regular file under `root` (symlinks are not followed), sorted by path so every output is deterministic. */
export function walk(root: string, opts: WalkOptions = {}): WalkedFile[] {
  const skip = opts.skipDirs ?? DEFAULT_SKIP;
  const max = opts.maxFiles ?? 500_000;
  const out: WalkedFile[] = [];
  if (!existsSync(root)) return out;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) break;
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const abs = join(dir, name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) { if (!skip.has(name)) stack.push(abs); continue; }
      if (!st.isFile()) continue;
      out.push({ rel: relative(root, abs).split(sep).join('/'), abs, bytes: st.size });
      if (out.length >= max) throw new Error(`walk: more than ${max} files under ${root}; narrow the root or raise maxFiles`);
    }
  }
  return out.toSorted((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

/** Minimal glob: `**` any depth, `*` within a segment, `?` one character, `{a,b}` alternatives. Anchored at both ends. */
export function globToRegExp(glob: string): RegExp {
  let rx = '';
  let braces = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charAt(i);
    if (c === '{') { braces++; rx += '(?:'; } else if (c === '}' && braces > 0) { braces--; rx += ')'; } else if (c === ',' && braces > 0) rx += '|';
    else if (c === '*' && glob.charAt(i + 1) === '*') {
      i++;
      if (glob.charAt(i + 1) === '/') { i++; rx += '(?:.*/)?'; } else rx += '.*';
    } else if (c === '*') rx += '[^/]*';
    else if (c === '?') rx += '[^/]';
    else rx += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${rx}$`);
}

export interface RedactorConfig {
  /** JSON files `{ hashes: string[] }` of sha256(salt + lowercase token); a missing file adds nothing. */
  readonly hashListFiles: readonly string[];
  readonly salt: string;
}

export interface Redactor {
  readonly size: number;
  (text: string): string;
}

const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g;
const RESERVED_DOMAIN = /(?:^|\.)(?:example\.(?:com|org|net)|invalid|test|example|localhost)$/i;
const REDACTED = '[redacted]';

/**
 * A redactor that replaces every `[a-z0-9]+` token whose salted hash is on the list, and every email address outside the
 * reserved test domains. The list holds hashes only, so neither this code nor its output ever names a person.
 */
export function redactor(cfg: RedactorConfig): Redactor {
  const hashes = new Set<string>();
  for (const file of cfg.hashListFiles) {
    if (!existsSync(file)) continue;
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const list = typeof raw === 'object' && raw !== null ? Reflect.get(raw, 'hashes') : undefined;
    if (Array.isArray(list)) for (const h of list) if (typeof h === 'string') hashes.add(h);
  }
  const memo = new Map<string, boolean>();
  const known = (tok: string): boolean => {
    const t = tok.toLowerCase();
    let hit = memo.get(t);
    if (hit === undefined) { hit = hashes.has(sha256(cfg.salt + t)); memo.set(t, hit); }
    return hit;
  };
  const fn = (text: string): string => {
    const out = text.replace(EMAIL, (m, domain: string) => (RESERVED_DOMAIN.test(domain) ? m : '[email]'));
    return hashes.size > 0 ? out.replace(/[A-Za-z0-9]+/g, (tok) => (known(tok) ? REDACTED : tok)) : out;
  };
  return Object.assign(fn, { size: hashes.size });
}

/** The 1-based line of `text` that best matches `words` (most distinct words; a Markdown heading wins ties), or 1. */
export function bestLine(text: string, words: readonly string[]): number {
  if (words.length === 0) return 1;
  let best = 1, bestScore = 0;
  const lines = text.split('\n');
  for (const [i, line] of lines.entries()) {
    const n = ` ${norm(line)} `;
    let score = 0;
    for (const w of words) if (n.includes(` ${w} `) || (w.length >= 5 && n.includes(w))) score += 2;
    if (score > 0 && /^\s*#{1,6}\s/.test(line)) score += 1;
    if (score > bestScore) { bestScore = score; best = i + 1; }
  }
  return best;
}
