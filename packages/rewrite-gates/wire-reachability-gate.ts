// wire-reachability-gate: every module under a guarded folder (`metal/`, `adapters/`, `jobs/` by default) must be
// reachable through the static import graph from a declared production binary. A rewrite can build a real adapter, test
// it in isolation, and never wire it: the tests pass, the tier passes, and production still runs the stub. This gate
// walks imports from the production roots and fails closed on every guarded module nothing in production reaches.
//
// Fail-closed cases: a declared root that does not exist, zero roots, an allowlist entry without a reason, and an
// allowlist entry that no longer matches anything (stale waivers rot into silent holes).
import { posix } from 'node:path';
import { readTree } from './fs-walk.ts';
import { finding, report } from './types.ts';
import type { Finding, GateReport } from './types.ts';

const GATE = 'wire-reachability';

export interface ReachabilityWaiver {
  readonly path: string;
  readonly reason: string;
}

export interface ReachabilityOptions {
  /** Repo-relative production entrypoints (the binaries that actually run). */
  readonly roots: readonly string[];
  /** Folder names whose modules must be reachable from a root. */
  readonly guardedDirs?: readonly string[];
  /** Modules allowed to be unreached, each with a written reason. */
  readonly waivers?: readonly ReachabilityWaiver[];
}

export const DEFAULT_GUARDED_DIRS: readonly string[] = ['metal', 'adapters', 'jobs'];
const SOURCE_EXTS: readonly string[] = ['.ts', '.mts', '.tsx', '.js', '.mjs'];
const IMPORT_PATTERNS: readonly RegExp[] = [
  /\b(?:import|export)\s[^'"`;]*?\sfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
];

export function isTestFile(path: string): boolean {
  return /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path) || path.split('/').includes('fixtures');
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

/** Every module specifier a file names, in source order, duplicates removed. */
export function parseSpecifiers(source: string): string[] {
  const text = stripComments(source);
  const seen = new Set<string>();
  for (const pattern of IMPORT_PATTERNS) {
    for (const m of text.matchAll(pattern)) {
      const spec = m[1];
      if (spec !== undefined) seen.add(spec);
    }
  }
  return [...seen];
}

/** Resolves a relative specifier against the known file set, trying the extensions and index files Node would. */
export function resolveSpecifier(from: string, spec: string, files: ReadonlySet<string>): string | undefined {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return undefined;
  const base = posix.normalize(posix.join(posix.dirname(from), spec));
  const stem = base.replace(/\.(?:js|mjs)$/, '');
  const candidates = [base, ...SOURCE_EXTS.map((e) => stem + e), ...SOURCE_EXTS.map((e) => `${base}/index${e}`)];
  return candidates.find((c) => files.has(c));
}

/** Breadth-first walk from the roots; returns every reached file. */
export function reachableFrom(tree: ReadonlyMap<string, string>, roots: readonly string[]): Set<string> {
  const files = new Set(tree.keys());
  const reached = new Set<string>();
  const queue = roots.filter((r) => files.has(r));
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined || reached.has(current)) continue;
    reached.add(current);
    for (const spec of parseSpecifiers(tree.get(current) ?? '')) {
      const target = resolveSpecifier(current, spec, files);
      if (target !== undefined && !reached.has(target)) queue.push(target);
    }
  }
  return reached;
}

function isGuarded(path: string, guarded: ReadonlySet<string>): boolean {
  const parts = path.split('/');
  return parts.slice(0, -1).some((p) => guarded.has(p)) && SOURCE_EXTS.some((e) => path.endsWith(e)) && !isTestFile(path);
}

/** Pure check over an in-memory tree (path -> source). */
export function checkReachability(tree: ReadonlyMap<string, string>, options: ReachabilityOptions): GateReport {
  const findings: Finding[] = [];
  const guarded = new Set(options.guardedDirs ?? DEFAULT_GUARDED_DIRS);
  if (options.roots.length === 0) {
    findings.push(finding(GATE, 'NO_ROOTS', 'hard', '(config)', 'no production roots declared; reachability is vacuous'));
  }
  for (const root of options.roots) {
    if (!tree.has(root)) findings.push(finding(GATE, 'ROOT_MISSING', 'hard', root, 'declared production root does not exist'));
    else if (isTestFile(root)) findings.push(finding(GATE, 'ROOT_IS_TEST', 'hard', root, 'a test file cannot be a production root'));
  }
  const waived = new Map<string, string>();
  for (const w of options.waivers ?? []) {
    if (w.reason.trim().length < 8) {
      findings.push(finding(GATE, 'WAIVER_NO_REASON', 'hard', w.path, 'waiver needs a written reason (>= 8 chars)'));
    } else waived.set(w.path, w.reason);
  }
  const reached = reachableFrom(tree, options.roots);
  let guardedCount = 0;
  let orphans = 0;
  for (const path of tree.keys()) {
    if (!isGuarded(path, guarded)) continue;
    guardedCount += 1;
    if (reached.has(path)) continue;
    if (waived.has(path)) continue;
    orphans += 1;
    findings.push(finding(GATE, 'ORPHAN_MODULE', 'hard', path,
      'guarded module is not reachable from any production root: built but never wired'));
  }
  for (const path of waived.keys()) {
    if (!tree.has(path) || reached.has(path)) {
      findings.push(finding(GATE, 'WAIVER_STALE', 'hard', path, 'waiver matches no unreached module; delete it'));
    }
  }
  if (guardedCount === 0) {
    findings.push(finding(GATE, 'NOTHING_GUARDED', 'soft', '(config)', 'no module sits under a guarded folder'));
  }
  return report(GATE, findings, { files: tree.size, reached: reached.size, guarded: guardedCount, orphans });
}

/** Reads a repository from disk and checks it. */
export function checkReachabilityAt(repoRoot: string, options: ReachabilityOptions): GateReport {
  return checkReachability(readTree(repoRoot, { extensions: SOURCE_EXTS }), options);
}
