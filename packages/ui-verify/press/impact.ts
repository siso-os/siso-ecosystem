// press/impact: determine which pages a repository change can reach.
// Fail-safe by construction: when uncertain, selects every page; skipped pages are always reported as "not-measured", never "passed".
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface ImpactRule {
  /** Path prefix, glob-like prefix, or RegExp matching repo-relative changed file paths. */
  readonly match: string | RegExp;
  /** Page names or paths reachable from matching files, or '*' when shared across all pages. */
  readonly pages: readonly string[] | '*';
}

export interface NotMeasuredPage {
  readonly page: string;
  readonly status: 'not-measured';
  readonly reason: string;
}

export interface UiImpactReport {
  readonly uiChanged: boolean;
  readonly uncertain: boolean;
  readonly affectedPages: readonly string[];
  readonly skippedPages: readonly NotMeasuredPage[];
  readonly changedFiles: readonly string[];
  readonly uiInputSha: string;
  readonly baseUiInputSha: string;
}

export interface ClassifyPageImpactInput {
  readonly changedFiles: readonly string[];
  readonly allPages: readonly string[];
  readonly rules?: readonly ImpactRule[] | undefined;
  readonly uiInputPaths?: readonly string[] | undefined;
}

export interface AnalyzeUiImpactOptions {
  readonly repoRoot: string;
  readonly baseRef: string;
  readonly allPages: readonly string[];
  readonly uiInputPaths: readonly string[];
  readonly rules?: readonly ImpactRule[] | undefined;
}

const normalizePath = (p: string): string => p.replaceAll('\\', '/').replace(/^\.\//, '');
/** Dependency manifests and lockfiles change what ships to every page, wherever they sit and whatever uiInputPaths says. */
const DEPENDENCY_FILE_RE = /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|deno\.lock|\.npmrc)$/;

/** True when a repo-relative path belongs to the configured UI input paths or is a dependency manifest (excluding build output and node_modules). */
export function isUiInputPath(relPath: string, uiInputPaths: readonly string[]): boolean {
  const norm = normalizePath(relPath);
  if (norm === '' || norm.includes('/.out/') || norm.startsWith('.out/') || norm.includes('/node_modules/') || norm.startsWith('node_modules/')) {
    return false;
  }
  if (uiInputPaths.length === 0 || DEPENDENCY_FILE_RE.test(norm)) return true;
  return uiInputPaths.some((raw) => {
    const p = normalizePath(raw).replace(/\/+$/, '');
    return norm === p || norm.startsWith(`${p}/`);
  });
}

/** SHA-256 hex digest of raw bytes. */
export function contentSha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Deterministic SHA-256 over a map of `path -> sha256`. */
export function hashEntryMap(entries: ReadonlyMap<string, string>): string {
  const hash = createHash('sha256');
  for (const key of [...entries.keys()].toSorted()) {
    hash.update(`${key}\t${entries.get(key) ?? ''}\n`);
  }
  return hash.digest('hex');
}

function matchesRule(filePath: string, match: string | RegExp): boolean {
  if (typeof match !== 'string') return match.test(filePath);
  const norm = normalizePath(match).replace(/\/+$/, '');
  return filePath === norm || filePath.startsWith(`${norm}/`);
}

/** Pure classifier: maps changed files to affected pages. Falls back to every page whenever unsure. */
export function classifyPageImpact(input: ClassifyPageImpactInput): {
  readonly uiChanged: boolean;
  readonly uncertain: boolean;
  readonly affectedPages: readonly string[];
  readonly skippedPages: readonly NotMeasuredPage[];
  readonly relevantFiles: readonly string[];
} {
  const allPages = [...new Set(input.allPages)];
  const relevantFiles = [...new Set(input.changedFiles.map(normalizePath))]
    .filter((f) => isUiInputPath(f, input.uiInputPaths ?? []))
    .toSorted();

  if (relevantFiles.length === 0) {
    return {
      uiChanged: false,
      uncertain: false,
      affectedPages: [],
      skippedPages: allPages.map((page) => ({ page, status: 'not-measured', reason: 'no-ui-input-changes' })),
      relevantFiles,
    };
  }

  const rules = input.rules ?? [];
  if (rules.length === 0) {
    return {
      uiChanged: true,
      uncertain: true,
      affectedPages: allPages,
      skippedPages: [],
      relevantFiles,
    };
  }

  const knownPages = new Set(allPages);
  const hit = new Set<string>();
  let uncertain = false;

  for (const file of relevantFiles) {
    const matched = rules.filter((r) => matchesRule(file, r.match));
    if (matched.length === 0) {
      uncertain = true;
      break;
    }
    for (const rule of matched) {
      if (rule.pages === '*') {
        uncertain = true;
        break;
      }
      if (rule.pages.length === 0) {
        uncertain = true;
        break;
      }
      for (const page of rule.pages) {
        if (!knownPages.has(page)) {
          uncertain = true;
          break;
        }
        hit.add(page);
      }
      if (uncertain) break;
    }
    if (uncertain) break;
  }

  if (uncertain) {
    return {
      uiChanged: true,
      uncertain: true,
      affectedPages: allPages,
      skippedPages: [],
      relevantFiles,
    };
  }

  const affectedPages = allPages.filter((p) => hit.has(p));
  const skippedPages: NotMeasuredPage[] = allPages
    .filter((p) => !hit.has(p))
    .map((page) => ({ page, status: 'not-measured', reason: 'outside-change-impact' }));
  return {
    uiChanged: true,
    uncertain: false,
    affectedPages,
    skippedPages,
    relevantFiles,
  };
}

function runGit(repoRoot: string, args: readonly string[]): { readonly ok: boolean; readonly stdout: string; readonly stderr: string } {
  const r = spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', maxBuffer: 1 << 25 });
  return { ok: r.status === 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function readBaseEntries(repoRoot: string, baseRef: string, uiInputPaths: readonly string[]): Map<string, string> | null {
  // No pathspec: dependency manifests outside uiInputPaths count too, and isUiInputPath filters the listing.
  const raw = runGit(repoRoot, ['ls-tree', '-r', '-z', baseRef]);
  if (!raw.ok) return null;
  const items: { readonly path: string; readonly oid: string }[] = [];
  for (const entry of raw.stdout.split('\0')) {
    if (entry === '') continue;
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const meta = entry.slice(0, tab).split(' ');
    const filePath = entry.slice(tab + 1);
    const oid = meta[2] ?? '';
    if (meta[1] === 'blob' && oid !== '' && isUiInputPath(filePath, uiInputPaths)) {
      items.push({ path: filePath, oid });
    }
  }
  const out = new Map<string, string>();
  if (items.length === 0) return out;
  const batch = spawnSync('git', ['-C', repoRoot, 'cat-file', '--batch'], {
    input: `${items.map((x) => x.oid).join('\n')}\n`,
    maxBuffer: 1 << 27,
  });
  if (batch.status !== 0 || !(batch.stdout instanceof Buffer)) return null;
  const buf = batch.stdout;
  let offset = 0;
  for (const item of items) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl < 0) return null;
    const header = buf.subarray(offset, nl).toString('utf8').split(' ');
    const size = Number.parseInt(header[2] ?? '', 10);
    if (!Number.isInteger(size) || size < 0) return null;
    const start = nl + 1;
    const end = start + size;
    out.set(item.path, contentSha256(buf.subarray(start, end)));
    offset = end + 1;
  }
  return out;
}

function readWorkingEntries(repoRoot: string, uiInputPaths: readonly string[]): Map<string, string> | null {
  const raw = runGit(repoRoot, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  if (!raw.ok) return null;
  const out = new Map<string, string>();
  for (const filePath of raw.stdout.split('\0')) {
    if (filePath === '' || !isUiInputPath(filePath, uiInputPaths)) continue;
    const abs = join(repoRoot, filePath);
    if (!existsSync(abs)) continue;
    out.set(filePath, contentSha256(readFileSync(abs)));
  }
  return out;
}

/** Git-backed cryptographic UI-impact analysis. Fails safe to all pages when baseRef or git state is uncertain. */
export function analyzeUiImpact(opts: AnalyzeUiImpactOptions): UiImpactReport {
  const repoRoot = resolve(opts.repoRoot);
  const allPages = [...new Set(opts.allPages)];
  const baseMap = readBaseEntries(repoRoot, opts.baseRef, opts.uiInputPaths);
  const workMap = readWorkingEntries(repoRoot, opts.uiInputPaths);
  if (baseMap === null || workMap === null) {
    return {
      uiChanged: true,
      uncertain: true,
      affectedPages: allPages,
      skippedPages: [],
      changedFiles: [],
      uiInputSha: '',
      baseUiInputSha: '',
    };
  }
  const baseUiInputSha = hashEntryMap(baseMap);
  const uiInputSha = hashEntryMap(workMap);
  const allPaths = new Set([...baseMap.keys(), ...workMap.keys()]);
  const changedFiles = [...allPaths].filter((p) => baseMap.get(p) !== workMap.get(p)).toSorted();
  const classified = classifyPageImpact({
    changedFiles,
    allPages,
    rules: opts.rules,
    uiInputPaths: opts.uiInputPaths,
  });
  return {
    uiChanged: uiInputSha !== baseUiInputSha || classified.uiChanged,
    uncertain: classified.uncertain,
    affectedPages: classified.affectedPages,
    skippedPages: classified.skippedPages,
    changedFiles,
    uiInputSha,
    baseUiInputSha,
  };
}
