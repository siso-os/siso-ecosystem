// wildcard-barrel-gate: zero anonymous `export * from` barrel bloat gate with shrink-only baseline
// and content-addressed git-blob pack cache. Anonymous re-exports defeat tree-shaking and impacted-test
// pruning; only explicitly grandfathered edges are permitted and the baseline may only shrink.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as TS from 'typescript';
import { isRecord, parseJson, sha256, writeFileWhole } from '../../contract/contract.api.ts';

export const WILDCARD_BARREL_SCHEMA = 'siso.wildcard-barrels/1';

export type WildcardCounts = Record<string, number>;
export type WildcardEdge = readonly [specifier: string, isTypeOnly: boolean];

export interface WildcardBarrelBaseline {
  readonly schema: typeof WILDCARD_BARREL_SCHEMA;
  readonly counts: Readonly<WildcardCounts>;
}

export interface WildcardJudgement {
  readonly ok: boolean;
  readonly increases: readonly string[];
  readonly stale: readonly string[];
}

const BLOB_SHA_RE = /^[0-9a-f]{40}$/;
const CACHE_KEY_RE = /^[0-9a-f]{40}:[TXJS]$/;
const MAX_CACHE_ENTRIES = 24_000;
const MAYBE_STAR_RE = /export\s*(?:type\s*)?[/*]/;
const SELF_PATH = fileURLToPath(import.meta.url);
const SKIP_WALK = new Set(['.git', 'node_modules', '.out', '.bedrock', 'scratch', 'coverage', 'dist', 'build']);
const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const scriptKindKey = (file: string): 'X' | 'J' | 'S' | 'T' => (
  /\.tsx$/i.test(file) ? 'X' : /\.jsx$/i.test(file) ? 'J' : /\.[cm]?js$/i.test(file) ? 'S' : 'T'
);

function loadTypeScriptCompiler(): typeof TS {
  const req = createRequire(import.meta.url);
  try {
    return req('typescript') as typeof TS;
  } catch {
    const kitRoot = process.env['SISO_BEDROCK'] || process.env['SISO_KIT'] || '.bedrock';
    return req(resolve(kitRoot, 'node_modules/typescript')) as typeof TS;
  }
}

let cachedRulesDigest: string | null = null;
function rulesDigest(): string {
  if (cachedRulesDigest !== null) return cachedRulesDigest;
  cachedRulesDigest = sha256(`${WILDCARD_BARREL_SCHEMA}\0${readFileSync(SELF_PATH, 'utf8')}`);
  return cachedRulesDigest;
}

function resolveCacheDir(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env['SISO_TEST_OBS_DIR']) return null;
  if (env['SISO_WILDCARD_BARREL_CACHE'] === '0') return null;
  const explicit = env['SISO_WILDCARD_BARREL_CACHE_DIR'];
  if (explicit !== undefined && explicit !== '') return explicit;
  const cas = env['SISO_TEST_CAS_DIR'];
  if (cas !== undefined && cas !== '' && cas !== 'off') return join(dirname(cas), 'wildcard-barrels');
  return join(homedir(), '.cache', 'siso-ci', 'wildcard-barrels');
}

function isCacheReadOnly(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['SISO_WILDCARD_BARREL_CACHE_READ_ONLY'] === '1' || env['SISO_TEST_CAS_READ_ONLY'] === '1';
}

/** True when a repo-relative path should be scanned for anonymous `export * from` declarations. */
export function isWildcardCandidateFile(file: string): boolean {
  const norm = file.replaceAll('\\', '/');
  if (!/\.[cm]?[jt]sx?$/i.test(norm)) return false;
  if (/(^|\/)(node_modules|\.out|\.bedrock|\.git)\//.test(norm)) return false;
  if (/(^|\/)fixtures\/(lint\/bad|illegal|negative)\//.test(norm)) return false;
  return true;
}

/** Extract `[moduleSpecifier, isTypeOnly]` edges for anonymous `export * from` statements via TS AST. */
export function wildcardEdgesOf(file: string, text: string, getCompiler: () => typeof TS = loadTypeScriptCompiler): readonly WildcardEdge[] {
  if (!text.includes('*') || !MAYBE_STAR_RE.test(text)) return [];
  const ts = getCompiler();
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const edges: WildcardEdge[] = [];
  function visit(node: TS.Node): void {
    if (ts.isExportDeclaration(node) && !node.exportClause && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      edges.push([node.moduleSpecifier.text, node.isTypeOnly]);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return edges;
}

function addEdges(counts: WildcardCounts, file: string, edges: readonly WildcardEdge[]): void {
  for (const [spec, isTypeOnly] of edges) {
    const key = JSON.stringify([file, spec, isTypeOnly]);
    counts[key] = (counts[key] ?? 0) + 1;
  }
}

function loadPack(file: string, digest: string): Map<string, readonly WildcardEdge[]> {
  const out = new Map<string, readonly WildcardEdge[]>();
  if (!existsSync(file)) return out;
  try {
    const raw = readFileSync(file, 'utf8');
    const nl = raw.indexOf('\n');
    if (nl <= 0) return out;
    const header = parseJson(raw.slice(0, nl));
    if (!isRecord(header)) return out;
    if (header['schema'] !== WILDCARD_BARREL_SCHEMA || header['rulesDigest'] !== digest || typeof header['checksum'] !== 'string') {
      return out;
    }
    const body = raw.slice(nl + 1).trimEnd();
    if (sha256(body) !== header['checksum']) return out;
    const entries = parseJson(body);
    if (!isRecord(entries)) return out;
    for (const [key, val] of Object.entries(entries)) {
      if (!CACHE_KEY_RE.test(key) || !Array.isArray(val)) return new Map();
      const edges: WildcardEdge[] = [];
      for (const item of val as readonly unknown[]) {
        if (!Array.isArray(item) || item.length !== 2) return new Map();
        const spec: unknown = item[0];
        const isTypeOnly: unknown = item[1];
        if (typeof spec !== 'string' || typeof isTypeOnly !== 'boolean') return new Map();
        edges.push([spec, isTypeOnly]);
      }
      out.set(key, edges);
    }
    return out;
  } catch {
    return new Map();
  }
}

function savePack(
  file: string,
  digest: string,
  added: ReadonlyMap<string, readonly WildcardEdge[]>,
  prior: ReadonlyMap<string, readonly WildcardEdge[]>,
  active: ReadonlySet<string>,
): void {
  if (added.size === 0) return;
  const merged = new Map<string, readonly WildcardEdge[]>();
  const latest = loadPack(file, digest);
  for (const [k, v] of latest) merged.set(k, v);
  for (const [k, v] of prior) if (!merged.has(k)) merged.set(k, v);
  for (const [k, v] of added) merged.set(k, v);

  const bounded = new Map<string, readonly WildcardEdge[]>();
  for (const key of active) {
    const v = merged.get(key);
    if (v === undefined) continue;
    bounded.set(key, v);
    if (bounded.size >= MAX_CACHE_ENTRIES) break;
  }
  if (bounded.size < MAX_CACHE_ENTRIES) {
    for (const [key, v] of merged) {
      if (bounded.has(key)) continue;
      bounded.set(key, v);
      if (bounded.size >= MAX_CACHE_ENTRIES) break;
    }
  }
  const body = JSON.stringify(Object.fromEntries(bounded));
  const header = JSON.stringify({ schema: WILDCARD_BARREL_SCHEMA, rulesDigest: digest, checksum: sha256(body) });
  try {
    writeFileWhole(file, `${header}\n${body}\n`, { mode: 0o600 });
  } catch {
    // Cache writes are best-effort; read-only filesystems or racing writers never fail the gate.
    return;
  }
}

function walkTree(root: string): string[] {
  const acc: string[] = [];
  const walk = (rel: string): void => {
    for (const entry of readdirSync(rel === '' ? root : join(root, rel), { withFileTypes: true })) {
      if (SKIP_WALK.has(entry.name)) continue;
      const child = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) acc.push(child);
    }
  };
  walk('');
  return acc.toSorted(cmpStr);
}

function checkoutBlobs(root: string): { readonly files: readonly string[]; readonly blobs: ReadonlyMap<string, string> } | undefined {
  try {
    const git = (...args: string[]): string[] =>
      execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 1 << 28,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).split('\0').filter((x) => x !== '');
    // Run diff-files before ls-files so a file edited and staged in between never gets a stale blob.
    const changed = new Set(git('diff-files', '--name-only', '-z'));
    const blobs = new Map<string, string>();
    const files = git('ls-files', '-c', '-o', '-s', '-v', '-z', '--exclude-standard').map((line) => {
      if (line.startsWith('? ')) return line.slice(2);
      const tab = line.indexOf('\t');
      if (tab <= 0) return '';
      const [tag, mode, blob = '', stage] = line.slice(0, tab).split(' ');
      const f = line.slice(tab + 1);
      if (tag === 'H' && (mode === '100644' || mode === '100755') && stage === '0' && BLOB_SHA_RE.test(blob) && !changed.has(f)) {
        blobs.set(f, blob);
      }
      return f;
    }).filter((f) => f !== '' && (blobs.has(f) || existsSync(join(root, f))));
    return { files, blobs };
  } catch {
    return undefined;
  }
}

function scanCheckoutCached(root: string, cacheDir: string): WildcardCounts {
  const checkout = checkoutBlobs(root);
  if (checkout === undefined) return scanWildcardBarrels(walkTree(root), (file) => readFileSync(resolve(root, file), 'utf8'));
  const digest = rulesDigest();
  const packFile = join(cacheDir, `v1-${digest.slice(0, 16)}.pack`);
  const known = loadPack(packFile, digest);
  const active = new Set<string>();
  const learnedByFile = new Map<string, { readonly blob: string; readonly key: string; readonly edges: readonly WildcardEdge[] }>();
  let compiler: typeof TS | undefined;
  const getCompiler = (): typeof TS => (compiler ??= loadTypeScriptCompiler());
  const counts: WildcardCounts = {};

  for (const file of checkout.files.toSorted(cmpStr)) {
    if (!isWildcardCandidateFile(file)) continue;
    const blob = checkout.blobs.get(file);
    const key = blob === undefined ? undefined : `${blob}:${scriptKindKey(file)}`;
    if (key !== undefined) {
      active.add(key);
      const hit = known.get(key);
      if (hit !== undefined) {
        addEdges(counts, file, hit);
        continue;
      }
    }
    const edges = wildcardEdgesOf(file, readFileSync(resolve(root, file), 'utf8'), getCompiler);
    addEdges(counts, file, edges);
    if (blob !== undefined && key !== undefined) learnedByFile.set(file, { blob, key, edges });
  }

  if (learnedByFile.size > 0 && !isCacheReadOnly()) {
    const still = checkoutBlobs(root);
    if (still !== undefined) {
      const tainted = new Set<string>();
      const verified = new Map<string, readonly WildcardEdge[]>();
      for (const [file, entry] of learnedByFile) {
        if (still.blobs.get(file) !== entry.blob) {
          tainted.add(entry.key);
          verified.delete(entry.key);
        } else if (!tainted.has(entry.key)) {
          verified.set(entry.key, entry.edges);
        }
      }
      savePack(packFile, digest, verified, known, active);
    }
  }
  return counts;
}

/** Scan a list of source files and tally exact `[file, moduleSpecifier, isTypeOnly]` wildcard re-exports. */
export function scanWildcardBarrels(files: readonly string[], read: (file: string) => string): WildcardCounts {
  let compiler: typeof TS | undefined;
  const getCompiler = (): typeof TS => (compiler ??= loadTypeScriptCompiler());
  const counts: WildcardCounts = {};
  for (const file of files.toSorted(cmpStr)) {
    if (!isWildcardCandidateFile(file)) continue;
    addEdges(counts, file, wildcardEdgesOf(file, read(file), getCompiler));
  }
  return counts;
}

/** Return error messages for every wildcard barrel edge that grew past the allowed baseline. */
export function wildcardIncreases(current: Readonly<WildcardCounts>, allowed: Readonly<WildcardCounts>): string[] {
  return Object.entries(current)
    .toSorted(([a], [b]) => cmpStr(a, b))
    .filter(([key, count]) => count > (allowed[key] ?? 0))
    .map(([key, count]) => `${key} increased from ${String(allowed[key] ?? 0)} to ${String(count)}. Use explicit named exports.`);
}

/** Compare current wildcard counts against a baseline, reporting both increases and shrinkable stale entries. */
export function judgeWildcardBarrels(
  current: Readonly<WildcardCounts>,
  allowed: Readonly<WildcardCounts>,
  strictStale = false,
): WildcardJudgement {
  const increases = wildcardIncreases(current, allowed);
  const stale = Object.entries(allowed)
    .toSorted(([a], [b]) => cmpStr(a, b))
    .filter(([key, count]) => (current[key] ?? 0) < count)
    .map(([key, count]) => `${key} dropped from ${String(count)} to ${String(current[key] ?? 0)}; run --rebaseline to tighten.`);
  return { ok: increases.length === 0 && (!strictStale || stale.length === 0), increases, stale };
}

/** Parse a baseline JSON document (accepts either `{ schema: 'siso.wildcard-barrels/1', counts }` or a plain counts object). */
export function parseWildcardBaseline(text: string): WildcardCounts {
  const parsed = parseJson(text);
  if (!isRecord(parsed)) throw new TypeError('wildcard-barrels baseline: expected JSON object');
  let rawCounts: Record<string, unknown> = parsed;
  if ('schema' in parsed) {
    if (parsed['schema'] !== WILDCARD_BARREL_SCHEMA || !isRecord(parsed['counts'])) {
      throw new TypeError(`wildcard-barrels baseline: expected {"schema":"${WILDCARD_BARREL_SCHEMA}","counts":{...}}`);
    }
    rawCounts = parsed['counts'];
  }
  const counts: WildcardCounts = {};
  for (const [key, value] of Object.entries(rawCounts)) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
      throw new TypeError(`wildcard-barrels baseline: invalid count for ${key}`);
    }
    counts[key] = value;
  }
  return counts;
}

function changedFilesSince(root: string, base: string, baselineName?: string): string[] | undefined {
  if (!/^[\w./~^@-]+$/.test(base) || base.startsWith('-') || base.includes('..')) return undefined;
  try {
    const diff = execFileSync('git', ['--no-optional-locks', 'diff', '--name-status', '-z', '--no-renames', `${base}...HEAD`, '--'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const fields = diff.split('\0');
    const files: string[] = [];
    for (let i = 0; i < fields.length - 1; i += 2) {
      const status = fields[i];
      const file = fields[i + 1];
      if (!file || file.includes('\uFFFD')) return undefined;
      if (/(^|\/)(wildcard-barrel-baseline\.json|wildcard-barrel-gate\.ts|tsconfig\.json)$/.test(file)) return undefined;
      if (baselineName !== undefined && (file === baselineName || file.endsWith(`/${baselineName}`))) return undefined;
      if (status === 'D') continue;
      if (status !== 'A' && status !== 'M') return undefined;
      if (/\.[cm]?[jt]sx?$/i.test(file)) files.push(file);
    }
    return files;
  } catch {
    return undefined;
  }
}

/** Scan a repo checkout, honoring `--changed <ref>` fast path and content-addressed blob pack cache. */
export function scanWildcardCheckout(
  root: string,
  args: readonly string[],
  ref: string | undefined = process.env['GITHUB_REF'],
  baselineName?: string,
): WildcardCounts {
  const index = args.indexOf('--changed');
  const base = index >= 0 ? args[index + 1] : undefined;
  const full = args.some((a) => a === '--full' || a === '--write' || a === '--rebaseline') || ref === 'refs/heads/main';
  const changed = !full && base !== undefined ? changedFilesSince(root, base, baselineName) : undefined;
  if (changed !== undefined) return scanWildcardBarrels(changed, (file) => readFileSync(resolve(root, file), 'utf8'));
  const cacheDir = resolveCacheDir();
  if (cacheDir !== null) return scanCheckoutCached(root, cacheDir);
  return scanWildcardBarrels(walkTree(root), (file) => readFileSync(resolve(root, file), 'utf8'));
}

const USAGE = 'usage: wildcard-barrels [--repo|--root DIR] [--baseline FILE] [--changed REF] [--full] [--rebaseline] [--strict-stale] [--json]\n';

/** CLI entry point for the wildcard barrel bloat gate. */
export function wildcardBarrelMain(
  argv: readonly string[],
  out: (s: string) => void = (s) => { process.stdout.write(s); },
  err: (s: string) => void = (s) => { process.stderr.write(s); },
): number {
  let root = '.';
  let baselinePath: string | undefined;
  let changedRef: string | undefined;
  let full = false;
  let rebaseline = false;
  let strictStale = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '', next = argv[i + 1];
    if (arg === '--help' || arg === '-h') { out(USAGE); return 0; }
    if ((arg === '--repo' || arg === '--root') && next !== undefined) { root = next; i += 1; }
    else if (arg === '--baseline' && next !== undefined) { baselinePath = next; i += 1; }
    else if (arg === '--changed' && next !== undefined) { changedRef = next; i += 1; }
    else if (arg === '--full') full = true;
    else if (arg === '--rebaseline' || arg === '--write') rebaseline = true;
    else if (arg === '--strict-stale') strictStale = true;
    else if (arg === '--json') json = true;
    else { err(`wildcard-barrels: unknown argument ${arg}\n${USAGE}`); return 2; }
  }

  const absRoot = resolve(root);
  if (!existsSync(absRoot)) { err(`wildcard-barrels: repo not found: ${absRoot}\n`); return 2; }

  let allowed: WildcardCounts = {};
  const absBaseline = baselinePath === undefined ? undefined : resolve(absRoot, baselinePath);
  if (absBaseline !== undefined) {
    try {
      allowed = parseWildcardBaseline(readFileSync(absBaseline, 'utf8'));
    } catch (e) {
      err(`wildcard-barrels: ${e instanceof Error ? e.message : String(e)}\n`);
      return 2;
    }
  } else if (rebaseline) {
    err('wildcard-barrels: --rebaseline requires --baseline FILE\n');
    return 2;
  }

  const scanArgs: string[] = [];
  if (changedRef !== undefined) scanArgs.push('--changed', changedRef);
  if (full) scanArgs.push('--full');
  if (rebaseline) scanArgs.push('--rebaseline');

  const current = scanWildcardCheckout(absRoot, scanArgs, process.env['GITHUB_REF'], baselinePath);
  const judgement = judgeWildcardBarrels(current, allowed, strictStale);

  if (rebaseline && absBaseline !== undefined) {
    if (judgement.increases.length > 0) {
      if (json) out(`${JSON.stringify({ ok: false, increases: judgement.increases }, null, 2)}\n`);
      else for (const msg of judgement.increases) err(`FAIL  wildcard-barrels: ${msg}\n`);
      return 1;
    }
    const sortedCounts: WildcardCounts = {};
    for (const key of Object.keys(current).toSorted(cmpStr)) {
      const val = current[key];
      if (val !== undefined) sortedCounts[key] = val;
    }
    const doc: WildcardBarrelBaseline = { schema: WILDCARD_BARREL_SCHEMA, counts: sortedCounts };
    writeFileWhole(absBaseline, `${JSON.stringify(doc, null, 2)}\n`);
    if (json) out(`${JSON.stringify({ ok: true, entries: Object.keys(sortedCounts).length, previous: Object.keys(allowed).length }, null, 2)}\n`);
    else out(`PASS  wildcard-barrels: baseline now ${String(Object.keys(sortedCounts).length)} entries (was ${String(Object.keys(allowed).length)})\n`);
    return 0;
  }

  if (json) {
    const report = {
      schema: WILDCARD_BARREL_SCHEMA,
      ok: judgement.ok,
      counts: current,
      increases: judgement.increases,
      stale: judgement.stale,
    };
    out(`${JSON.stringify(report, null, 2)}\n`);
    return judgement.ok ? 0 : 1;
  }
  for (const msg of judgement.increases) err(`FAIL  wildcard-barrels: ${msg}\n`);
  if (strictStale) for (const msg of judgement.stale) err(`FAIL  wildcard-barrels: ${msg}\n`);
  if (judgement.ok) out(`PASS  wildcard-barrels: ok (${String(Object.keys(current).length)} grandfathered, 0 new)\n`);
  return judgement.ok ? 0 : 1;
}

if (process.argv[1] !== undefined && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = wildcardBarrelMain(process.argv.slice(2));
}
