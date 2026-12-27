// Anonymous wildcard re-export (`export * from`) ratchet gate (`siso ci barrels`).
// Wildcard barrels invalidate name-based impact pruning; grandfather only exact existing edges.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as TS from 'typescript';
import { isRecord, parseJson } from '../contract/contract.api.ts';

export type WildcardCounts = Record<string, number>;

type ExtKind = 'T' | 'X' | 'S' | 'J';
type WildcardEdge = readonly [specifier: string, isTypeOnly: boolean, count: number];

interface BarrelCacheConfig {
  readonly dir: string;
  readonly readOnly: boolean;
}

interface CheckoutBlobs {
  readonly allFiles: readonly string[];
  readonly blobs: ReadonlyMap<string, string>;
}

const PACK_SCHEMA = 'siso-ci.wildcard-barrels/1';
const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BLOB_KEY_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64}):[TXSJ]$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const GIT_ENV = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_OPTIONAL_LOCKS: '0' });

const loadTs = (): typeof TS => createRequire(import.meta.url)('typescript');

function isBarrelCandidate(file: string): boolean {
  return /\.[cm]?[jt]sx?$/i.test(file)
    && !/(^|\/)(node_modules|\.out|\.bedrock|\.siso-kit)\//.test(file)
    && !/(^|\/)fixtures\/(lint\/bad|illegal|negative)\//.test(file);
}

function extKindOf(file: string): ExtKind | null {
  const m = /\.[cm]?([jt]sx?)$/i.exec(file);
  if (m === null) return null;
  const ext = (m[1] ?? '').toLowerCase();
  if (ext === 'tsx') return 'X';
  if (ext === 'jsx') return 'J';
  if (ext === 'ts') return 'T';
  return 'S';
}

function scanFileEdges(file: string, text: string, getTs: () => typeof TS): readonly WildcardEdge[] {
  if (!text.includes('*') || !/export\s*(?:type\s*)?[/*]/.test(text)) return [];
  const ts = getTs();
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const perEdge = new Map<string, [string, boolean, number]>();
  const visit = (n: TS.Node): void => {
    if (ts.isExportDeclaration(n) && !n.exportClause && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      const spec = n.moduleSpecifier.text;
      const isTypeOnly = n.isTypeOnly;
      const key = JSON.stringify([spec, isTypeOnly]);
      const prev = perEdge.get(key);
      if (prev) prev[2] += 1;
      else perEdge.set(key, [spec, isTypeOnly, 1]);
    }
    ts.forEachChild(n, visit);
  };
  visit(source);
  return [...perEdge.values()];
}

function addEdges(counts: WildcardCounts, file: string, edges: readonly WildcardEdge[]): void {
  for (const [specifier, isTypeOnly, count] of edges) {
    const key = JSON.stringify([file, specifier, isTypeOnly]);
    counts[key] = (counts[key] ?? 0) + count;
  }
}

/** Scan TypeScript/JavaScript files for anonymous `export * from` declarations using the TS AST. */
export function scanWildcardBarrels(files: readonly string[], read: (file: string) => string): WildcardCounts {
  let compiler: typeof TS | undefined;
  const getTs = (): typeof TS => (compiler ??= loadTs());
  const counts: WildcardCounts = {};
  for (const file of files.toSorted()) {
    if (!isBarrelCandidate(file)) continue;
    addEdges(counts, file, scanFileEdges(file, read(file), getTs));
  }
  return counts;
}

export function wildcardIncreases(current: WildcardCounts, allowed: WildcardCounts): string[] {
  return Object.entries(current)
    .filter(([key, count]) => count > (allowed[key] ?? 0))
    .map(([key, count]) => `${key} increased from ${allowed[key] ?? 0} to ${count}. Use named exports.`);
}

function listTrackedFiles(root: string): string[] {
  return execFileSync('git', ['--no-optional-locks', 'ls-files', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: GIT_ENV(),
  }).split('\0').filter(Boolean);
}

function changedTsFiles(root: string, base: string, baselineRel: string): string[] | undefined {
  if (!/^[\w./~^@-]+$/.test(base) || base.startsWith('-') || base.includes('..')) return undefined;
  try {
    const diff = execFileSync('git', ['--no-optional-locks', 'diff', '--name-status', '-z', '--no-renames', `${base}...HEAD`, '--'],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: GIT_ENV() });
    const fields = diff.split('\0');
    const files: string[] = [];
    for (let i = 0; i < fields.length - 1; i += 2) {
      const status = fields[i], file = fields[i + 1];
      if (!file || file.includes('\uFFFD') || file === baselineRel || /(^|\/)tsconfig\.json$/.test(file)) return undefined;
      if (status === 'D') continue;
      if (status !== 'A' && status !== 'M') return undefined;
      if (/\.[cm]?[jt]sx?$/i.test(file)) files.push(file);
    }
    return files;
  } catch {
    return undefined;
  }
}

function resolveBarrelCacheConfig(env: NodeJS.ProcessEnv): BarrelCacheConfig | null {
  if (env['SISO_WILDCARD_BARREL_CACHE'] === '0' || (env['SISO_TEST_OBS_DIR'] ?? '') !== '') return null;
  const explicit = env['SISO_WILDCARD_BARREL_CACHE_DIR'] ?? '';
  const casDir = env['SISO_TEST_CAS_DIR'] ?? '';
  const dir = explicit !== ''
    ? explicit
    : (casDir !== '' && casDir !== 'off'
      ? join(dirname(casDir), 'wildcard-barrels')
      : join(homedir(), '.cache', 'siso-ci', 'wildcard-barrels'));
  const readOnly = env['SISO_WILDCARD_BARREL_CACHE_READ_ONLY'] === '1' || env['SISO_TEST_CAS_READ_ONLY'] === '1';
  return { dir, readOnly };
}

function resolveTsVersion(): string {
  try {
    const req = createRequire(import.meta.url);
    const pkgPath = req.resolve('typescript/package.json');
    const parsed = parseJson(readFileSync(pkgPath, 'utf8'));
    if (isRecord(parsed) && typeof parsed['version'] === 'string') return parsed['version'];
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

function computeRulesDigest(): string {
  const selfSrc = readFileSync(fileURLToPath(import.meta.url));
  return createHash('sha256')
    .update(PACK_SCHEMA)
    .update('\0')
    .update(selfSrc)
    .update('\0')
    .update(resolveTsVersion())
    .digest('hex');
}

function checkoutBlobs(root: string): CheckoutBlobs | null {
  try {
    const env = GIT_ENV();
    const dirtyOut = execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'diff-files', '--name-only', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    const dirty = new Set(dirtyOut.split('\0').filter(Boolean));
    const listOut = execFileSync('git', ['--no-optional-locks', 'ls-files', '-c', '-s', '-v', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    const allFilesSet = new Set<string>();
    const blobs = new Map<string, string>();
    const ineligible = new Set<string>();
    for (const rec of listOut.split('\0')) {
      if (rec === '') continue;
      const tab = rec.indexOf('\t');
      if (tab < 0) return null;
      const meta = rec.slice(0, tab);
      const file = rec.slice(tab + 1);
      if (file === '') continue;
      allFilesSet.add(file);
      const parts = meta.split(' ');
      if (parts.length !== 4) {
        ineligible.add(file);
        blobs.delete(file);
        continue;
      }
      const [tag, mode, oid, stage] = parts;
      if (
        tag !== 'H'
        || (mode !== '100644' && mode !== '100755')
        || stage !== '0'
        || !oid
        || !OID_RE.test(oid)
        || dirty.has(file)
      ) {
        ineligible.add(file);
        blobs.delete(file);
        continue;
      }
      if (!ineligible.has(file)) blobs.set(file, oid);
    }
    return { allFiles: [...allFilesSet], blobs };
  } catch {
    return null;
  }
}

function parseEdges(raw: unknown): readonly WildcardEdge[] | null {
  if (!Array.isArray(raw)) return null;
  const out: WildcardEdge[] = [];
  for (const item of raw) {
    if (!Array.isArray(item) || item.length !== 3) return null;
    const [spec, isTypeOnly, count] = item;
    if (typeof spec !== 'string' || typeof isTypeOnly !== 'boolean' || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) {
      return null;
    }
    out.push([spec, isTypeOnly, count]);
  }
  return out;
}

function readPack(packPath: string, rulesDigest: string): Map<string, readonly WildcardEdge[]> {
  const empty = new Map<string, readonly WildcardEdge[]>();
  try {
    const doc = parseJson(readFileSync(packPath, 'utf8'));
    if (!isRecord(doc)) return empty;
    if (doc['schema'] !== PACK_SCHEMA || doc['rulesDigest'] !== rulesDigest) return empty;
    const expectedSha = doc['bodySha256'];
    if (typeof expectedSha !== 'string' || !SHA256_RE.test(expectedSha)) return empty;
    const rawEntries = doc['entries'];
    if (!isRecord(rawEntries)) return empty;
    const sorted: Record<string, readonly WildcardEdge[]> = {};
    const validated = new Map<string, readonly WildcardEdge[]>();
    for (const key of Object.keys(rawEntries).toSorted()) {
      if (!BLOB_KEY_RE.test(key)) return empty;
      const edges = parseEdges(rawEntries[key]);
      if (edges === null) return empty;
      sorted[key] = edges;
      validated.set(key, edges);
    }
    const actualSha = createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
    if (actualSha !== expectedSha) return empty;
    return validated;
  } catch {
    return empty;
  }
}

function writePackMerged(packPath: string, rulesDigest: string, additions: ReadonlyMap<string, readonly WildcardEdge[]>): void {
  if (additions.size === 0) return;
  const dir = dirname(packPath);
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomUUID()}`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const existing = readPack(packPath, rulesDigest);
    const merged: Record<string, readonly WildcardEdge[]> = {};
    const allKeys = new Set<string>([...existing.keys(), ...additions.keys()]);
    for (const key of [...allKeys].toSorted()) {
      const edges = additions.get(key) ?? existing.get(key);
      if (edges !== undefined) merged[key] = edges;
    }
    const bodySha256 = createHash('sha256').update(JSON.stringify(merged)).digest('hex');
    const payload = `${JSON.stringify({ schema: PACK_SCHEMA, rulesDigest, bodySha256, entries: merged })}\n`;
    const fd = openSync(tmpPath, 'wx', 0o600);
    try {
      writeFileSync(fd, payload, 'utf8');
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, packPath);
  } catch {
    rmSync(tmpPath, { force: true });
  }
}

function scanFullWithCache(root: string, cache: BarrelCacheConfig): WildcardCounts {
  const before = checkoutBlobs(root);
  if (before === null) {
    return scanWildcardBarrels(listTrackedFiles(root), (f) => readFileSync(resolve(root, f), 'utf8'));
  }
  const rulesDigest = computeRulesDigest();
  const packPath = join(cache.dir, `v1-${rulesDigest.slice(0, 16)}.pack`);
  const pack = readPack(packPath, rulesDigest);
  const newEntries = new Map<string, readonly WildcardEdge[]>();
  const newSources = new Map<string, { readonly file: string; readonly oid: string }>();
  let compiler: typeof TS | undefined;
  const getTs = (): typeof TS => (compiler ??= loadTs());
  const counts: WildcardCounts = {};

  for (const file of before.allFiles.toSorted()) {
    if (!isBarrelCandidate(file)) continue;
    const oid = before.blobs.get(file);
    const extKind = extKindOf(file);
    if (oid !== undefined && extKind !== null) {
      const cacheKey = `${oid}:${extKind}`;
      const hit = pack.get(cacheKey) ?? newEntries.get(cacheKey);
      if (hit !== undefined) {
        addEdges(counts, file, hit);
        continue;
      }
      const edges = scanFileEdges(file, readFileSync(resolve(root, file), 'utf8'), getTs);
      addEdges(counts, file, edges);
      newEntries.set(cacheKey, edges);
      newSources.set(cacheKey, { file, oid });
    } else {
      addEdges(counts, file, scanFileEdges(file, readFileSync(resolve(root, file), 'utf8'), getTs));
    }
  }

  if (!cache.readOnly && newEntries.size > 0) {
    const after = checkoutBlobs(root);
    if (after !== null) {
      const verified = new Map<string, readonly WildcardEdge[]>();
      for (const [cacheKey, edges] of newEntries) {
        const src = newSources.get(cacheKey);
        if (src !== undefined && after.blobs.get(src.file) === src.oid) verified.set(cacheKey, edges);
      }
      writePackMerged(packPath, rulesDigest, verified);
    }
  }
  return counts;
}

export function barrelsMain(argv: readonly string[], defaultRepo: string, out: (s: string) => void, err: (s: string) => void): number {
  if (argv.includes('--help') || argv.includes('-h')) {
    out('usage: siso ci barrels [--repo DIR] [--baseline FILE] [--changed BASE | --full] [--write]\n');
    return 0;
  }
  const flag = (name: string): string | undefined => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const root = resolve(flag('--repo') ?? defaultRepo);
  const baselineRel = flag('--baseline') ?? 'wildcard-barrel-baseline.json';
  const baselinePath = resolve(root, baselineRel);
  const base = flag('--changed');
  const write = argv.includes('--write') || argv.includes('--rebaseline');
  const full = argv.includes('--full') || write || process.env['GITHUB_REF'] === 'refs/heads/main';
  const files = !full && base ? changedTsFiles(root, base, baselineRel) : undefined;
  const cache = files === undefined ? resolveBarrelCacheConfig(process.env) : null;
  const current = files !== undefined
    ? scanWildcardBarrels(files, (f) => readFileSync(resolve(root, f), 'utf8'))
    : (cache !== null
      ? scanFullWithCache(root, cache)
      : scanWildcardBarrels(listTrackedFiles(root), (f) => readFileSync(resolve(root, f), 'utf8')));
  const allowed: WildcardCounts = {};
  if (existsSync(baselinePath)) {
    const data = parseJson(readFileSync(baselinePath, 'utf8'));
    if (!isRecord(data)) { err('ci barrels: baseline must be a JSON object\n'); return 2; }
    for (const [k, v] of Object.entries(data)) {
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) { err(`ci barrels: invalid baseline count for ${k}\n`); return 2; }
      allowed[k] = v;
    }
  }
  const problems = wildcardIncreases(current, allowed);
  if (problems.length > 0) {
    err(`${problems.join('\n')}\n`);
    return 1;
  }
  if (write) writeFileSync(baselinePath, `${JSON.stringify(current, null, 2)}\n`);
  out(`ci barrels: clean (${Object.keys(current).length} wildcard edge(s) within baseline)\n`);
  return 0;
}
