// Which files/tests reference a changed file or folder by string literal instead of importing it:
// e.g. `readFileSync(join(root, 'dir', 'file.ts'))`. Uses the zero-dep Rust `siso-fact-index` binary when present
// and fresh (mtime >= all crate sources), and transparently falls back to a memoized pure-TS reference matcher.
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { sha256 } from '../contract/contract.api.ts';

const IMPORTED = /\b(?:from|import|require)\s*\(?\s*(['"])[^'"\n]*\1/g;
const JOINED = /(['"`])\s*,\s*(['"`])/g;
const CODE_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TEST_FILE = /(?:^|\/)(?:__tests__\/.*|[^/]*\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx))$/;

/** Basenames common across folders; require `<parent>/<base>` so editing one `index.ts` does not match all others. */
const GENERIC_FILES: ReadonlySet<string> = new Set([
  'index.ts', 'index.js', 'index.mts', 'index.mjs',
  'types.ts', 'utils.ts', 'common.ts', 'helpers.ts', 'constants.ts',
]);

/** Folder names too common to match alone as a bare single segment; still matched via two-segment `parent/child`. */
const GENERIC_DIRS: ReadonlySet<string> = new Set([
  'bin', 'test', 'tests', 'src', 'lib', 'db', 'http', 'routes', 'features', 'fixtures', 'utils',
  'shared', 'common', 'adapters', 'workers', 'jobs', 'pages', 'components', 'scripts', 'docs',
  'ops', 'apps', 'packages', 'packs', 'core', 'modules',
]);

export const FACT_INDEX_SOURCES: readonly string[] = ['Cargo.toml', 'Cargo.lock', 'src/lib.rs', 'src/main.rs'];
const DEFAULT_CRATE_DIR = join(import.meta.dirname, '../../crates/siso-fact-index');
const DEFAULT_TIMEOUT_MS = 30_000;

/** Per-reader memoization of cleaned source text so repeated queries read each file at most once. */
const CLEANED_BY_READER = new WeakMap<(path: string) => string, Map<string, string>>();

export const isFactCodeFile = (rel: string): boolean => CODE_EXT.test(rel);
export const isFactTestFile = (rel: string): boolean => TEST_FILE.test(rel);

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const literalAlt = (names: Iterable<string>): string => [...new Set(names)].map(escapeRegex).join('|');

function fileToken(f: string): string {
  const base = posix.basename(f);
  if (!GENERIC_FILES.has(base)) return base;
  const dir = posix.dirname(f);
  return dir === '.' ? base : `${posix.basename(dir)}/${base}`;
}

export interface NamingChange {
  readonly changed: readonly string[];
  readonly affectedFiles?: readonly string[];
}

export interface NamingQuery {
  readonly fileSingle: readonly string[];
  readonly filePair: readonly string[];
  readonly twoSeg: readonly string[];
  readonly oneSeg: readonly string[];
}

export interface NativeFactOptions {
  readonly onFallback?: () => void;
  readonly bin?: string;
  readonly cachePath?: string;
  readonly crateDir?: string;
  readonly timeoutMs?: number;
}

/** Optional reader tag allowing callers with a real repo root to engage `siso-fact-index` automatically. */
export interface RootedReader {
  (path: string): string;
  readonly repoRoot?: string;
}

export interface ClosureRow {
  readonly file: string;
  readonly closure: { readonly files: readonly string[] };
}

export function buildNamingQuery(landed: NamingChange): NamingQuery {
  if (landed.changed.length === 0) return { fileSingle: [], filePair: [], twoSeg: [], oneSeg: [] };
  const affected = landed.affectedFiles ?? [];
  const fileSingle = new Set<string>();
  const filePair = new Set<string>();
  for (const f of [...landed.changed, ...affected.filter((p) => !isFactTestFile(p))]) {
    const tok = fileToken(f);
    if (tok.includes('/')) filePair.add(tok);
    else fileSingle.add(tok);
  }
  const twoSeg = new Set<string>();
  for (const f of landed.changed) {
    const parts = f.split('/').slice(0, -1);
    for (let i = 0; i + 1 < parts.length; i++) twoSeg.add(`${parts[i] ?? ''}/${parts[i + 1] ?? ''}`);
  }
  const oneSeg = new Set<string>();
  for (const f of landed.changed) {
    if (isFactTestFile(f)) continue;
    const last = f.split('/').slice(0, -1).at(-1);
    if (last !== undefined && !GENERIC_DIRS.has(last)) oneSeg.add(last);
  }
  return { fileSingle: [...fileSingle], filePair: [...filePair], twoSeg: [...twoSeg], oneSeg: [...oneSeg] };
}

function cleanedText(read: (path: string) => string, path: string): string {
  let cache = CLEANED_BY_READER.get(read);
  if (cache === undefined) {
    cache = new Map<string, string>();
    CLEANED_BY_READER.set(read, cache);
  }
  let text = cache.get(path);
  if (text === undefined) {
    let raw = '';
    try { raw = read(path); } catch { raw = ''; }
    text = raw.replace(IMPORTED, '').replace(JOINED, '/');
    cache.set(path, text);
  }
  return text;
}

/** True iff `binPath` is a regular file at least as new as every existing source file. With no source at all nothing shows that it is fresh. */
export function isNativeBinFresh(binPath: string, sourcePaths: readonly string[]): boolean {
  const binStat = statSync(binPath, { throwIfNoEntry: false });
  if (binStat === undefined || !binStat.isFile()) return false;
  let sources = 0;
  for (const src of sourcePaths) {
    const srcStat = statSync(src, { throwIfNoEntry: false });
    if (srcStat === undefined) continue;
    if (srcStat.mtimeMs > binStat.mtimeMs) return false;
    sources += 1;
  }
  return sources > 0;
}

const crateSourcePaths = (crateDir: string): string[] => FACT_INDEX_SOURCES.map((rel) => join(crateDir, rel));

/** True iff the binary may be run and, where checksums.sha256 lies beside it, is the one that this list names. */
function isIntact(binary: string): boolean {
  try {
    accessSync(binary, constants.X_OK);
    const list = join(dirname(binary), 'checksums.sha256');
    if (!existsSync(list)) return true;
    const rows = readFileSync(list, 'utf8').split(/\r?\n/).map((line) => /^([\da-f]{64})\s+\*?(?:\.\/)?(.+)$/i.exec(line));
    const pins = rows.filter((row) => row?.[2] === basename(binary)).map((row) => row?.[1]?.toLowerCase());
    return pins.length === 1 && pins[0] === sha256(readFileSync(binary));
  } catch {
    return false;
  }
}

/**
 * Locate a fresh prebuilt `siso-fact-index`, or null if every one is missing, stale or damaged. SISO_FACT_INDEX_BIN names the only one to
 * use. Without it: `root/.out/`, then the cache of `siso hydrate-native`, then Cargo's own target. SISO_NATIVE_OFF=1 turns the search off.
 */
export function findFactIndexBin(
  root: string,
  opts: { readonly crateDir?: string; readonly candidates?: readonly string[]; readonly env?: NodeJS.ProcessEnv } = {},
): string | null {
  const env = opts.env ?? process.env;
  const crateDir = opts.crateDir ?? DEFAULT_CRATE_DIR;
  const ext = process.platform === 'win32' ? '.exe' : '';
  const named = env['SISO_FACT_INDEX_BIN'];
  const cache = env['SISO_NATIVE_BIN_DIR'] ?? join(homedir(), '.cache/siso-ecosystem/bin');
  const candidates = opts.candidates ?? (named !== undefined ? [resolve(named)] : env['SISO_NATIVE_OFF'] === '1' ? [] : [
    join(root, `.out/bin/siso-fact-index${ext}`),
    join(root, `.out/cargo-target-fact-index/release/siso-fact-index${ext}`),
    join(root, `.out/cargo-target/release/siso-fact-index${ext}`),
    resolve(cache, `siso-fact-index-${process.platform}-${process.arch}`),
    join(crateDir, `target/release/siso-fact-index${ext}`),
  ]);
  const sources = crateSourcePaths(crateDir);
  return candidates.find((candidate) => isNativeBinFresh(candidate, sources) && isIntact(candidate)) ?? null;
}

/** Pure-TS reference matcher: returns code files in `files` whose non-import text names any target in `landed`. */
export function filesNamingJs(
  files: readonly string[],
  read: (path: string) => string,
  landed: NamingChange,
): string[] {
  if (landed.changed.length === 0) return [];
  const q = buildNamingQuery(landed);
  const filesAlt = literalAlt([...q.fileSingle, ...q.filePair]);
  const twoSegAlt = literalAlt(q.twoSeg);
  const oneSegAlt = literalAlt(q.oneSeg);
  const clauses: string[] = [];
  if (filesAlt !== '') clauses.push(`(?:^|[/'"\`])(?:${filesAlt})(?:$|[/'"\`])`);
  if (twoSegAlt !== '') clauses.push(`(?:^|[/'"\`])(?:${twoSegAlt})/?['"\`]`);
  if (oneSegAlt !== '') {
    clauses.push(`\\b(?:join|resolve|list|walk|readdir(?:Sync)?|readFile(?:Sync)?|URL)\\s*\\([^)\\n]*[/'"\`](?:${oneSegAlt})/?['"\`]`);
  }
  if (clauses.length === 0) return [];
  const names = new RegExp(clauses.join('|'), 'm');
  return files.filter((f) => isFactCodeFile(f) && names.test(cleanedText(read, f)));
}

/** Run the pure-Rust parallel fact indexer against `root`, returning null if binary is missing, stale, or fails. */
export function filesNamingNative(
  root: string,
  files: readonly string[],
  landed: NamingChange,
  opts: NativeFactOptions = {},
): string[] | null {
  if (landed.changed.length === 0) return [];
  const crateDir = opts.crateDir ?? DEFAULT_CRATE_DIR;
  const sources = crateSourcePaths(crateDir);
  const bin = opts.bin !== undefined
    ? (isNativeBinFresh(opts.bin, sources) ? opts.bin : null)
    : findFactIndexBin(root, { crateDir });
  if (bin === null) return null;

  const q = buildNamingQuery(landed);
  if (q.fileSingle.length === 0 && q.filePair.length === 0 && q.twoSeg.length === 0 && q.oneSeg.length === 0) {
    return [];
  }

  const codeFiles = files.filter(isFactCodeFile);
  if (codeFiles.length === 0) return [];
  const cachePath = opts.cachePath ?? join(root, '.out/fact-index/cache-v2.bin');
  const section = (name: string, items: readonly string[]): string =>
    items.length === 0 ? `${name} 0\n` : `${name} ${items.length}\n${items.join('\n')}\n`;
  const payload = `ROOT ${root}\nCACHE ${cachePath}\n`
    + section('FILES', codeFiles)
    + section('Q_FILE_SINGLE', q.fileSingle)
    + section('Q_FILE_PAIR', q.filePair)
    + section('Q_TWO_SEG', q.twoSeg)
    + section('Q_ONE_SEG', q.oneSeg);

  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const res = spawnSync(bin, [], { input: payload, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout });
  if (res.status !== 0 || res.error !== undefined) return null;
  return res.stdout === '' ? [] : res.stdout.trimEnd().split('\n').filter((l) => l !== '');
}

/** Match code files referencing `landed`, using the fresh native binary when `read.repoRoot` is set, else pure TS. */
export function filesNaming(
  files: readonly string[],
  read: RootedReader,
  landed: NamingChange,
  opts: NativeFactOptions = {},
): string[] {
  if (landed.changed.length === 0) return [];
  if (read.repoRoot !== undefined) {
    const native = filesNamingNative(read.repoRoot, files, landed, opts);
    if (native !== null) return native;
    opts.onFallback?.();
  }
  return filesNamingJs(files, read, landed);
}

/** Build a RootedReader backed by UTF-8 disk reads under `repoRoot`. */
export function diskReader(repoRoot: string): RootedReader {
  return Object.assign((rel: string): string => readFileSync(join(repoRoot, rel), 'utf8'), { repoRoot });
}

/** Return every row file whose own source or import closure contains a non-import literal reference to `landed`. */
export function testsNamingRows<T extends ClosureRow>(
  rows: readonly T[],
  read: RootedReader,
  landed: NamingChange,
  opts: NativeFactOptions = {},
): Set<string> {
  if (landed.changed.length === 0 || rows.length === 0) return new Set();
  const pool = new Set<string>();
  for (const r of rows) {
    pool.add(r.file);
    for (const f of r.closure.files) pool.add(f);
  }
  const hits = new Set(filesNaming([...pool], read, landed, opts));
  if (hits.size === 0) return new Set();
  const out = new Set<string>();
  for (const r of rows) {
    if (hits.has(r.file) || r.closure.files.some((f) => hits.has(f))) out.add(r.file);
  }
  return out;
}
