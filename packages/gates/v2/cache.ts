// Only file-local analysis is portable. Rebuild repository checks from this run's files, Git state and graph.
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { isRecord, parseJson, sha256, writeFileWhole } from '../../contract/contract.api.ts';
import type { Exemption } from './exemptions.ts';
import type { FileGraphFacts, RawImport } from './layer-order.ts';
import { resolveBin } from './lint-owners.ts';
import type { Finding } from './types.ts';
export interface CachedFile {
  readonly lexLine: number;
  readonly js: readonly Finding[]; readonly ex: readonly Exemption[]; readonly exF: readonly Finding[];
  readonly graph: FileGraphFacts | null; readonly own: readonly Finding[]; readonly kit: readonly Finding[];
}
const ROOT = join(import.meta.dirname, '../../..');
const isStr = (v: unknown): v is string => typeof v === 'string', isNum = (v: unknown): v is number => typeof v === 'number';
const HASH_MEMO = new Map<string, { readonly stamp: string; readonly hash: string }>();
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
function digest(path: string, binCache: Record<string, { stamp: string; hash: string }>, dirty: { v: boolean }): string {
  const real = realpathSync(path), st = statSync(real);
  if (st.isFile()) {
    const { dev, ino, size, mtimeMs, ctimeMs } = st;
    const stamp = `${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`;
    const hit = HASH_MEMO.get(real);
    if (hit && hit.stamp === stamp) return hit.hash;
    if (size >= 1_048_576) {
      const disk = binCache[real];
      if (disk && disk.stamp === stamp) { HASH_MEMO.set(real, disk); return disk.hash; }
    }
    const hash = sha256(readFileSync(real));
    HASH_MEMO.set(real, { stamp, hash });
    if (size >= 1_048_576) { binCache[real] = { stamp, hash }; dirty.v = true; }
    return hash;
  }
  return sha256(JSON.stringify(readdirSync(real).toSorted().map((name) => [name, digest(join(real, name), binCache, dirty)])));
}
function saveBinCache(dir: string, file: string, data: unknown): boolean {
  try { mkdirSync(dir, { recursive: true }); writeFileSync(file, JSON.stringify(data)); return true; } catch { return false; }
}
export function cachePathOf(repo: string, env: Readonly<Record<string, string | undefined>>, config: string): string | null {
  try {
    const ast = resolveBin(repo, 'ast-grep'), ox = resolveBin(repo, 'oxlint');
    if (ast === 'ast-grep' || ox === 'oxlint' || process.env['NAPI_RS_NATIVE_LIBRARY_PATH']) return null;
    const baseDir = env['SISO_GATES_CACHE_DIR'] || join(env['XDG_CACHE_HOME'] || join(homedir(), '.cache'), 'siso/gates');
    const binFile = join(baseDir, '.bin-hashes'), binCache = loadBinCache(binFile), dirty = { v: false };
    // Hash the analyzer slices including transitive imports, nested rules and the native code behind npm's oxlint launcher.
    const inputs = ['sgconfig.yml', 'packages/gates', 'packages/scan', 'packages/contract', 'packages/lint/oxlint.json', 'packages/lint/ast-grep/rules'];
    const oxRoot = dirname(dirname(realpathSync(ox)));
    const tools = [digest(ast, binCache, dirty), digest(ox, binCache, dirty)];
    if (basename(oxRoot) === 'oxlint') tools.push(digest(oxRoot, binCache, dirty), digest(join(dirname(oxRoot), '@oxlint'), binCache, dirty));
    const key = sha256(JSON.stringify([
      process.version, process.platform, process.arch, config, tools, inputs.map((p) => digest(join(ROOT, p), binCache, dirty)),
    ]));
    if (dirty.v) saveBinCache(baseDir, binFile, binCache);
    return join(baseDir, key);
  } catch { return null; }
}
/** The fingerprint of a source file. One whose size, inode and times are those of the last run is not read again. */
export interface Contents { readonly of: (file: string) => string; readonly save: () => void }
const RACY_NS = 2_000_000_000n; // a file touched this recently can change again without its times moving, so it is read every time
export function openContents(dir: string, repo: string): Contents {
  const path = join(dirname(dir), `.contents-${sha256(resolve(repo)).slice(0, 32)}`), known = loadBinCache(path);
  let fresh = false;
  return {
    of: (file) => {
      const full = join(repo, file), now = BigInt(Date.now()) * 1_000_000n;
      const { dev, ino, size, mtimeNs, ctimeNs } = statSync(full, { bigint: true });
      const stamp = `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`, settled = now - ctimeNs > RACY_NS;
      const hit = Object.hasOwn(known, file) ? known[file] : undefined;
      if (settled && hit?.stamp === stamp) return hit.hash;
      const hash = sha256(readFileSync(full));
      if (settled) { known[file] = { stamp, hash }; fresh = true; }
      return hash;
    },
    save: () => { if (fresh) keep(path, JSON.stringify(known)); },
  };
}
export const entryKey = (file: string, ignored: boolean, content: string): string => sha256(JSON.stringify([file, ignored, content]));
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
function asEntry(v: unknown): CachedFile | null {
  if (!isRecord(v) || !isNum(v['lexLine'])) return null;
  const js = asFindings(v['js']), ex = asExemptions(v['ex']), exF = asFindings(v['exF']),
    own = asFindings(v['own']), kit = asFindings(v['kit']), graph = asGraph(v['graph']);
  return js && ex && exF && own && kit && graph !== undefined ? { js, ex, exF, graph, lexLine: v['lexLine'], own, kit } : null;
}
function keep(path: string, text: string): boolean {
  try { writeFileWhole(path, text, { mode: 0o600 }); return true; } catch { return false; }
}
/** A run adds one pack with all it learned: a checksum, then a line `<key> <entry>` each. Packs never change, so runs beside each other
 *  lose nothing; a run that finds many makes them one. An entry is parsed when it is asked for. */
const PACKS_MAX = 16, KEY = 64;
const packText = (dir: string, body: string): string => `${sha256(basename(dir) + body)}\n${body}`;
function readPack(dir: string, name: string): string[] {
  try {
    const text = readFileSync(join(dir, name), 'utf8'), body = text.slice(text.indexOf('\n') + 1);
    return text === packText(dir, body) ? body.split('\n') : [];
  } catch { return []; }
}
export interface Entries { readonly get: (key: string) => CachedFile | null; readonly add: (learned: ReadonlyMap<string, CachedFile>) => void }
export function openEntries(dir: string): Entries {
  const all = new Map<string, string>();
  let names: string[] = [];
  try { names = readdirSync(dir).filter((n) => n.endsWith('.pack.json')); } catch { /* the first run of this key */ }
  for (const name of names) for (const line of readPack(dir, name)) all.set(line.slice(0, KEY), line);
  return {
    get: (key) => { const line = all.get(key); return line === undefined ? null : asEntry(parseJson(line.slice(KEY + 1))); },
    add: (learned) => {
      if (!learned.size) return;
      const lines = [...learned].map(([key, file]) => `${key} ${JSON.stringify(file)}`), merge = names.length >= PACKS_MAX;
      if (merge) for (const [key, line] of all) if (!learned.has(key)) lines.push(line);
      const body = lines.join('\n'), name = `${sha256(body)}.pack.json`;
      if (keep(join(dir, name), packText(dir, body)) && merge) for (const old of names) if (old !== name) rmSync(join(dir, old), { force: true });
    },
  };
}
