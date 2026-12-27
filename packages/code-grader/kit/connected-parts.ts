// connected-parts: checks declared repo parts against real production starting points using code-grader's single
// module graph. Classifies each part as `connected` (reached at runtime, including dynamic import() and new URL()),
// `tests-only` (reached only by tests), or `unconnected` (connected to nothing, including type-only imports that erase
// at runtime). Exits non-zero on `tests-only` or `unconnected` unless a written waiver names a reason and valid
// unexpired `reviewBy` date.
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { factsFrom } from './facts.ts';
import { chainTo, reachFrom } from './graph.ts';
import { isRecord } from './types.ts';
import type { GradeConfig, SourceFile } from './types.ts';
import { readConfig, walkRepo } from './walk.ts';

export type PartStatus = 'connected' | 'tests-only' | 'unconnected';

export interface DeclaredPart {
  readonly name: string;
  readonly path: string;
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
  readonly typeOnlyChain?: readonly string[];
  readonly testChain?: readonly string[];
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
    readonly waived: number;
  };
  readonly parts: readonly PartResult[];
  readonly failures: readonly string[];
}

export interface ConnectedPartsOptions {
  readonly asOf?: string;
  readonly hasPath?: (rel: string) => boolean;
}

const MIN_REASON_LEN = 8;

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

function parseParts(v: unknown): DeclaredPart[] | string {
  if (!Array.isArray(v)) return 'parts must be an array of paths or { name, path } objects';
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
      out.push({ name, path: p });
    } else return 'each entry in parts must be a string path or { name?, path }';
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

function normalizeParts(raw: readonly (string | DeclaredPart)[]): DeclaredPart[] {
  return raw.map((item) => {
    if (typeof item === 'string') {
      const p = normPath(item);
      return { name: p, path: p };
    }
    const p = normPath(item.path);
    return { name: item.name.trim() || p, path: p };
  });
}

function matchPart(rel: string, sortedParts: readonly DeclaredPart[]): DeclaredPart | undefined {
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
  partsByKey: ReadonlyMap<string, DeclaredPart>,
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
  const partsByKey = new Map<string, DeclaredPart>();
  for (const p of declared) {
    partsByKey.set(p.path, p);
    partsByKey.set(p.name, p);
    if (!anyFileByPart.has(p.path) && !(opts.hasPath?.(p.path) ?? false)) {
      failures.push(`MISSING_PART ${p.name}: declared path "${p.path}" matches no file in the repository`);
    }
  }
  const validWaivers = checkWaivers(config.waivers ?? [], partsByKey, asOf, failures);
  const notTest = (rel: string | null): boolean => rel !== null && facts.byRel.get(rel)?.kind !== 'test';
  const live = reachFrom(g, validEntries, (e) => !e.typeOnly && notTest(e.to));
  const typed = reachFrom(g, validEntries, (e) => notTest(e.to));
  const byTests = reachFrom(g, facts.tests.map((t) => t.rel), () => true);

  const results: PartResult[] = [];
  let connected = 0, testsOnly = 0, unconnected = 0, waived = 0;
  for (const p of declared) {
    const prodFiles = (prodByPart.get(p.path) ?? []).toSorted();
    const liveChain = shortestChain(prodFiles, live);
    const typeChain = liveChain === undefined ? shortestChain(prodFiles, typed) : undefined;
    const testChain = liveChain === undefined ? shortestChain(prodFiles, byTests) : undefined;
    const status: PartStatus = liveChain !== undefined ? 'connected' : testChain !== undefined ? 'tests-only' : 'unconnected';
    const w = validWaivers.get(p.path);
    if (status === 'connected') {
      connected += 1;
      if (w !== undefined) failures.push(`WAIVER_STALE ${p.name}: part is connected (${liveChain?.join(' -> ') ?? ''}); remove waiver`);
    } else if (status === 'tests-only') testsOnly += 1;
    else unconnected += 1;
    const isWaived = status !== 'connected' && w !== undefined;
    if (isWaived) waived += 1;
    if (status !== 'connected' && !isWaived) {
      const note = typeChain !== undefined ? ` (type-only from ${typeChain.join(' -> ')})` : '';
      failures.push(`${status === 'tests-only' ? 'TESTS_ONLY' : 'UNCONNECTED'} ${p.name}: ${status}${note}`);
    }
    results.push({
      name: p.name,
      path: p.path,
      status,
      files: prodFiles.length,
      ...(liveChain !== undefined ? { chain: liveChain } : {}),
      ...(typeChain !== undefined ? { typeOnlyChain: typeChain } : {}),
      ...(testChain !== undefined ? { testChain } : {}),
      waived: isWaived,
      ...(isWaived && w !== undefined ? { reason: w.reason, reviewBy: w.reviewBy } : {}),
    });
  }
  return {
    schema: 'siso.connected-parts/1',
    ok: failures.length === 0,
    asOf,
    entrypoints,
    counts: { total: declared.length, connected, testsOnly, unconnected, waived },
    parts: results,
    failures,
  };
}

/** Walks a repository on disk and checks declared parts against its entrypoints. */
export function checkConnectedPartsAt(
  repoRoot: string,
  config: ConnectedPartsConfig,
  opts: Omit<ConnectedPartsOptions, 'hasPath'> = {},
): ConnectedPartsReport {
  const root = resolve(repoRoot);
  const gradeCfg = readConfig(root);
  const exclude = [...new Set([...gradeCfg.exclude, ...(config.exclude ?? [])])];
  const files = walkRepo(root, exclude);
  return checkConnectedParts(files, config, { ...opts, hasPath: (rel) => existsSync(join(root, rel)) });
}

export function formatConnectedPartsText(r: ConnectedPartsReport): string {
  const lines: string[] = [];
  for (const p of r.parts) {
    const tag = p.status.padEnd(11);
    const detail = p.status === 'connected'
      ? `(${p.chain?.join(' -> ') ?? ''})`
      : [
          p.typeOnlyChain !== undefined ? `type-only: ${p.typeOnlyChain.join(' -> ')}` : '',
          p.waived ? `waived until ${p.reviewBy ?? ''}: ${p.reason ?? ''}` : '',
        ].filter(Boolean).join('; ');
    lines.push(detail === '' ? `${tag} ${p.name}` : `${tag} ${p.name}  [${detail}]`);
  }
  lines.push(
    `connected-check: ${r.counts.connected} connected, ${r.counts.testsOnly} tests-only, `
      + `${r.counts.unconnected} unconnected (${r.counts.total} total, ${r.counts.waived} waived, ${r.failures.length} failure(s))`,
  );
  for (const f of r.failures) lines.push(`FAIL ${f}`);
  return `${lines.join('\n')}\n`;
}
