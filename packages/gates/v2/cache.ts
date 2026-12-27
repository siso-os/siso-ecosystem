// Only file-local analysis is portable. Rebuild repository checks from this run's files, Git state and graph.
import { spawnSync } from 'node:child_process';
import { hash as cryptoHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync, type BigIntStats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { isRecord, parseJson, sha256 } from '../../contract/contract.api.ts';
import type { Exemption } from './exemptions.ts';
import type { FileGraphFacts, RawImport } from './layer-order.ts';
import { resolveBin } from './lint-owners.ts';
import { keep } from './packs.ts';
import type { Finding } from './types.ts';
export interface CachedFile {
  readonly lexLine: number;
  readonly js: readonly Finding[]; readonly ex: readonly Exemption[]; readonly exF: readonly Finding[];
  readonly graph: FileGraphFacts | null; readonly own: readonly Finding[]; readonly kit: readonly Finding[];
}
const ROOT = join(import.meta.dirname, '../../..');
const isStr = (v: unknown): v is string => typeof v === 'string', isNum = (v: unknown): v is number => typeof v === 'number';
const HASH_MEMO = new Map<string, { readonly stamp: string; readonly hash: string }>();
const RACY_NS = 2_000_000_000n; // a file touched this recently can change again without its times moving, so it is read every time
function loadBinCache(file: string): Record<string, { stamp: string; hash: string }> {
  try {
    const raw = parseJson(readFileSync(file, 'utf8'));
    if (!isRecord(raw)) return {};
    const out: Record<string, { stamp: string; hash: string }> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (isRecord(v) && isStr(v['stamp']) && isStr(v['hash'])) out[k] = { stamp: v['stamp'], hash: v['hash'] };
    }
    return out;
  } catch { return {}; }
}
function digest(
  path: string,
  binCache: Record<string, { stamp: string; hash: string }>,
  dirty: { v: boolean },
  clock: () => number,
): string {
  const real = realpathSync(path), st = statSync(real, { bigint: true });
  if (st.isFile()) {
    const { dev, ino, size, mtimeNs, ctimeNs } = st;
    const stamp = `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
    const settled = BigInt(clock()) * 1_000_000n - ctimeNs > RACY_NS;
    if (settled) {
      const hit = HASH_MEMO.get(real);
      if (hit && hit.stamp === stamp) return hit.hash;
      if (size >= 1_048_576n) {
        const disk = binCache[real];
        if (disk && disk.stamp === stamp) { HASH_MEMO.set(real, disk); return disk.hash; }
      }
    }
    const hash = sha256(readFileSync(real));
    if (settled) {
      HASH_MEMO.set(real, { stamp, hash });
      if (size >= 1_048_576n) { binCache[real] = { stamp, hash }; dirty.v = true; }
    }
    return hash;
  }
  return sha256(JSON.stringify(readdirSync(real).toSorted().map((name) => [name, digest(join(real, name), binCache, dirty, clock)])));
}
function saveBinCache(dir: string, file: string, data: unknown): boolean {
  try { mkdirSync(dir, { recursive: true }); writeFileSync(file, JSON.stringify(data)); return true; } catch { return false; }
}
export function cachePathOf(
  repo: string,
  env: Readonly<Record<string, string | undefined>>,
  config: string,
  clock: () => number = Date.now,
): string | null {
  try {
    const ast = resolveBin(repo, 'ast-grep'), ox = resolveBin(repo, 'oxlint');
    if (ast === 'ast-grep' || ox === 'oxlint' || process.env['NAPI_RS_NATIVE_LIBRARY_PATH']) return null;
    const baseDir = env['SISO_GATES_CACHE_DIR'] || join(env['XDG_CACHE_HOME'] || join(homedir(), '.cache'), 'siso/gates');
    const binFile = join(baseDir, '.bin-hashes'), binCache = loadBinCache(binFile), dirty = { v: false };
    // Hash the analyzer slices including transitive imports, nested rules and the native code behind npm's oxlint launcher.
    const inputs = ['sgconfig.yml', 'packages/engine/pin.json', 'packages/gates', 'packages/scan', 'packages/contract',
      'packages/lint/oxlint.json', 'packages/lint/ast-grep/rules'];
    const oxRoot = dirname(dirname(realpathSync(ox)));
    const sgRoot = dirname(dirname(realpathSync(ast))), tools = [digest(ast, binCache, dirty, clock), digest(ox, binCache, dirty, clock)];
    if (basename(sgRoot) === '@ast-grep') tools.push(digest(sgRoot, binCache, dirty, clock)); // the launcher may start a binary beside it
    if (basename(oxRoot) === 'oxlint') {
      tools.push(digest(oxRoot, binCache, dirty, clock), digest(join(dirname(oxRoot), '@oxlint'), binCache, dirty, clock));
    }
    const key = sha256(JSON.stringify([
      process.version, process.platform, process.arch, config, tools, inputs.map((p) => digest(join(ROOT, p), binCache, dirty, clock)),
    ]));
    if (dirty.v) saveBinCache(baseDir, binFile, binCache);
    return join(baseDir, key);
  } catch { return null; }
}
const DAYS = 7, KEYS = 16;
/** Marks this key as in use and drops keys that no run used for a week, or that sixteen newer ones came after; a few a run. */
export function tidy(dir: string, now: number = Date.now()): void {
  const base = dirname(dir), at = now / 1000, last = (n: string): number => statSync(join(base, n), { throwIfNoEntry: false })?.mtimeMs ?? now;
  try {
    if (existsSync(dir)) utimesSync(dir, at, at);
    const names = readdirSync(base).filter((n) => /^(?:[0-9a-f]{64}|\.contents-[0-9a-f]{32})$/.test(n) && n !== basename(dir));
    const old = names.map((n) => ({ n, at: last(n) })).toSorted((a, b) => b.at - a.at);
    const keys = old.filter((o) => !o.n.startsWith('.')), late = new Set(keys.slice(KEYS - 1));
    for (const o of old.filter((x) => late.has(x) || now - x.at > DAYS * 86_400_000).slice(-4)) rmSync(join(base, o.n), { recursive: true, force: true });
  } catch (e) { process.stderr.write(`gates: the cache was not tidied: ${e instanceof Error ? e.message : String(e)}\n`); }
}
/** The fingerprint of a source file. One whose size, inode and times are those of the last run is not read again. */
export interface Contents {
  /** With what a listing at that moment saw of the file, it is not looked at again. */
  readonly of: (file: string, seen?: BigIntStats, at?: number) => string; readonly save: () => void;
}
const BLOB_CACHE_FILE = '.blob-sha256', BLOB_CACHE_MAX = 65_536;
const GIT_OPTS = { encoding: 'utf8', timeout: 5_000, maxBuffer: 64 * 1024 * 1024 } as const;
const CLEAN_INDEX_RE = /^H (?:100644|100755) ([0-9a-f]{40}) 0$/;
const BLOB_KEY_RE = /^[0-9a-f]{40}:(?:0|[1-9][0-9]*)$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const gitBlobId = (buf: Uint8Array): string => cryptoHash('sha1', Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf]));
function loadBlobCache(file: string): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const raw = parseJson(readFileSync(file, 'utf8'));
    if (!isRecord(raw)) return out;
    for (const [k, v] of Object.entries(raw)) {
      if (BLOB_KEY_RE.test(k) && isStr(v) && SHA256_RE.test(v)) out.set(k, v);
    }
  } catch { return new Map(); }
  return out;
}
function saveBlobCache(file: string, learned: ReadonlyMap<string, string>): boolean {
  const merged = loadBlobCache(file);
  for (const [k, v] of learned) { merged.delete(k); merged.set(k, v); }
  const entries = [...merged];
  const bounded = entries.length > BLOB_CACHE_MAX ? entries.slice(-BLOB_CACHE_MAX) : entries;
  return keep(file, JSON.stringify(Object.fromEntries(bounded)));
}
/** Maps tracked, normal (H), stage-0 regular files that match the working tree to their 40-hex Git blob OID; fails closed to empty. */
function loadCleanBlobs(repo: string): Map<string, string> {
  if (!existsSync(join(repo, '.git'))) return new Map();
  const ls = spawnSync('git', ['--no-optional-locks', '-C', repo, 'ls-files', '-s', '-v', '-z'], GIT_OPTS);
  if (ls.error || ls.status !== 0) return new Map();
  const clean = new Map<string, string>();
  for (const rec of ls.stdout.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const m = CLEAN_INDEX_RE.exec(rec.slice(0, tab)), file = rec.slice(tab + 1);
    if (m?.[1] && file && !file.includes('\uFFFD')) clean.set(file, m[1]);
  }
  if (!clean.size) return clean;
  const dirty = spawnSync('git', ['--no-optional-locks', '-C', repo, 'diff-files', '--name-only', '-z'], GIT_OPTS);
  if (dirty.error || dirty.status !== 0) return new Map();
  for (const file of dirty.stdout.split('\0')) if (file) clean.delete(file);
  return clean;
}
export function openContents(dir: string, repo: string, clock: () => number = Date.now): Contents {
  const base = dirname(dir), path = join(base, `.contents-${sha256(resolve(repo)).slice(0, 32)}`), known = loadBinCache(path);
  const blobPath = join(base, BLOB_CACHE_FILE), cleanBlobs = loadCleanBlobs(repo);
  const blobMap = cleanBlobs.size > 0 ? loadBlobCache(blobPath) : new Map<string, string>(), learnedBlobs = new Map<string, string>();
  let fresh = false;
  return {
    of: (file, seen, at = clock()) => {
      const full = join(repo, file);
      const oid = seen !== undefined && seen.isFile() ? cleanBlobs.get(file) : undefined;
      const blobKey = oid !== undefined && seen !== undefined ? `${oid}:${seen.size}` : null;
      if (blobKey !== null) {
        const blobHit = blobMap.get(blobKey);
        if (blobHit !== undefined) return blobHit;
      }
      const { dev, ino, size, mtimeNs, ctimeNs } = seen ?? statSync(full, { bigint: true });
      const stamp = `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`, settled = BigInt(at) * 1_000_000n - ctimeNs > RACY_NS;
      const hit = Object.hasOwn(known, file) ? known[file] : undefined;
      if (settled && hit?.stamp === stamp) return hit.hash;
      const buf = readFileSync(full), hash = sha256(buf);
      if (blobKey !== null && oid !== undefined && seen !== undefined && BigInt(buf.length) === seen.size && gitBlobId(buf) === oid) {
        blobMap.set(blobKey, hash);
        learnedBlobs.set(blobKey, hash);
      } else if (settled) {
        known[file] = { stamp, hash };
        fresh = true;
      }
      return hash;
    },
    save: () => {
      if (fresh && keep(path, JSON.stringify(known))) fresh = false;
      if (learnedBlobs.size > 0 && saveBlobCache(blobPath, learnedBlobs)) learnedBlobs.clear();
    },
  };
}
export const entryKey = (file: string, ignored: boolean, content: string, day = ''): string => sha256(JSON.stringify([file, ignored, content, day]));
function asFindings(v: unknown): Finding[] | null {
  if (!Array.isArray(v)) return null;
  const out: Finding[] = [];
  for (const x of v) {
    if (!isRecord(x) || !isStr(x['gate']) || !isStr(x['rule']) || !isStr(x['file']) || !isNum(x['line'])
      || (x['severity'] !== 'error' && x['severity'] !== 'warn') || (x['kind'] !== 'safety' && x['kind'] !== 'rewrite')
      || !isStr(x['see']) || !isStr(x['message']) || !isStr(x['fix'])) return null;
    out.push({ gate: x['gate'], rule: x['rule'], file: x['file'], line: x['line'], severity: x['severity'],
      kind: x['kind'], see: x['see'], message: x['message'], fix: x['fix'] });
  }
  return out;
}
function asExemptions(v: unknown): Exemption[] | null {
  if (!Array.isArray(v)) return null;
  const out: Exemption[] = [];
  for (const x of v) {
    if (!isRecord(x) || !isStr(x['file']) || !isNum(x['line']) || !isStr(x['rule']) || !isStr(x['reason']) || !isStr(x['expires'])) return null;
    out.push({ file: x['file'], line: x['line'], rule: x['rule'], reason: x['reason'], expires: x['expires'] });
  }
  return out;
}
function asGraph(v: unknown): FileGraphFacts | null | undefined {
  if (v === null) return null;
  if (!isRecord(v) || !Array.isArray(v['imports']) || !Array.isArray(v['exports'])) return undefined;
  const imports: RawImport[] = [], exports: [string, number][] = [];
  for (const x of v['imports']) {
    if (!isRecord(x) || !isStr(x['spec']) || !isNum(x['line']) || !Array.isArray(x['names'])
      || typeof x['star'] !== 'boolean' || typeof x['typeOnly'] !== 'boolean') return undefined;
    const names = x['names'].filter(isStr);
    if (names.length !== x['names'].length) return undefined;
    imports.push({ spec: x['spec'], line: x['line'], names, star: x['star'], typeOnly: x['typeOnly'] });
  }
  for (const p of v['exports']) {
    if (!Array.isArray(p) || p.length !== 2 || !isStr(p[0]) || !isNum(p[1])) return undefined;
    exports.push([p[0], p[1]]);
  }
  return { imports, exports };
}
/** Only a waiver has a date: a file without one has the same answer every day. */
export const sameEveryDay = (file: CachedFile): boolean => file.ex.length === 0 && file.exF.length === 0;
/** What a pack holds for one file, or null when it is not that. */
export function asEntry(v: unknown): CachedFile | null {
  if (!isRecord(v) || !isNum(v['lexLine'])) return null;
  const js = asFindings(v['js']), ex = asExemptions(v['ex']), exF = asFindings(v['exF']),
    own = asFindings(v['own']), kit = asFindings(v['kit']), graph = asGraph(v['graph']);
  return js && ex && exF && own && kit && graph !== undefined ? { js, ex, exF, graph, lexLine: v['lexLine'], own, kit } : null;
}
