// A merge queue plan where one red pull request costs only those that depend on it. It answers two failures of a serial queue:
//   collateral  one red entry rebuilds everything queued behind it. Here pull requests that cannot affect each other ride in separate
//               lanes, and inside a lane the green prefix stays, the red entry leaves, and only what stood behind it runs again
//   stale blame a queue that took its snapshot before the last push reports the old failure. verifyQueueSnapshotFreshness rebuilds the
//               tree the queue should have tested and compares it bit for bit, before anyone is blamed
// This plans and judges; it merges nothing. Planning is pure: the same queue gives the same plan.
import { matchesAnyGlob } from './scope.ts';
import { gitRun } from './worktree-spawn.ts';

export interface QueuedPr {
  readonly number: number; readonly headSha: string; readonly changedFiles: readonly string[];
  /** Pull requests this one is stacked on. They share its lane, and it leaves with them. */
  readonly dependsOn?: readonly number[];
}
export interface ConflictGraph {
  /** Package folder to the package folders it imports. Without it only shared packages are seen, and the lanes are not proven disjoint. */
  readonly dependencies?: Readonly<Record<string, readonly string[]>>;
  /** Files that no check reads, such as `docs/**`. They conflict only with a change of the same file. */
  readonly inert?: readonly string[];
}
export interface TrainLane { readonly id: number; readonly prs: readonly number[] }
export interface LanePartition { readonly basis: 'dependency-closure' | 'paths-only'; readonly lanes: readonly TrainLane[] }

/** One CI run: main plus these pull requests, in this order. The id names each head, so an unchanged prefix keeps its
 * result and a pull request that was pushed again does not. */
export interface TrainRun { readonly id: string; readonly lane: number; readonly includes: readonly number[] }
export type RunOutcome = 'green' | 'red';
/** `cascade` tests every prefix at once and knows the culprit at once; `head` tests a lane once and bisects when it is red. */
export type TrainMode = 'cascade' | 'head';
export interface TrainPlan {
  readonly mode: TrainMode; readonly basis: LanePartition['basis']; readonly queue: readonly QueuedPr[]; readonly lanes: readonly TrainLane[];
  /** What must run now and has not been started. */
  readonly runs: readonly TrainRun[];
  readonly started: readonly string[];
  /** Runs a serial queue would have started by now: one per entry, and one again for everything behind each red entry. */
  readonly serialRuns: number;
}
export interface Eviction { readonly pr: number; readonly reason: 'failed' | 'depends-on-failed'; readonly because: number }
export interface TrainRecovery {
  readonly evicted: readonly Eviction[];
  /** In a green prefix: ready to merge, untouched by any failure. */
  readonly landable: readonly number[];
  /** Runs that find the culprit of a red lane whose prefixes were not all tested. */
  readonly probes: readonly TrainRun[];
  readonly plan: TrainPlan;
  readonly savings: { readonly trainRuns: number; readonly serialRuns: number; readonly saved: number };
}

const packageOf = (file: string): string | undefined => /^packages\/([^/]+)\/./.exec(file)?.[1];

/** Everything whose tests can see a change of `touched`: the packages themselves and all that import them, however far. */
function reachOf(touched: readonly string[], importers: ReadonlyMap<string, readonly string[]>): Set<string> {
  const reach = new Set(touched);
  for (const name of reach) for (const by of importers.get(name) ?? []) reach.add(by); // a Set grows while it is read
  return reach;
}

/**
 * Splits a queue into lanes that cannot affect each other. Two pull requests share a lane when any package can see both, even one that
 * neither touches: each alone may pass its tests while the pair fails. A file outside packages/ that is not inert can reach
 * everything, and so can a pull request without a known file; either joins all lanes into one.
 */
export function partitionIndependentLanes(prs: readonly QueuedPr[], conflictGraph: ConflictGraph = {}): LanePartition {
  const numbers = prs.map((p) => p.number), { dependencies, inert = [] } = conflictGraph;
  if (new Set(numbers).size !== numbers.length) throw new TypeError('a pull request is queued twice');
  const importers = new Map<string, string[]>();
  for (const [name, uses] of Object.entries(dependencies ?? {})) for (const used of uses) importers.set(used, [...importers.get(used) ?? [], name]);

  const footprints = prs.map((pr) => {
    const files = pr.changedFiles.filter((f) => !matchesAnyGlob(f, inert)), names = files.map(packageOf);
    // A package the graph does not list has unknown importers.
    const everywhere = pr.changedFiles.length === 0 || names.some((n) => n === undefined || (dependencies !== undefined && !Object.hasOwn(dependencies, n)));
    const reach = reachOf(names.filter((n) => n !== undefined), importers);
    return { everywhere, marks: new Set([...[...reach].map((n) => `package ${n}`), ...pr.changedFiles.map((f) => `file ${f}`)]) };
  });
  const conflicts = (a: number, b: number): boolean => {
    const x = footprints[a], y = footprints[b], p = prs[a], q = prs[b];
    if (!x || !y || !p || !q) return false;
    return x.everywhere || y.everywhere || [...x.marks].some((m) => y.marks.has(m))
          || (p.dependsOn ?? []).includes(q.number) || (q.dependsOn ?? []).includes(p.number);
  };
  const lane = prs.map((_, i) => i); // the lane of an entry is the first position it is connected to
  for (let b = 0; b < prs.length; b++) {
    for (let a = 0; a < b; a++) {
      const x = lane[a] ?? a, y = lane[b] ?? b;
      if (x === y || !conflicts(a, b)) continue;
      for (const [i, at] of lane.entries()) if (at === Math.max(x, y)) lane[i] = Math.min(x, y);
    }
  }
  return {
    basis: dependencies === undefined ? 'paths-only' : 'dependency-closure',
    lanes: [...new Set(lane)].toSorted((a, b) => a - b).map((at, id) => ({ id, prs: numbers.filter((_, i) => lane[i] === at) })),
  };
}

const runOf = (queue: readonly QueuedPr[], lane: TrainLane, length: number): TrainRun => {
  const includes = lane.prs.slice(0, length);
  return { id: includes.map((n) => `${n}@${queue.find((p) => p.number === n)?.headSha ?? ''}`).join('+'), lane: lane.id, includes };
};
const runsOf = (mode: TrainMode, queue: readonly QueuedPr[], lanes: readonly TrainLane[]): TrainRun[] => lanes.flatMap((lane) =>
  (mode === 'cascade' ? lane.prs.map((_, i) => runOf(queue, lane, i + 1)) : lane.prs.length > 0 ? [runOf(queue, lane, lane.prs.length)] : []));

/** The first runs of a queue. Stacked pull requests must stand behind what they depend on. */
export function planSpeculativeBatch(prs: readonly QueuedPr[], conflictGraph: ConflictGraph = {}, mode: TrainMode = 'cascade'): TrainPlan {
  const at = new Map(prs.map((p, i) => [p.number, i]));
  for (const [i, pr] of prs.entries()) for (const on of pr.dependsOn ?? []) {
    if ((at.get(on) ?? -1) >= i) throw new TypeError(`#${pr.number} is queued before #${on}, which it depends on`);
  }
  const { basis, lanes } = partitionIndependentLanes(prs, conflictGraph), runs = runsOf(mode, prs, lanes);
  return { mode, basis, queue: [...prs], lanes, runs, started: runs.map((r) => r.id), serialRuns: prs.length };
}

/** The failed entry and everything stacked on it. */
function evictionsFor(failed: number, queue: readonly QueuedPr[]): Eviction[] {
  const gone = new Set([failed]);
  for (const pr of queue) if ((pr.dependsOn ?? []).some((on) => gone.has(on))) gone.add(pr.number);
  return [...gone].map((pr) => ({ pr, reason: pr === failed ? 'failed' : 'depends-on-failed', because: failed }));
}

/**
 * What to do with the outcomes so far, by run id. An entry is evicted only when the prefix with it is red and the prefix just before it is
 * green (or empty): anything less proves nothing about it, and gets the run that halves what is left. A run without an outcome is pending.
 */
export function recoverOnFailure(plan: TrainPlan, outcomes: ReadonlyMap<string, RunOutcome>): TrainRecovery {
  const evicted: Eviction[] = [], landable: number[] = [], probes: TrainRun[] = [], lanes: TrainLane[] = [];
  let serialQueue = plan.queue.map((p) => p.number), { serialRuns } = plan;
  for (const lane of plan.lanes) {
    const result = (length: number): RunOutcome | undefined => (length === 0 ? 'green' : outcomes.get(runOf(plan.queue, lane, length).id));
    const lengths = lane.prs.map((_, i) => i + 1), red = lengths.find((n) => result(n) === 'red');
    const green = lengths.findLast((n) => n < (red ?? Infinity) && result(n) === 'green') ?? 0;
    landable.push(...lane.prs.slice(0, green));
    const failed = red === undefined ? undefined : lane.prs[red - 1];
    if (red === undefined || failed === undefined) { lanes.push(lane); continue; }
    if (red - green > 1) {
      // In a cascade the prefixes between are already running; only a head run leaves them untested.
      const middle = runOf(plan.queue, lane, green + Math.floor((red - green) / 2));
      if (!plan.started.includes(middle.id)) probes.push(middle);
      lanes.push(lane);
      continue;
    }
    const out = evictionsFor(failed, plan.queue), gone = new Set(out.map((e) => e.pr));
    evicted.push(...out);
    const behind = serialQueue.slice(serialQueue.indexOf(failed) + 1).filter((n) => !gone.has(n));
    serialRuns += behind.length;
    serialQueue = serialQueue.filter((n) => !gone.has(n));
    lanes.push({ id: lane.id, prs: lane.prs.filter((n) => !gone.has(n)) });
  }
  const left = lanes.filter((l) => l.prs.length > 0), started = new Set(plan.started);
  const runs = [...probes, ...runsOf(plan.mode, plan.queue, left.filter((l) => !probes.some((p) => p.lane === l.id)))].filter((r) => !started.has(r.id));
  for (const run of runs) started.add(run.id);
  const next: TrainPlan = {
    ...plan, queue: plan.queue.filter((p) => serialQueue.includes(p.number)), lanes: left, runs, started: [...started], serialRuns,
  };
  return { evicted, landable, probes, plan: next, savings: { trainRuns: started.size, serialRuns, saved: serialRuns - started.size } };
}

export interface SnapshotSource {
  readonly repoRoot: string;
  /** What the queue stacked this entry on: the first parent of the queue's commit, not today's main. */
  readonly parentSha: string;
}
export type SnapshotReason = 'bad-object' | 'patch-files-mismatch' | 'conflict' | 'stale-snapshot';
export type SnapshotVerdict =
  | { readonly fresh: true; readonly treeOid: string }
  | { readonly fresh: false; readonly reason: SnapshotReason; readonly detail: string; readonly staleFiles: readonly string[] };

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Did the queue test the pull request as it is now? Merges the expected head onto what the queue stacked it on and asks for the same tree.
 * Equal trees are equal in every file, mode and name, so this also catches a last push that only took lines back, which a search for the
 * head's changes inside the queue's tree cannot see. Only a fresh snapshot may blame the pull request; every doubt is not fresh.
 */
export function verifyQueueSnapshotFreshness(
  expectedHeadSha: string, queueMergeTreeOid: string, expectedPatchFiles: readonly string[], source: SnapshotSource,
): SnapshotVerdict {
  const { repoRoot, parentSha } = source;
  const no = (reason: SnapshotReason, detail: string, staleFiles: readonly string[] = []): SnapshotVerdict => ({ fresh: false, reason, detail, staleFiles });
  const git = (...args: string[]): string | null => { try { return gitRun(args, repoRoot); } catch { return null; } };
  const changed = (...range: string[]): string[] | null =>
      git('diff', '--name-only', '--no-renames', '-z', ...range, '--')?.split('\0').filter(Boolean) ?? null;
  for (const oid of [expectedHeadSha, queueMergeTreeOid, parentSha]) if (!OID.test(oid))
      return no('bad-object', `not a full object id: ${JSON.stringify(oid)}`);
  if (git('cat-file', '-t', expectedHeadSha) !== 'commit' || git('cat-file', '-t', parentSha) !== 'commit')
      return no('bad-object', 'the head or the parent commit is not in this clone');
  const queueTree = git('rev-parse', '--verify', `${queueMergeTreeOid}^{tree}`);
  if (queueTree === null) return no('bad-object', `no tree ${queueMergeTreeOid} in this clone`);

  const patch = changed(`${parentSha}...${expectedHeadSha}`), wanted = new Set(expectedPatchFiles);
  if (patch === null) return no('bad-object', 'the head and the parent share no history');
  const odd = [...patch.filter((f) => !wanted.has(f)), ...[...wanted].filter((f) => !patch.includes(f))].toSorted();
  if (odd.length > 0) return no('patch-files-mismatch', `the head's patch and the expected files differ in ${odd.join(', ')}`, odd);

  const merged = git('merge-tree', '--write-tree', parentSha, expectedHeadSha)?.split('\n')[0];
  if (merged === undefined || !OID.test(merged)) return no('conflict', 'the head does not merge onto what the queue stacked it on');
  if (merged === queueTree) return { fresh: true, treeOid: queueTree };
  const stale = changed(queueTree, merged) ?? [];
  return no('stale-snapshot', `the queue tested ${queueTree}, the head gives ${merged}`, stale);
}
