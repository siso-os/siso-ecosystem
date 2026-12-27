// Static Seam X-Ray — entrypoint reachability gate.
// Walks import graphs + `execStartScanGlobs` + `stringRefs`, catching `declared-entrypoint-missing` and
// `unplugged-prod-file` (both P0 blocking).
import { posix } from 'node:path';
import {
  SOURCE_EXTENSIONS, dedupeSorted, isSourcePath, isTestPath, matchesAnyGlob, normalizeRelPath,
  readSeamTree, seamFinding, seamReport, stripCodeComments,
} from './common.ts';
import type { SeamFinding, SeamReport, SourceTree } from './common.ts';

const GATE = 'seams.entrypoint-reachability';

export interface EntrypointWaiver {
  readonly path: string;
  readonly reason: string;
}

export interface EntrypointReachabilityConfig {
  readonly entrypoints: readonly string[];
  readonly prodGlobs?: readonly string[];
  readonly execStartScanGlobs?: readonly string[];
  readonly stringRefs?: readonly string[];
  readonly waivers?: readonly EntrypointWaiver[];
  readonly testGlobs?: readonly string[];
  readonly excludeGlobs?: readonly string[];
}

const IMPORT_PATTERNS: readonly RegExp[] = [
  /\b(?:import|export)\s+(?:type\s+)?[^'"`;]*?\sfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
];
const LOCAL_SCRIPT_RX = /((?:\.\/|\/)?(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs))\b/g;
const EXEC_START_RX = /^\s*Exec(?:Start|StartPre|StartPost|Reload)\s*=\s*(.+)$/gm;
const EXPORT_DECL_RX = /\bexport\s+(?:default\s+|async\s+)?(?:function|class|const|let|var|enum|interface|type)\b|\bexport\s*\{/;
const STRING_LITERAL_RX = /['"`]([A-Za-z0-9_./-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs))['"`]/g;
const isEntryPath = (v: string): boolean => /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(v) && !v.includes('*');

function resolveRelativeSpecifier(fromPath: string, spec: string, files: ReadonlySet<string>): string | undefined {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return undefined;
  const rawBase = normalizeRelPath(posix.join(posix.dirname(normalizeRelPath(fromPath)), spec));
  const stem = rawBase.replace(/\.(?:js|mjs|cjs|jsx)$/, '');
  const candidates = [rawBase, ...SOURCE_EXTENSIONS.map((e) => `${stem}${e}`), ...SOURCE_EXTENSIONS.map((e) => `${rawBase}${e}`), ...SOURCE_EXTENSIONS.map((e) => `${rawBase}/index${e}`)];
  return candidates.find((c) => files.has(c));
}

function matchPathInTree(rawCandidate: string, files: ReadonlySet<string>): string | undefined {
  const norm = normalizeRelPath(rawCandidate);
  if (files.has(norm)) return norm;
  const stem = norm.replace(/\.(?:js|mjs|cjs|jsx)$/, '');
  for (const ext of SOURCE_EXTENSIONS) if (files.has(`${stem}${ext}`)) return `${stem}${ext}`;
  const rawParts = norm.split('/').filter((p) => p.length > 0);
  const stemParts = stem.split('/').filter((p) => p.length > 0);
  for (let i = 1; i < stemParts.length; i += 1) {
    const rawSuffix = rawParts.slice(i).join('/');
    if (files.has(rawSuffix)) return rawSuffix;
    const stemSuffix = stemParts.slice(i).join('/');
    if (files.has(stemSuffix)) return stemSuffix;
    for (const ext of SOURCE_EXTENSIONS) if (files.has(`${stemSuffix}${ext}`)) return `${stemSuffix}${ext}`;
  }
  return undefined;
}

export function extractImportTargets(source: string, fromPath: string, files: ReadonlySet<string>): string[] {
  const clean = stripCodeComments(source);
  const targets = new Set<string>();
  for (const pattern of IMPORT_PATTERNS) {
    for (const m of clean.matchAll(pattern)) {
      const target = m[1] === undefined ? undefined : resolveRelativeSpecifier(fromPath, m[1], files);
      if (target !== undefined) targets.add(target);
    }
  }
  return [...targets];
}

function extractStringRefTargets(source: string, fromPath: string, files: ReadonlySet<string>): string[] {
  const targets = new Set<string>();
  for (const m of stripCodeComments(source).matchAll(STRING_LITERAL_RX)) {
    const lit = m[1];
    if (lit === undefined) continue;
    const resolved = lit.startsWith('./') || lit.startsWith('../') ? resolveRelativeSpecifier(fromPath, lit, files) : matchPathInTree(lit, files);
    if (resolved !== undefined) targets.add(resolved);
  }
  return [...targets];
}

export function extractExecStartTargets(content: string, files: ReadonlySet<string>): { readonly found: readonly string[]; readonly missing: readonly string[] } {
  const found = new Set<string>(), missing = new Set<string>();
  for (const m of content.matchAll(EXEC_START_RX)) {
    const command = (m[1] ?? '').trim().replace(/^[-+!@:]+/, '');
    for (const tok of command.matchAll(LOCAL_SCRIPT_RX)) {
      const token = tok[1] ?? '';
      if (token === '') continue;
      const resolved = matchPathInTree(token, files);
      if (resolved !== undefined) found.add(resolved);
      else missing.add(normalizeRelPath(token));
    }
  }
  return { found: dedupeSorted(found), missing: dedupeSorted(missing) };
}

export function checkEntrypointReachability(tree: SourceTree, config: EntrypointReachabilityConfig): SeamReport {
  const normTree = new Map<string, string>();
  for (const [k, v] of tree) normTree.set(normalizeRelPath(k), v);
  const files = new Set(normTree.keys());
  const execGlobs = config.execStartScanGlobs ?? [], declared = config.entrypoints.map(normalizeRelPath);
  const testGlobs = config.testGlobs ?? [], excludeGlobs = config.excludeGlobs ?? [];
  const findings: SeamFinding[] = [], roots = new Set<string>(), refMatchers: string[] = [];

  for (const ep of declared) {
    if (!files.has(ep)) findings.push(seamFinding(GATE, 'declared-entrypoint-missing', 'P0', ep, `declared production entrypoint "${ep}" does not exist`, { blocking: true }));
    else if (isTestPath(ep, testGlobs)) findings.push(seamFinding(GATE, 'declared-entrypoint-missing', 'P0', ep, `declared production entrypoint "${ep}" is a test file`, { blocking: true }));
    else roots.add(ep);
  }

  let execFilesScanned = 0;
  for (const path of dedupeSorted(files)) {
    if (execGlobs.length === 0 || !matchesAnyGlob(path, execGlobs)) continue;
    execFilesScanned += 1;
    const extracted = extractExecStartTargets(normTree.get(path) ?? '', files);
    for (const t of extracted.found) roots.add(t);
    for (const miss of extracted.missing) findings.push(seamFinding(GATE, 'declared-entrypoint-missing', 'P0', miss, `ExecStart in "${path}" references missing entrypoint "${miss}"`, { blocking: true, evidence: path }));
  }

  for (const rawRef of config.stringRefs ?? []) {
    const ref = rawRef.trim();
    if (ref === '') continue;
    if (isEntryPath(ref)) {
      const target = matchPathInTree(ref, files);
      if (target !== undefined) roots.add(target);
      else findings.push(seamFinding(GATE, 'declared-entrypoint-missing', 'P0', normalizeRelPath(ref), `stringRef entrypoint "${ref}" does not exist in tree`, { blocking: true }));
    } else refMatchers.push(ref);
  }

  if (declared.length === 0 && roots.size === 0 && findings.length === 0) {
    return seamReport(GATE, [], { files: files.size, roots: 0, reached: 0, prodFiles: 0, execFilesScanned }, { inconclusive: true, summary: `INCONCLUSIVE ${GATE}: zero declared entrypoints and zero ExecStart targets` });
  }

  const reached = new Set<string>(), queue = dedupeSorted(roots);
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur === undefined || reached.has(cur)) continue;
    reached.add(cur);
    const src = normTree.get(cur) ?? '';
    for (const next of [...extractImportTargets(src, cur, files), ...extractStringRefTargets(src, cur, files)]) {
      if (!reached.has(next)) queue.push(next);
    }
  }

  const waived = new Set<string>();
  for (const w of config.waivers ?? []) {
    const wp = normalizeRelPath(w.path);
    if (w.reason.trim().length < 8) findings.push(seamFinding(GATE, 'waiver-invalid', 'P1', wp, 'waiver requires a written reason (>= 8 chars)'));
    else waived.add(wp);
  }

  let prodFiles = 0, unplugged = 0;
  for (const path of dedupeSorted(files)) {
    if (!isSourcePath(path) || isTestPath(path, testGlobs)) continue;
    if (excludeGlobs.length > 0 && matchesAnyGlob(path, excludeGlobs)) continue;
    if (config.prodGlobs !== undefined && config.prodGlobs.length > 0 && !matchesAnyGlob(path, config.prodGlobs)) continue;
    prodFiles += 1;
    if (reached.has(path) || waived.has(path) || refMatchers.some((pat) => path.includes(pat))) continue;
    const hasExports = EXPORT_DECL_RX.test(stripCodeComments(normTree.get(path) ?? ''));
    unplugged += 1;
    findings.push(seamFinding(GATE, 'unplugged-prod-file', 'P0', path, `${hasExports ? 'exported ' : ''}production file "${path}" is unreachable from any entrypoint or ExecStart`, { blocking: true }));
  }

  for (const wp of dedupeSorted(waived)) {
    if (!files.has(wp) || reached.has(wp)) findings.push(seamFinding(GATE, 'waiver-stale', 'P1', wp, `waiver for "${wp}" is stale (file missing or already reachable)`));
  }

  return seamReport(GATE, findings, { files: files.size, declaredEntrypoints: declared.length, roots: roots.size, reached: reached.size, prodFiles, unplugged, execFilesScanned });
}

export const checkEntrypointReachabilityAt = (repoRoot: string, config: EntrypointReachabilityConfig): SeamReport =>
  checkEntrypointReachability(readSeamTree(repoRoot), config);
