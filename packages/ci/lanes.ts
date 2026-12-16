// Pure, deterministic CI conflict analysis and wave scheduling over CiGraph.
// Scheduling proposal only: conflict-free lanes never imply changes are safe to merge.
import type { CiGraph } from './engine.api.ts';

export const LANE_PLAN_SCHEMA = 'siso.ci-lanes/1';
export const PROPOSAL_NOTICE = 'Scheduling proposal only; conflict-free lanes never imply changes are safe to merge.';

export interface LaneChange {
  readonly id: string;
  readonly files: readonly string[];
  readonly registries?: readonly string[];
}

export type LaneConflictKind = 'file-collision' | 'registry-collision' | 'transitive-overlap' | 'common-impacted-test' | 'global-barrier';
export type BarrierKind = 'resolution-manifest' | 'unknown-path' | 'graph-gap';

export interface LaneConflict {
  readonly a: string;
  readonly b: string;
  readonly kind: LaneConflictKind;
  readonly reason: string;
  readonly items: readonly string[];
}

export interface LaneBarrier {
  readonly id: string;
  readonly kind: BarrierKind;
  readonly reason: string;
  readonly items: readonly string[];
}

export interface LanePlan {
  readonly schema: typeof LANE_PLAN_SCHEMA;
  readonly proposalOnly: true;
  readonly safeToMerge: false;
  readonly notice: string;
  readonly lanes: string[][];
  readonly conflicts: LaneConflict[];
  readonly barriers: LaneBarrier[];
}

export class LaneValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LaneValidationError';
  }
}

const EXACT_MANIFESTS = new Set([
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'yarn.lock',
  'npm-shrinkwrap.json', 'bun.lock', 'bun.lockb', 'tsconfig.json', 'jsconfig.json',
  'import_map.json', '.npmrc', '.yarnrc.yml',
]);
const PATTERN_MANIFEST_RE = /^(?:tsconfig|jsconfig)\.[^/]+\.json$/;

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sortedUnique = (items: Iterable<string>): string[] => [...new Set(items)].toSorted(cmpStr);

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** True when a repo-relative path names a resolution-changing manifest or lockfile. */
export function isResolutionManifest(path: string): boolean {
  const base = path.slice(path.lastIndexOf('/') + 1);
  return EXACT_MANIFESTS.has(base) || PATTERN_MANIFEST_RE.test(base);
}

function validateId(raw: unknown, label: string): string {
  if (typeof raw !== 'string') throw new LaneValidationError(`INVALID_ID: ${label} must be a string`);
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed !== raw || hasControlChars(raw)) throw new LaneValidationError(`INVALID_ID: malformed ${label} "${raw}"`);
  return raw;
}

function normalizePath(raw: unknown, label: string): string {
  if (typeof raw !== 'string') throw new LaneValidationError(`INVALID_PATH: ${label} must be a string`);
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed !== raw || hasControlChars(raw)) throw new LaneValidationError(`INVALID_PATH: malformed ${label} "${raw}"`);
  const posix = trimmed.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+/g, '/');
  if (posix === '' || posix === '.' || posix.startsWith('/') || posix.split('/').includes('..')) {
    throw new LaneValidationError(`INVALID_PATH: unsafe ${label} "${raw}"`);
  }
  return posix;
}

function validateGraph(graph: CiGraph) {
  if (typeof graph !== 'object' || graph === null) throw new LaneValidationError('INVALID_GRAPH: graph must be an object');
  if (!Array.isArray(graph.files) || !Array.isArray(graph.tests) || !Array.isArray(graph.edges)) {
    throw new LaneValidationError('INVALID_GRAPH: graph.files, graph.tests, and graph.edges must be arrays');
  }
  const knownNodes = new Set<string>();
  const testNodes = new Set<string>();
  for (let i = 0; i < graph.files.length; i++) knownNodes.add(normalizePath(graph.files[i], `graph.files[${i}]`));
  for (let i = 0; i < graph.tests.length; i++) {
    const t = normalizePath(graph.tests[i], `graph.tests[${i}]`);
    knownNodes.add(t);
    testNodes.add(t);
  }
  const rev = new Map<string, Set<string>>();
  const gapNodes = new Set<string>();
  const unresolved = new Set((graph.unresolvedInputs ?? []).map(path => normalizePath(path, 'unresolved input')));
  for (let i = 0; i < graph.edges.length; i++) {
    const edge: unknown = graph.edges[i];
    if (!Array.isArray(edge) || edge.length !== 2) throw new LaneValidationError(`INVALID_GRAPH: graph.edges[${i}] must be a [consumer, input] pair`);
    const consumer = normalizePath(edge[0], `graph.edges[${i}][0]`);
    const input = normalizePath(edge[1], `graph.edges[${i}][1]`);
    if (!knownNodes.has(consumer)) gapNodes.add(consumer);
    if (!knownNodes.has(input) && !unresolved.has(input)) gapNodes.add(input);
    const consumers = rev.get(input) ?? new Set<string>();
    consumers.add(consumer);
    rev.set(input, consumers);
  }
  const reverseAdj = new Map<string, readonly string[]>();
  for (const [input, consumers] of rev.entries()) reverseAdj.set(input, sortedUnique(consumers));
  return { knownNodes, testNodes, reverseAdj, graphGaps: sortedUnique(gapNodes) };
}

interface AnalyzedChange {
  readonly id: string;
  readonly files: ReadonlySet<string>;
  readonly registries: ReadonlySet<string>;
  readonly impactedNonTests: ReadonlySet<string>;
  readonly impactedTests: ReadonlySet<string>;
  readonly barriers: readonly LaneBarrier[];
}

function collectImpacted(seeds: readonly string[], reverseAdj: ReadonlyMap<string, readonly string[]>): Set<string> {
  const visited = new Set<string>();
  const queue: string[] = [];
  for (const seed of seeds) {
    if (!visited.has(seed)) {
      visited.add(seed);
      queue.push(seed);
    }
  }
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head];
    const consumers = current === undefined ? undefined : reverseAdj.get(current);
    if (consumers === undefined) continue;
    for (const next of consumers) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return visited;
}

function intersect(a: ReadonlySet<string>, b: ReadonlySet<string>, exclude?: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const item of a) if (b.has(item) && (exclude === undefined || !exclude.has(item))) out.push(item);
  return out.toSorted(cmpStr);
}

function analyzeChanges(
  changes: readonly LaneChange[],
  knownNodes: ReadonlySet<string>,
  testNodes: ReadonlySet<string>,
  reverseAdj: ReadonlyMap<string, readonly string[]>,
  graphGaps: readonly string[],
): AnalyzedChange[] {
  if (!Array.isArray(changes)) throw new LaneValidationError('INVALID_CHANGES: changes must be an array');
  const seenIds = new Set<string>();
  const analyzed: AnalyzedChange[] = [];
  for (let i = 0; i < changes.length; i++) {
    const raw = changes[i];
    if (typeof raw !== 'object' || raw === null) throw new LaneValidationError(`INVALID_CHANGE: changes[${i}] must be an object`);
    const id = validateId(raw.id, `changes[${i}].id`);
    if (seenIds.has(id)) throw new LaneValidationError(`DUPLICATE_CHANGE_ID: duplicate request id "${id}"`);
    seenIds.add(id);
    if (!Array.isArray(raw.files)) throw new LaneValidationError(`INVALID_CHANGE: changes[${i}].files must be an array`);
    const filesList = sortedUnique(raw.files.map((f: unknown, j: number) => normalizePath(f, `changes[${i}].files[${j}]`)));
    if (raw.registries !== undefined && !Array.isArray(raw.registries)) {
      throw new LaneValidationError(`INVALID_CHANGE: changes[${i}].registries must be an array`);
    }
    const registriesList = sortedUnique((raw.registries ?? []).map((r: unknown, j: number) => validateId(r, `changes[${i}].registries[${j}]`)));
    const barriers: LaneBarrier[] = [];
    const manifests = filesList.filter((f) => isResolutionManifest(f));
    if (manifests.length > 0) {
      barriers.push({ id, kind: 'resolution-manifest', reason: `resolution-changing manifest modified (${manifests.join(', ')})`, items: manifests });
    }
    const unknownPaths = filesList.filter((f) => !knownNodes.has(f));
    if (unknownPaths.length > 0) {
      barriers.push({ id, kind: 'unknown-path', reason: `path absent from CI graph (${unknownPaths.join(', ')})`, items: unknownPaths });
    }
    if (graphGaps.length > 0) {
      barriers.push({ id, kind: 'graph-gap', reason: `CI graph has undeclared edge endpoints (${graphGaps.join(', ')})`, items: graphGaps });
    } else if (filesList.length === 0 && registriesList.length === 0) {
      barriers.push({ id, kind: 'graph-gap', reason: 'change declares neither files nor registries; cannot prove disjointness', items: [] });
    }
    const impactedNonTests = new Set<string>();
    const impactedTests = new Set<string>();
    for (const node of collectImpacted(filesList, reverseAdj)) {
      if (testNodes.has(node)) impactedTests.add(node);
      else impactedNonTests.add(node);
    }
    analyzed.push({ id, files: new Set(filesList), registries: new Set(registriesList), impactedNonTests, impactedTests, barriers });
  }
  return analyzed;
}

/**
 * Pure conflict analysis and deterministic wave scheduling over a CiGraph.
 * Each inner array in `lanes` is a conflict-free parallel wave executed in outer-array order,
 * preserving input priority and isolating global barriers.
 * Scheduling proposal only: never implies changes are safe to merge.
 */
export function planLanes(graph: CiGraph, changes: readonly LaneChange[]): LanePlan {
  const { knownNodes, testNodes, reverseAdj, graphGaps } = validateGraph(graph);
  const items = analyzeChanges(changes, knownNodes, testNodes, reverseAdj, graphGaps);
  const conflicts: LaneConflict[] = [];
  const hasConflict: boolean[][] = Array.from({ length: items.length }, () => Array.from({ length: items.length }, () => false));

  for (let i = 0; i < items.length; i++) {
    const left = items[i];
    if (left === undefined) continue;
    for (let j = i + 1; j < items.length; j++) {
      const right = items[j];
      if (right === undefined) continue;
      let pairConflicts = false;
      const add = (kind: LaneConflictKind, reason: string, shared: readonly string[]): void => {
        pairConflicts = true;
        conflicts.push({ a: left.id, b: right.id, kind, reason, items: shared });
      };
      const fileHits = intersect(left.files, right.files);
      if (fileHits.length > 0) add('file-collision', `both changes modify ${fileHits.join(', ')}`, fileHits);
      const regHits = intersect(left.registries, right.registries);
      if (regHits.length > 0) add('registry-collision', `both changes touch registry ${regHits.join(', ')}`, regHits);
      const depHits = intersect(left.impactedNonTests, right.impactedNonTests, new Set(fileHits));
      if (depHits.length > 0) add('transitive-overlap', `shared transitive dependency consumer ${depHits.join(', ')}`, depHits);
      const testHits = intersect(left.impactedTests, right.impactedTests);
      if (testHits.length > 0) add('common-impacted-test', `both changes impact test ${testHits.join(', ')}`, testHits);
      if (left.barriers.length > 0 || right.barriers.length > 0) {
        const pairBarriers = [...left.barriers, ...right.barriers];
        const reasons = pairBarriers.map((b) => `${b.id}: ${b.reason}`);
        add('global-barrier', `global barrier (${reasons.join('; ')})`, sortedUnique(pairBarriers.flatMap((b) => b.items)));
      }
      if (pairConflicts) {
        const rowI = hasConflict[i], rowJ = hasConflict[j];
        if (rowI !== undefined) rowI[j] = true;
        if (rowJ !== undefined) rowJ[i] = true;
      }
    }
  }

  const stageOf: number[] = [];
  const lanes: string[][] = [];
  for (let j = 0; j < items.length; j++) {
    const item = items[j];
    if (item === undefined) continue;
    let stage = 0;
    const rowJ = hasConflict[j];
    for (let i = 0; i < j; i++) {
      if (rowJ?.[i] === true) stage = Math.max(stage, (stageOf[i] ?? 0) + 1);
    }
    stageOf.push(stage);
    while (lanes.length <= stage) lanes.push([]);
    lanes[stage]?.push(item.id);
  }

  return {
    schema: LANE_PLAN_SCHEMA,
    proposalOnly: true,
    safeToMerge: false,
    notice: PROPOSAL_NOTICE,
    lanes,
    conflicts,
    barriers: items.flatMap((c) => c.barriers),
  };
}
