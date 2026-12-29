// Extended CI impact selector covering two classic import-graph blind spots:
// (a) deleted files (retaining reverse dependents, doors, and sibling/package tests fail-closed), and
// (b) non-import data, SQL, CSS, and route/schema registry changes mapped deterministically to affected tests.
export const IMPACT_EXTENDED_SCHEMA = 'siso.ci.impact-extended/1' as const;

export type ChangedStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export interface ChangedEntry {
  readonly path: string;
  readonly status: ChangedStatus;
  /** Previous path before a rename (treated as deleted for dependent/route impact). */
  readonly previousPath?: string;
}

export type NonImportKind = 'sql-schema' | 'style-asset' | 'route-registry' | 'data-json' | 'root-manifest' | 'code';

export type ImpactReasonKind =
  | 'direct-test'
  | 'import-dependent'
  | 'deleted-dependent'
  | 'deleted-door'
  | 'deleted-sibling'
  | 'non-import-sql'
  | 'non-import-css'
  | 'non-import-registry'
  | 'non-import-data'
  | 'custom-rule'
  | 'full-suite-fallback';

export interface ImpactReason {
  readonly test: string;
  readonly trigger: string;
  readonly kind: ImpactReasonKind;
  readonly detail: string;
}

export interface ImpactRule {
  readonly id: string;
  /** Glob matching changed file paths (e.g. `db/migrations/**\/*.sql`, `**\/routes.json`). */
  readonly match: string;
  /** Globs matching affected test files from `allTests`. */
  readonly selectTests: readonly string[];
}

export interface ExtendedImpactInput {
  readonly changes: readonly ChangedEntry[];
  readonly allTests: readonly string[];
  /** Current reverse import graph: `targetFile -> files importing targetFile`. */
  readonly reverseDeps?: Readonly<Record<string, readonly string[]>>;
  /** Base-commit reverse import graph so deleted files retain their reverse dependents. */
  readonly previousReverseDeps?: Readonly<Record<string, readonly string[]>>;
  /** Non-import string/asset references: `testFile -> referenced file paths or basenames`. */
  readonly testReferences?: Readonly<Record<string, readonly string[]>>;
  /** Optional custom glob mapping rules evaluated deterministically alongside built-in matchers. */
  readonly customRules?: readonly ImpactRule[];
  /** Fail closed to full suite if a deleted non-test file matches zero tests. Default true. */
  readonly failClosedOnOrphanDelete?: boolean;
  /** Fail closed to full suite if a SQL/registry non-import change matches zero tests. Default true. */
  readonly failClosedOnUnmappedSchema?: boolean;
}

export interface ExtendedImpactStats {
  readonly totalChanges: number;
  readonly deletedCount: number;
  readonly nonImportCount: number;
  readonly selectedCount: number;
  readonly totalTests: number;
}

export interface ExtendedImpactPlan {
  readonly schema: typeof IMPACT_EXTENDED_SCHEMA;
  readonly selectedTests: readonly string[];
  readonly fallbackFullSuite: boolean;
  readonly fallbackReasons: readonly string[];
  readonly reasons: readonly ImpactReason[];
  readonly stats: ExtendedImpactStats;
}

const ROOT_MANIFEST_FILES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'npm-shrinkwrap.json',
  'tsconfig.json',
  'sgconfig.yml',
  'packages/lint/oxlint.json',
]);

const CODE_EXT = /\.(?:[cm]?[jt]sx?|py|rs|go|c|cc|cpp|h|hpp|sh|bash|zsh)$/i;
const SQL_EXT = /\.(?:sql|prisma)$/i;
const STYLE_EXT = /\.(?:css|scss|sass|less)$/i;
const DATA_EXT = /\.(?:json|ya?ml|toml|csv|tsv|txt|html?|xml|graphql|gql|ini|cfg|conf|env\.example)$/i;

const SQL_TEST_RE = /(?:^|[/._-])(?:db|sql|pg|postgres|sqlite|migrat\w*|schema|query|queries|compat|grant|role|anomaly|bulk)(?:[/._-]|$)/i;
const STYLE_TEST_RE = /(?:^|[/._-])(?:ui|screen|style|css|theme|token|visual|layout|render|design|component|a11y|contrast)(?:[/._-]|$)/i;
const REGISTRY_TEST_RE = new RegExp(
  '(?:^|[/._-])(?:'
  + 'route|routes|router|contract|boundary|wiring|parity|manifest|'
  + 'screen-map|openapi|schema|scar|invariant|rules|ecosystem|policy|api|door'
  + ')(?:[/._-]|$)',
  'i',
);
const DOOR_OR_ROUTE_FILE_RE = /(?:^|\/)(?:index\.ts|[^/]+\.api\.ts|[^/]*routes?[^/]*|[^/]*contract[^/]*|[^/]*schema[^/]*|[^/]*manifest[^/]*)$/i;

export function normalizeRepoPath(raw: string): string {
  return raw.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+/g, '/');
}

/** Convert a simple POSIX glob (`**`, `*`, `?`) into a RegExp without backtracking traps. */
export function globToRegExp(glob: string): RegExp {
  const norm = normalizeRepoPath(glob);
  let out = '^';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i] ?? '';
    if (ch === '*' && norm[i + 1] === '*') {
      const next = norm[i + 2];
      if (next === '/') {
        out += '(?:.*/)?';
        i += 2;
      } else {
        out += '.*';
        i += 1;
      }
    } else if (ch === '*') {
      out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out);
}

/** Classify whether a repo path is a root manifest, SQL/schema, CSS/style, route/schema registry, data file, or code file. */
export function classifyNonImportFile(rawPath: string): NonImportKind {
  const path = normalizeRepoPath(rawPath);
  const lower = path.toLowerCase();
  const base = lower.split('/').at(-1) ?? lower;
  if (ROOT_MANIFEST_FILES.has(path) || lower.startsWith('.github/workflows/')) return 'root-manifest';
  if (SQL_EXT.test(lower) || /(?:^|\/)(?:migrations|schema|schemas)\//.test(lower)) return 'sql-schema';
  if (STYLE_EXT.test(lower) || /(?:^|\/)(?:tokens|theme|palette|styles?)\.(?:json|ya?ml)$/.test(lower)) return 'style-asset';
  if (
    base === 'invariants.json'
    || base === 'scars.json'
    || base === 'rules.json'
    || base === 'ecosystem.json'
    || base.endsWith('.schema.json')
    || /(?:^|[-_.])(?:routes?|route-map|screen-map|manifest|openapi|contract|registry|endpoints?)(?:[-_.]|$)/.test(base) && !CODE_EXT.test(lower)
  ) {
    return 'route-registry';
  }
  if (DATA_EXT.test(lower)) return 'data-json';
  return 'code';
}

/**
 * Parse `git diff --name-status` output (both NUL-delimited `-z` and newline-delimited) into structured entries.
 * Renames preserve `previousPath` so dependents of the old path are never silently dropped.
 */
export function parseGitNameStatus(output: string): readonly ChangedEntry[] {
  const entries: ChangedEntry[] = [];
  if (output.includes('\0')) {
    const tokens = output.split('\0').filter((t) => t !== '');
    for (let i = 0; i < tokens.length; i++) {
      const code = tokens[i] ?? '';
      const first = code[0] ?? '';
      if ((first === 'R' || first === 'C') && i + 2 < tokens.length) {
        const oldPath = normalizeRepoPath(tokens[i + 1] ?? '');
        const newPath = normalizeRepoPath(tokens[i + 2] ?? '');
        i += 2;
        if (newPath !== '') entries.push({ path: newPath, status: 'renamed', previousPath: oldPath });
      } else if (i + 1 < tokens.length) {
        const filePath = normalizeRepoPath(tokens[i + 1] ?? '');
        i += 1;
        if (filePath !== '') {
          const status: ChangedStatus = first === 'D' ? 'deleted' : first === 'A' ? 'added' : 'modified';
          entries.push({ path: filePath, status });
        }
      }
    }
    return entries;
  }

  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim();
    if (line === '') continue;
    const parts = line.split('\t');
    const code = parts[0] ?? '';
    const first = code[0] ?? '';
    if ((first === 'R' || first === 'C') && parts.length >= 3) {
      const oldPath = normalizeRepoPath(parts[1] ?? '');
      const newPath = normalizeRepoPath(parts[2] ?? '');
      if (newPath !== '') entries.push({ path: newPath, status: 'renamed', previousPath: oldPath });
    } else if (parts.length >= 2) {
      const filePath = normalizeRepoPath(parts[1] ?? '');
      if (filePath !== '') {
        const status: ChangedStatus = first === 'D' ? 'deleted' : first === 'A' ? 'added' : 'modified';
        entries.push({ path: filePath, status });
      }
    }
  }
  return entries;
}

function parentDir(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx < 0 ? '' : path.slice(0, idx);
}

function packagePrefix(path: string): string | null {
  const m = /^((?:packages|apps|services|pillars)\/[^/]+)\//.exec(path);
  return m?.[1] ?? null;
}

function basenameOf(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx < 0 ? path : path.slice(idx + 1);
}

function stemOf(path: string): string {
  return basenameOf(path).replace(/\.[^.]+$/, '');
}

function buildNormalizedGraph(graph: Readonly<Record<string, readonly string[]>> | undefined): ReadonlyMap<string, readonly string[]> {
  const out = new Map<string, string[]>();
  if (graph === undefined) return out;
  for (const [rawKey, deps] of Object.entries(graph)) {
    const key = normalizeRepoPath(rawKey);
    const list = out.get(key) ?? [];
    for (const d of deps) {
      const norm = normalizeRepoPath(d);
      if (norm !== '' && !list.includes(norm)) list.push(norm);
    }
    out.set(key, list);
  }
  return out;
}

function collectTransitiveDependents(
  startPath: string,
  graphs: readonly ReadonlyMap<string, readonly string[]>[],
): ReadonlySet<string> {
  const visited = new Set<string>();
  const queue: string[] = [startPath];
  while (queue.length > 0) {
    const curr = queue.shift();
    if (curr === undefined) continue;
    for (const g of graphs) {
      const deps = g.get(curr);
      if (deps === undefined) continue;
      for (const dep of deps) {
        if (!visited.has(dep)) {
          visited.add(dep);
          queue.push(dep);
        }
      }
    }
  }
  return visited;
}

function siblingAndPackageTests(filePath: string, allTests: readonly string[]): readonly string[] {
  const dir = parentDir(filePath);
  const pkg = packagePrefix(filePath);
  const stem = stemOf(filePath);
  const matches: string[] = [];
  for (const testFile of allTests) {
    if (dir !== '' && parentDir(testFile) === dir) {
      matches.push(testFile);
      continue;
    }
    if (pkg !== null && testFile.startsWith(`${pkg}/`)) {
      matches.push(testFile);
      continue;
    }
    if (stem !== '' && stem !== 'index' && basenameOf(testFile).startsWith(`${stem}.test.`)) {
      matches.push(testFile);
    }
  }
  return matches;
}

function testsReferencing(
  filePath: string,
  testRefs: Readonly<Record<string, readonly string[]>> | undefined,
  testSet: ReadonlySet<string>,
): readonly string[] {
  if (testRefs === undefined) return [];
  const base = basenameOf(filePath);
  const stem = stemOf(filePath);
  const out: string[] = [];
  for (const [rawTest, refs] of Object.entries(testRefs)) {
    const testFile = normalizeRepoPath(rawTest);
    if (!testSet.has(testFile)) continue;
    const hit = refs.some((rawRef) => {
      const ref = normalizeRepoPath(rawRef);
      return ref === filePath || ref === base || (stem.length >= 4 && ref === stem);
    });
    if (hit) out.push(testFile);
  }
  return out;
}

/**
 * Compute deterministic extended CI test impact for changed files, covering deleted files
 * (reverse deps + doors + sibling/package tests + orphan fail-closed) and non-import assets
 * (`.sql`, `.css`, `.json`, route/schema registries, and root manifests).
 */
export function planExtendedImpact(input: ExtendedImpactInput): ExtendedImpactPlan {
  const allTests = [...new Set(input.allTests.map(normalizeRepoPath).filter(Boolean))].toSorted();
  const testSet = new Set(allTests);
  const currGraph = buildNormalizedGraph(input.reverseDeps);
  const prevGraph = buildNormalizedGraph(input.previousReverseDeps);
  const compiledRules = (input.customRules ?? []).map((rule) => ({
    rule,
    fileRe: globToRegExp(rule.match),
    testRes: rule.selectTests.map(globToRegExp),
  }));
  const failOnOrphanDelete = input.failClosedOnOrphanDelete ?? true;
  const failOnUnmappedSchema = input.failClosedOnUnmappedSchema ?? true;

  const selected = new Set<string>();
  const reasons: ImpactReason[] = [];
  const reasonKeys = new Set<string>();
  const fallbackReasons: string[] = [];
  let fallbackFullSuite = false;

  const addReason = (test: string, trigger: string, kind: ImpactReasonKind, detail: string): void => {
    if (!testSet.has(test)) return;
    selected.add(test);
    const key = `${test}\0${trigger}\0${kind}`;
    if (reasonKeys.has(key)) return;
    reasonKeys.add(key);
    reasons.push({ test, trigger, kind, detail });
  };

  let deletedCount = 0;
  let nonImportCount = 0;

  // Expand renames into both the deleted old path and the added new path so neither side is missed.
  const expanded: { readonly path: string; readonly status: 'added' | 'modified' | 'deleted' }[] = [];
  for (const ch of input.changes) {
    const path = normalizeRepoPath(ch.path);
    if (path === '') continue;
    if (ch.status === 'renamed') {
      const prev = ch.previousPath === undefined ? '' : normalizeRepoPath(ch.previousPath);
      if (prev !== '') expanded.push({ path: prev, status: 'deleted' });
      expanded.push({ path, status: 'added' });
    } else {
      expanded.push({ path, status: ch.status });
    }
  }

  for (const item of expanded) {
    const { path, status } = item;
    const kind = classifyNonImportFile(path);
    const beforeCount = reasons.length;

    if (kind !== 'code') nonImportCount += 1;

    // 1. Custom glob rules always apply first (works for both deleted and non-import paths).
    for (const cr of compiledRules) {
      if (!cr.fileRe.test(path)) continue;
      for (const testFile of allTests) {
        if (cr.testRes.some((re) => re.test(testFile))) {
          addReason(testFile, path, 'custom-rule', `matched rule ${cr.rule.id}`);
        }
      }
    }

    // 2. Root manifests invalidate the entire suite.
    if (kind === 'root-manifest') {
      fallbackFullSuite = true;
      fallbackReasons.push(`root manifest changed: ${path}`);
      continue;
    }

    // 3. Direct test file added/modified.
    if (status !== 'deleted' && testSet.has(path)) {
      addReason(path, path, 'direct-test', 'test file changed directly');
    }

    // 4. Blind spot (a): Deleted files (never silently skip!).
    if (status === 'deleted') {
      deletedCount += 1;
      const deps = collectTransitiveDependents(path, [prevGraph, currGraph]);
      for (const dep of deps) {
        if (testSet.has(dep)) {
          addReason(dep, path, 'deleted-dependent', `depended on deleted file ${path}`);
        }
      }
      for (const refTest of testsReferencing(path, input.testReferences, testSet)) {
        addReason(refTest, path, 'deleted-dependent', `referenced deleted file ${path}`);
      }
      for (const sib of siblingAndPackageTests(path, allTests)) {
        addReason(sib, path, 'deleted-sibling', `sibling/package test for deleted file ${path}`);
      }
      if (DOOR_OR_ROUTE_FILE_RE.test(path) || kind === 'sql-schema' || kind === 'route-registry') {
        const matcher = kind === 'sql-schema' ? SQL_TEST_RE : REGISTRY_TEST_RE;
        for (const testFile of allTests) {
          if (matcher.test(testFile)) {
            addReason(testFile, path, 'deleted-door', `deleted boundary/route/schema file ${path}`);
          }
        }
      }
      const isDeletedTestOnly = /\.test\.[cm]?[jt]sx?$/.test(path);
      if (reasons.length === beforeCount && !isDeletedTestOnly && failOnOrphanDelete && allTests.length > 0) {
        fallbackFullSuite = true;
        fallbackReasons.push(`deleted file ${path} matched zero tests; failing closed to full suite`);
      }
      continue;
    }

    // 5. Blind spot (b): Non-import SQL, CSS, route/schema registries, and data/config files.
    if (kind !== 'code') {
      for (const refTest of testsReferencing(path, input.testReferences, testSet)) {
        const rk: ImpactReasonKind = kind === 'sql-schema'
          ? 'non-import-sql'
          : kind === 'style-asset'
            ? 'non-import-css'
            : kind === 'route-registry'
              ? 'non-import-registry'
              : 'non-import-data';
        addReason(refTest, path, rk, `references non-import asset ${path}`);
      }
      for (const sib of siblingAndPackageTests(path, allTests)) {
        const rk: ImpactReasonKind = kind === 'sql-schema'
          ? 'non-import-sql'
          : kind === 'style-asset'
            ? 'non-import-css'
            : kind === 'route-registry'
              ? 'non-import-registry'
              : 'non-import-data';
        addReason(sib, path, rk, `sibling/package test for non-import file ${path}`);
      }
      if (kind === 'sql-schema') {
        for (const testFile of allTests) {
          if (SQL_TEST_RE.test(testFile)) addReason(testFile, path, 'non-import-sql', `SQL/schema change ${path}`);
        }
      } else if (kind === 'style-asset') {
        for (const testFile of allTests) {
          if (STYLE_TEST_RE.test(testFile)) addReason(testFile, path, 'non-import-css', `CSS/style asset change ${path}`);
        }
      } else if (kind === 'route-registry') {
        for (const testFile of allTests) {
          if (REGISTRY_TEST_RE.test(testFile)) addReason(testFile, path, 'non-import-registry', `route/schema registry change ${path}`);
        }
      }
      if (reasons.length === beforeCount && (kind === 'sql-schema' || kind === 'route-registry') && failOnUnmappedSchema && allTests.length > 0) {
        fallbackFullSuite = true;
        fallbackReasons.push(`unmapped ${kind} file ${path} matched zero tests; failing closed to full suite`);
      }
      continue;
    }

    // 6. Standard code changes: transitive reverse dependents + string-reference index.
    const deps = collectTransitiveDependents(path, [currGraph]);
    for (const dep of deps) {
      if (testSet.has(dep)) addReason(dep, path, 'import-dependent', `imports ${path}`);
    }
    for (const refTest of testsReferencing(path, input.testReferences, testSet)) {
      addReason(refTest, path, 'import-dependent', `references ${path}`);
    }
  }

  if (fallbackFullSuite) {
    const why = fallbackReasons.join('; ');
    for (const testFile of allTests) {
      if (!selected.has(testFile)) addReason(testFile, '*', 'full-suite-fallback', why);
    }
  }

  const selectedTests = [...selected].toSorted();
  const sortedReasons = reasons.toSorted(
    (a, b) => a.test.localeCompare(b.test) || a.trigger.localeCompare(b.trigger) || a.kind.localeCompare(b.kind),
  );

  return {
    schema: IMPACT_EXTENDED_SCHEMA,
    selectedTests,
    fallbackFullSuite,
    fallbackReasons,
    reasons: sortedReasons,
    stats: {
      totalChanges: input.changes.length,
      deletedCount,
      nonImportCount,
      selectedCount: selectedTests.length,
      totalTests: allTests.length,
    },
  };
}
