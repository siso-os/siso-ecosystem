// connected-parts: checks declared repo parts against real production starting points using code-grader's single
// module graph. Classifies each part as `connected` (reached at runtime via TS imports/dynamic import()/new URL() or
// verified `calledBy` command/workflow), `tests-only` (reached only by tests), `unconnected` (TS part connected to
// nothing, including type-only imports that erase at runtime), or `not-measured` (non-TS part / 0 TS production files
// that the TS graph cannot trace). Exits non-zero on `tests-only`, `unconnected`, or `not-measured` unless a verified
// `calledBy` command/workflow mentions the part or a written waiver names a reason and valid unexpired `reviewBy` date.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { factsFrom } from './facts.ts';
import { chainTo, reachFrom } from './graph.ts';
import { isRecord } from './types.ts';
import type { GradeConfig, SourceFile } from './types.ts';
import { readConfig, walkRepo } from './walk.ts';

export type PartStatus = 'connected' | 'tests-only' | 'unconnected' | 'not-measured';

export interface DeclaredCaller {
  readonly file: string;
  readonly mention?: string;
}

export interface DeclaredPart {
  readonly name?: string;
  readonly path: string;
  readonly calledBy?: readonly (string | DeclaredCaller)[];
}

export interface PartWaiver {
  readonly part: string;
  readonly reason: string;
  readonly reviewBy: string;
}

export interface ConnectedPartsConfig {
  readonly entrypoints: readonly string[];
  readonly parts: readonly (string | DeclaredPart)[];
  readonly waivers?: readonly PartWaiver[];
  readonly exclude?: readonly string[];
}

export interface PartResult {
  readonly name: string;
  readonly path: string;
  readonly status: PartStatus;
  readonly files: number;
  readonly chain?: readonly string[];
  readonly calledBy?: readonly string[];
  readonly typeOnlyChain?: readonly string[];
  readonly testChain?: readonly string[];
  readonly notMeasuredReason?: string;
  readonly waived: boolean;
  readonly reason?: string;
  readonly reviewBy?: string;
}

export interface ConnectedPartsReport {
  readonly schema: 'siso.connected-parts/1';
  readonly ok: boolean;
  readonly asOf: string;
  readonly entrypoints: readonly string[];
  readonly counts: {
    readonly total: number;
    readonly connected: number;
    readonly testsOnly: number;
    readonly unconnected: number;
    readonly notMeasured: number;
    readonly waived: number;
  };
  readonly parts: readonly PartResult[];
  readonly failures: readonly string[];
}

export interface ConnectedPartsOptions {
  readonly asOf?: string;
  readonly hasPath?: (rel: string) => boolean;
  readonly readFile?: (rel: string) => string | undefined;
}

const MIN_REASON_LEN = 8;
const NON_TS_MANIFESTS = ['Cargo.toml', 'go.mod', 'pyproject.toml', 'Makefile', 'CMakeLists.txt'] as const;
const TEST_PATH_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:__tests__|tests?|e2e)\//;

const normPath = (p: string): string => p.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');

export function isValidIsoDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m === null) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

function parseStrings(v: unknown, label: string): string[] | string {
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) return `${label} must be an array of strings`;
  return v.map(normPath).filter(Boolean);
}

function parseCallers(v: unknown, label: string): DeclaredCaller[] | string {
  if (v === undefined) return [];
  if (!Array.isArray(v)) return `${label}.calledBy must be an array of file paths or { file, mention? } objects`;
  const out: DeclaredCaller[] = [];
  for (const item of v) {
    if (typeof item === 'string') {
      const f = normPath(item);
      if (f === '') return `${label}.calledBy contains an empty path`;
      out.push({ file: f });
    } else if (isRecord(item) && typeof item['file'] === 'string') {
      const f = normPath(item['file']);
      if (f === '') return `${label}.calledBy contains an entry with an empty file`;
      const mention = typeof item['mention'] === 'string' && item['mention'].trim() !== '' ? item['mention'].trim() : undefined;
      out.push(mention === undefined ? { file: f } : { file: f, mention });
    } else return `each entry in ${label}.calledBy must be a string file path or { file, mention? }`;
  }
  return out;
}

function parseParts(v: unknown): DeclaredPart[] | string {
  if (!Array.isArray(v)) return 'parts must be an array of paths or { name, path, calledBy? } objects';
  const out: DeclaredPart[] = [];
  for (const item of v) {
    if (typeof item === 'string') {
      const p = normPath(item);
      if (p === '') return 'parts contains an empty path';
      out.push({ name: p, path: p });
    } else if (isRecord(item) && typeof item['path'] === 'string') {
      const p = normPath(item['path']);
      const name = typeof item['name'] === 'string' && item['name'].trim() !== '' ? item['name'].trim() : p;
      if (p === '') return 'parts contains an entry with an empty path';
      const calledBy = parseCallers(item['calledBy'], name);
      if (typeof calledBy === 'string') return calledBy;
      out.push(calledBy.length > 0 ? { name, path: p, calledBy } : { name, path: p });
    } else return 'each entry in parts must be a string path or { name?, path, calledBy? }';
  }
  return out;
}

function parseWaivers(v: unknown): PartWaiver[] | string {
  if (v === undefined) return [];
  if (!Array.isArray(v)) return 'waivers must be an array';
  const out: PartWaiver[] = [];
  for (const item of v) {
    if (!isRecord(item) || typeof item['part'] !== 'string') return 'each waiver must be an object with a string "part"';
    out.push({
      part: normPath(item['part']),
      reason: typeof item['reason'] === 'string' ? item['reason'] : '',
      reviewBy: typeof item['reviewBy'] === 'string' ? item['reviewBy'] : '',
    });
  }
  return out;
}

export function parseConnectedConfig(raw: unknown): ConnectedPartsConfig | string {
  if (!isRecord(raw)) return 'config must be a JSON object';
  const entrypoints = parseStrings(raw['entrypoints'], 'entrypoints');
  if (typeof entrypoints === 'string') return entrypoints;
  const parts = parseParts(raw['parts']);
  if (typeof parts === 'string') return parts;
  const waivers = parseWaivers(raw['waivers']);
  if (typeof waivers === 'string') return waivers;
  const exclude = raw['exclude'] === undefined ? [] : parseStrings(raw['exclude'], 'exclude');
  if (typeof exclude === 'string') return exclude;
  return { entrypoints, parts, waivers, exclude };
}

interface NormalizedPart {
  readonly name: string;
  readonly path: string;
  readonly calledBy: readonly DeclaredCaller[];
}

function normalizeParts(raw: readonly (string | DeclaredPart)[]): NormalizedPart[] {
  return raw.map((item) => {
    if (typeof item === 'string') {
      const p = normPath(item);
      return { name: p, path: p, calledBy: [] };
    }
    const p = normPath(item.path);
    const calledBy = (item.calledBy ?? []).map((c): DeclaredCaller => (
      typeof c === 'string'
        ? { file: normPath(c) }
        : c.mention !== undefined && c.mention.trim() !== ''
          ? { file: normPath(c.file), mention: c.mention.trim() }
          : { file: normPath(c.file) }
    ));
    return { name: (item.name ?? '').trim() || p, path: p, calledBy };
  });
}

function findNonTsManifest(partPath: string, byRel: ReadonlyMap<string, SourceFile>, hasPath?: (rel: string) => boolean): string | undefined {
  for (const name of NON_TS_MANIFESTS) {
    const rel = `${partPath}/${name}`;
    if (byRel.has(rel) || hasPath?.(rel) === true) return name;
  }
  return undefined;
}

function searchableCallerText(file: string, sf: SourceFile | undefined, rawText: string): string {
  if (sf !== undefined && sf.ts) return sf.noComments;
  if (file.endsWith('.json')) return rawText;
  return rawText.split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n');
}

function verifyDeclaredCallers(
  part: NormalizedPart,
  byRel: ReadonlyMap<string, SourceFile>,
  readFile: ((rel: string) => string | undefined) | undefined,
  failures: string[],
): string[] {
  if (part.calledBy.length === 0) return [];
  const verified: string[] = [];
  let allOk = true;
  const baseName = part.path.split('/').at(-1) ?? '';
  const defaultNeedles = baseName.length >= 3 && baseName !== part.path ? [part.path, baseName] : [part.path];
  for (const c of part.calledBy) {
    const file = c.file;
    if (file === '' || file.split('/').includes('..')) {
      failures.push(`CALLER_INVALID ${part.name}: declared caller "${file}" is not a valid repo-relative path`);
      allOk = false;
      continue;
    }
    if (file === part.path || file.startsWith(`${part.path}/`)) {
      failures.push(`CALLER_SELF ${part.name}: declared caller "${file}" is inside the part itself`);
      allOk = false;
      continue;
    }
    const sf = byRel.get(file);
    if (sf?.kind === 'test' || TEST_PATH_RE.test(file)) {
      failures.push(`CALLER_TEST ${part.name}: declared caller "${file}" is a test file, not a production command or workflow`);
      allOk = false;
      continue;
    }
    const rawText = sf?.text ?? readFile?.(file);
    if (rawText === undefined) {
      failures.push(`CALLER_MISSING ${part.name}: declared caller "${file}" does not exist`);
      allOk = false;
      continue;
    }
    const text = searchableCallerText(file, sf, rawText);
    const needles = c.mention !== undefined ? [c.mention] : defaultNeedles;
    if (!needles.some((n) => text.includes(n))) {
      const label = needles.map((n) => `"${n}"`).join(' or ');
      failures.push(`CALLER_NO_MENTION ${part.name}: declared caller "${file}" does not mention ${label}`);
      allOk = false;
      continue;
    }
    verified.push(file);
  }
  return allOk ? verified : [];
}

function matchPart(rel: string, sortedParts: readonly NormalizedPart[]): NormalizedPart | undefined {
  for (const part of sortedParts) {
    if (rel === part.path || rel.startsWith(`${part.path}/`)) return part;
  }
  return undefined;
}

function shortestChain(files: readonly string[], reach: ReturnType<typeof reachFrom>): string[] | undefined {
  let best: string[] | undefined;
  for (const file of files) {
    if (!reach.parent.has(file)) continue;
    const chain = chainTo(reach, file);
    if (best === undefined || chain.length < best.length || (chain.length === best.length && chain.join('\0') < best.join('\0'))) {
      best = chain;
    }
  }
  return best;
}

function checkWaivers(
  waivers: readonly PartWaiver[],
  partsByKey: ReadonlyMap<string, NormalizedPart>,
  asOf: string,
  failures: string[],
): Map<string, PartWaiver> {
  const valid = new Map<string, PartWaiver>();
  for (const w of waivers) {
    const target = partsByKey.get(w.part);
    if (target === undefined) {
      failures.push(`WAIVER_STALE ${w.part}: waiver does not match any declared part`);
      continue;
    }
    if (w.reason.trim().length < MIN_REASON_LEN) {
      failures.push(`WAIVER_NO_REASON ${target.name}: waiver needs a written reason (>= ${MIN_REASON_LEN} chars)`);
      continue;
    }
    if (!isValidIsoDate(w.reviewBy)) {
      failures.push(`WAIVER_BAD_DATE ${target.name}: waiver reviewBy "${w.reviewBy}" must be a valid YYYY-MM-DD date`);
      continue;
    }
    if (w.reviewBy < asOf) {
      failures.push(`WAIVER_EXPIRED ${target.name}: waiver reviewBy ${w.reviewBy} is before ${asOf}`);
      continue;
    }
    valid.set(target.path, w);
  }
  return valid;
}

/** Pure declared-parts reachability check over pre-walked SourceFiles, reusing code-grader's single module graph. */
export function checkConnectedParts(
  files: readonly SourceFile[],
  config: ConnectedPartsConfig,
  opts: ConnectedPartsOptions = {},
): ConnectedPartsReport {
  const asOf = opts.asOf ?? utcToday();
  const failures: string[] = [];
  if (!isValidIsoDate(asOf)) failures.push(`INVALID_DATE ${asOf}: --as-of must be a valid YYYY-MM-DD date`);
  const gradeCfg: GradeConfig = {
    exclude: config.exclude ?? [],
    liveHosts: [],
    sliceRoots: ['packages'],
    sliceBudgetLoc: 12_000,
    frontDoors: ['index.ts', 'mod.ts', '*.api.ts'],
  };
  const facts = factsFrom('/repo', files, gradeCfg, null);
  const g = facts.graph();
  const entrypoints = config.entrypoints.map(normPath);
  if (entrypoints.length === 0) failures.push('NO_ENTRYPOINTS: declare at least one production entrypoint');
  const validEntries: string[] = [];
  for (const ep of entrypoints) {
    const sf = facts.byRel.get(ep);
    if (sf === undefined) failures.push(`MISSING_ENTRYPOINT ${ep}: declared entrypoint does not exist`);
    else if (sf.kind === 'test') failures.push(`TEST_ENTRYPOINT ${ep}: a test file cannot be a production entrypoint`);
    else validEntries.push(ep);
  }
  const declared = normalizeParts(config.parts);
  if (declared.length === 0) failures.push('NO_PARTS: declare at least one part to check');
  // Longest-prefix ownership so nested packs/subpackages claim their own files cleanly.
  const longestFirst = declared.toSorted((a, b) => b.path.length - a.path.length || a.path.localeCompare(b.path));
  const prodByPart = new Map<string, string[]>(declared.map((p) => [p.path, []]));
  const anyFileByPart = new Set<string>();
  for (const f of files) {
    const owner = matchPart(f.rel, longestFirst);
    if (owner === undefined) continue;
    anyFileByPart.add(owner.path);
    if (f.kind === 'prod') prodByPart.get(owner.path)?.push(f.rel);
  }
  const partsByKey = new Map<string, NormalizedPart>();
  const missingParts = new Set<string>();
  for (const p of declared) {
    partsByKey.set(p.path, p);
    partsByKey.set(p.name, p);
    if (!anyFileByPart.has(p.path) && !(opts.hasPath?.(p.path) ?? false)) {
      missingParts.add(p.path);
      failures.push(`MISSING_PART ${p.name}: declared path "${p.path}" matches no file in the repository`);
    }
  }
  const validWaivers = checkWaivers(config.waivers ?? [], partsByKey, asOf, failures);
  const notTest = (rel: string | null): boolean => rel !== null && facts.byRel.get(rel)?.kind !== 'test';
  const live = reachFrom(g, validEntries, (e) => !e.typeOnly && notTest(e.to));
  const typed = reachFrom(g, validEntries, (e) => notTest(e.to));
  const byTests = reachFrom(g, facts.tests.map((t) => t.rel), () => true);

  const results: PartResult[] = [];
  let connected = 0, testsOnly = 0, unconnected = 0, notMeasured = 0, waived = 0;
  for (const p of declared) {
    const prodFiles = (prodByPart.get(p.path) ?? []).toSorted();
    const liveChain = shortestChain(prodFiles, live);
    const verifiedCallers = verifyDeclaredCallers(p, facts.byRel, opts.readFile, failures);
    const isConnected = liveChain !== undefined || verifiedCallers.length > 0;
    const typeChain = !isConnected ? shortestChain(prodFiles, typed) : undefined;
    const testChain = !isConnected ? shortestChain(prodFiles, byTests) : undefined;
    const nonTsManifest = !isConnected ? findNonTsManifest(p.path, facts.byRel, opts.hasPath) : undefined;
    const unmeasured = !isConnected && testChain === undefined && (prodFiles.length === 0 || nonTsManifest !== undefined);
    const status: PartStatus = isConnected
      ? 'connected'
      : testChain !== undefined
        ? 'tests-only'
        : unmeasured
          ? 'not-measured'
          : 'unconnected';
    const notMeasuredReason = status !== 'not-measured'
      ? undefined
      : missingParts.has(p.path)
        ? 'declared path matches no file in the repository'
        : prodFiles.length === 0
          ? nonTsManifest !== undefined
            ? `0 TypeScript production files (non-TS manifest ${nonTsManifest})`
            : '0 TypeScript production files'
          : `non-TS manifest ${nonTsManifest ?? ''} (cannot trace native caller via TS module graph)`;
    const w = validWaivers.get(p.path);
    if (status === 'connected') {
      connected += 1;
      const via = liveChain !== undefined ? liveChain.join(' -> ') : `calledBy: ${verifiedCallers.join(', ')}`;
      if (w !== undefined) failures.push(`WAIVER_STALE ${p.name}: part is connected (${via}); remove waiver`);
    } else if (status === 'tests-only') testsOnly += 1;
    else if (status === 'not-measured') notMeasured += 1;
    else unconnected += 1;
    const isWaived = status !== 'connected' && w !== undefined;
    if (isWaived) waived += 1;
    if (status !== 'connected' && !isWaived && !missingParts.has(p.path)) {
      if (status === 'not-measured') {
        failures.push(`NOT_MEASURED ${p.name}: ${notMeasuredReason ?? '0 TypeScript production files'}; declare calledBy or waive`);
      } else {
        const note = typeChain !== undefined ? ` (type-only from ${typeChain.join(' -> ')})` : '';
        failures.push(`${status === 'tests-only' ? 'TESTS_ONLY' : 'UNCONNECTED'} ${p.name}: ${status}${note}`);
      }
    }
    results.push({
      name: p.name,
      path: p.path,
      status,
      files: prodFiles.length,
      ...(liveChain !== undefined ? { chain: liveChain } : {}),
      ...(verifiedCallers.length > 0 ? { calledBy: verifiedCallers } : {}),
      ...(typeChain !== undefined ? { typeOnlyChain: typeChain } : {}),
      ...(testChain !== undefined ? { testChain } : {}),
      ...(notMeasuredReason !== undefined ? { notMeasuredReason } : {}),
      waived: isWaived,
      ...(isWaived && w !== undefined ? { reason: w.reason, reviewBy: w.reviewBy } : {}),
    });
  }
  return {
    schema: 'siso.connected-parts/1',
    ok: failures.length === 0,
    asOf,
    entrypoints,
    counts: { total: declared.length, connected, testsOnly, unconnected, notMeasured, waived },
    parts: results,
    failures,
  };
}

/** Walks a repository on disk and checks declared parts against its entrypoints. */
export function checkConnectedPartsAt(
  repoRoot: string,
  config: ConnectedPartsConfig,
  opts: Omit<ConnectedPartsOptions, 'hasPath' | 'readFile'> = {},
): ConnectedPartsReport {
  const root = resolve(repoRoot);
  const gradeCfg = readConfig(root);
  const exclude = [...new Set([...gradeCfg.exclude, ...(config.exclude ?? [])])];
  const files = walkRepo(root, exclude);
  const readRel = (rel: string): string | undefined => {
    const abs = resolve(root, rel);
    if (abs !== root && !abs.startsWith(`${root}/`) && !abs.startsWith(`${root}\\`)) return undefined;
    if (!existsSync(abs)) return undefined;
    try { return readFileSync(abs, 'utf8'); } catch { return undefined; }
  };
  return checkConnectedParts(files, config, { ...opts, hasPath: (rel) => existsSync(join(root, rel)), readFile: readRel });
}

export function formatConnectedPartsText(r: ConnectedPartsReport): string {
  const lines: string[] = [];
  for (const p of r.parts) {
    const label = p.status === 'not-measured' ? 'NOT MEASURED' : p.status;
    const tag = label.padEnd(12);
    const detail = p.status === 'connected'
      ? p.chain !== undefined
        ? `(${p.chain.join(' -> ')})`
        : p.calledBy !== undefined ? `(calledBy: ${p.calledBy.join(', ')})` : ''
      : [
          p.notMeasuredReason ?? '',
          p.typeOnlyChain !== undefined ? `type-only: ${p.typeOnlyChain.join(' -> ')}` : '',
          p.waived ? `waived until ${p.reviewBy ?? ''}: ${p.reason ?? ''}` : '',
        ].filter(Boolean).join('; ');
    lines.push(detail === '' ? `${tag} ${p.name}` : `${tag} ${p.name}  [${detail}]`);
  }
  lines.push(
    `connected-check: ${r.counts.connected} connected, ${r.counts.testsOnly} tests-only, `
      + `${r.counts.unconnected} unconnected, ${r.counts.notMeasured} NOT MEASURED `
      + `(${r.counts.total} total, ${r.counts.waived} waived, ${r.failures.length} failure(s))`,
  );
  for (const f of r.failures) lines.push(`FAIL ${f}`);
  return `${lines.join('\n')}\n`;
}
