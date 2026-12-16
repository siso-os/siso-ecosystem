// siso-merge-train: atomically combines N green disjoint leaf branches in a temporary materialized tree
// using git merge-tree (never touching main checkout), runs ONE consolidated verify suite, fast-forwards
// main via compare-and-swap on 100% green, and removes merged leaf worktrees.
import { materializeOverlayCommit, mergeTreeTwoWay } from '../isolate-exec/index.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkLeafWorktree } from './leaf-guard.ts';
import { gitRun } from './worktree-spawn.ts';

export interface FleetTrainOptions {
  readonly repoRoot: string;
  readonly mainBranch?: string;
  readonly leafWorktrees: readonly string[];
  readonly verify: (materializedDir: string) => Promise<{ readonly ok: boolean; readonly detail?: string }>;
  readonly cleanupMerged?: boolean;
}

export interface FleetTrainResult {
  readonly ok: boolean;
  readonly mainBefore: string;
  readonly mainAfter: string;
  readonly landedLanes: readonly string[];
  readonly rejected: readonly { readonly worktree: string; readonly reason: string }[];
  readonly verifyRuns: number;
}

export async function runFleetTrain(opts: FleetTrainOptions): Promise<FleetTrainResult> {
  const mainBranch = opts.mainBranch ?? 'main';
  const mainRef = `refs/heads/${mainBranch}`;
  const mainBefore = gitRun(['rev-parse', mainRef], opts.repoRoot);
  const rejected: Array<{ worktree: string; reason: string }> = [];
  const validLeaves: Array<{ worktree: string; lane: string; branch: string; head: string }> = [];

  for (const wt of opts.leafWorktrees) {
    const guard = checkLeafWorktree(wt, mainBefore);
    if (!guard.ok) {
      rejected.push({ worktree: wt, reason: guard.errors.join('; ') });
      continue;
    }
    const branch = gitRun(['rev-parse', '--abbrev-ref', 'HEAD'], wt);
    const head = gitRun(['rev-parse', 'HEAD'], wt);
    validLeaves.push({ worktree: wt, lane: guard.lane, branch, head });
  }

  if (validLeaves.length === 0) {
    return { ok: false, mainBefore, mainAfter: mainBefore, landedLanes: [], rejected, verifyRuns: 0 };
  }

  let currentCommit = mainBefore;
  const mergedLeaves: typeof validLeaves = [];
  for (const leaf of validLeaves) {
    try {
      const mergedTree = gitRun(['merge-tree', '--write-tree', currentCommit, leaf.head], opts.repoRoot).split('\n')[0] ?? '';
      const commitOid = gitRun(
        ['commit-tree', mergedTree, '-p', currentCommit, '-p', leaf.head, '-m', `fleet-train: land ${leaf.lane}`],
        opts.repoRoot,
      );
      currentCommit = commitOid;
      mergedLeaves.push(leaf);
    } catch (err) {
      rejected.push({ worktree: leaf.worktree, reason: err instanceof Error ? err.message : String(err) });
    }
  }

  if (mergedLeaves.length === 0) {
    return { ok: false, mainBefore, mainAfter: mainBefore, landedLanes: [], rejected, verifyRuns: 0 };
  }

  const stageDir = mkdtempSync(join(tmpdir(), 'siso-fleet-stage-'));
  let verifyOk = false;
  let verifyDetail = '';
  try {
    gitRun(['worktree', 'add', '--detach', stageDir, currentCommit], opts.repoRoot);
    const verdict = await opts.verify(stageDir);
    verifyOk = verdict.ok;
    verifyDetail = verdict.detail ?? '';
  } finally {
    try {
      gitRun(['worktree', 'remove', '--force', stageDir], opts.repoRoot);
    } catch {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }

  if (!verifyOk) {
    for (const leaf of mergedLeaves) {
      rejected.push({ worktree: leaf.worktree, reason: `VERIFY_FAILED: ${verifyDetail || 'consolidated suite red'}` });
    }
    return { ok: false, mainBefore, mainAfter: mainBefore, landedLanes: [], rejected, verifyRuns: 1 };
  }

  gitRun(['update-ref', mainRef, currentCommit, mainBefore], opts.repoRoot);
  if (opts.cleanupMerged !== false) {
    for (const leaf of mergedLeaves) {
      // Re-check leaf HEAD, index, unstaged and untracked state so late uncommitted work is never destroyed.
      const liveHead = gitRun(['rev-parse', 'HEAD'], leaf.worktree);
      const dirty = gitRun(['status', '--porcelain', '--untracked-files=all'], leaf.worktree);
      if (liveHead !== leaf.head || dirty !== '') continue;
      gitRun(['worktree', 'remove', leaf.worktree], opts.repoRoot);
      gitRun(['merge-base', '--is-ancestor', leaf.head, mainRef], opts.repoRoot);
      gitRun(['branch', '-D', leaf.branch], opts.repoRoot);
    }
  }
  return {
    ok: true,
    mainBefore,
    mainAfter: currentCommit,
    landedLanes: mergedLeaves.map((l) => l.lane),
    rejected,
    verifyRuns: 1,
  };
}

export interface SpeculativeCandidate {
  readonly id: string;
  readonly commitOid?: string;
  readonly writes?: Readonly<Record<string, string>>;
  readonly deletes?: readonly string[];
}
export type SpeculativeConflict = Readonly<{ id: string; reason: string; conflictFiles: readonly string[] }>;
export type SpeculativeVerifyRejection = Readonly<{ id: string; reason: string }>;
export interface SpeculativeTrainOptions {
  readonly repoRoot: string;
  readonly mainBranch?: string;
  readonly candidates: readonly SpeculativeCandidate[];
  readonly verify: (materializedDir: string) => Promise<Readonly<{ ok: boolean; detail?: string }>>;
  readonly updateRef?: boolean;
}
export interface SpeculativeTrainResult {
  readonly schema: "siso.fleet.speculative-train/1";
  readonly ok: boolean;
  readonly mainBefore: string;
  readonly mainAfter: string;
  readonly winningTreeOid: string;
  readonly landed: readonly string[];
  readonly conflicted: readonly SpeculativeConflict[];
  readonly verifyRejected: readonly SpeculativeVerifyRejection[];
  readonly verifyRuns: number;
  readonly materializations: number;
  readonly bisected: boolean;
}
type Resolved = Readonly<{ id: string; commitOid: string }>;

function resolveCandidate(repo: string, base: string, c: SpeculativeCandidate): string {
  if (c.commitOid !== undefined) {
    return gitRun(["rev-parse", "--verify", "--end-of-options", `${c.commitOid}^{commit}`], repo);
  }
  if (c.writes === undefined && c.deletes === undefined) throw new Error("EMPTY_CANDIDATE");
  const overlay = { id: c.id, writes: c.writes ?? {}, ...(c.deletes ? { deletes: c.deletes } : {}) };
  return materializeOverlayCommit(repo, base, overlay);
}

function foldOne(repo: string, base: string, candidate: Resolved): string | SpeculativeConflict {
  const { id, commitOid } = candidate;
  const merge = mergeTreeTwoWay(repo, base, commitOid);
  if (!merge.ok || !merge.treeOid) {
    const reason = merge.detail || "MERGE_CONFLICT";
    return { id, reason, conflictFiles: merge.conflictFiles };
  }
  return gitRun(["commit-tree", merge.treeOid, "-p", base, "-p", commitOid, "-m", `fold:${id}`], repo);
}

export async function speculativeMergeTreeTrain(opts: SpeculativeTrainOptions): Promise<SpeculativeTrainResult> {
  const mainRef = `refs/heads/${opts.mainBranch ?? "main"}`,
    mainBefore = gitRun(["rev-parse", mainRef], opts.repoRoot);
  const conflicted: SpeculativeConflict[] = [];
  const resolved: Resolved[] = [];
  for (const c of opts.candidates) {
    try {
      const commitOid = resolveCandidate(opts.repoRoot, mainBefore, c);
      resolved.push({ id: c.id, commitOid });
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      const reason = c.commitOid === undefined ? detail : `INVALID_COMMIT_OID: ${c.commitOid}`;
      conflicted.push({ id: c.id, reason, conflictFiles: [] });
    }
  }

  let composedAll = mainBefore;
  const compat: Resolved[] = [];
  for (const x of resolved) {
    const folded = foldOne(opts.repoRoot, composedAll, x);
    if (typeof folded !== "string") {
      conflicted.push(folded);
      continue;
    }
    composedAll = folded;
    compat.push(x);
  }
  if (compat.length === 0) {
    return {
      schema: "siso.fleet.speculative-train/1", ok: false,
      mainBefore,
      mainAfter: mainBefore,
      winningTreeOid: gitRun(["rev-parse", `${mainBefore}^{tree}`], opts.repoRoot),
      landed: [],
      conflicted,
      verifyRejected: [],
      verifyRuns: 0,
      materializations: 0,
      bisected: false,
    };
  }

  let verifyRuns = 0,
    materializations = 0,
    bisected = false;
  async function runVerify(oid: string) {
    verifyRuns += 1;
    materializations += 1;
    const d = mkdtempSync(join(tmpdir(), "siso-sp-"));
    try {
      gitRun(["worktree", "add", "--detach", d, oid], opts.repoRoot);
      const v = await opts.verify(d);
      return { ok: v.ok, detail: v.detail ?? "" };
    } finally {
      try {
        gitRun(["worktree", "remove", "--force", d], opts.repoRoot);
      } catch {
        rmSync(d, { recursive: true, force: true });
      }
    }
  }

  type State = Readonly<{ commit: string; landed: readonly string[]; rejected: readonly SpeculativeVerifyRejection[] }>;
  const rej1 = (acc: string, ids: readonly string[], b: readonly Resolved[], reason: string): State => ({
    commit: acc,
    landed: ids,
    rejected: b[0] ? [{ id: b[0].id, reason: `VERIFY_FAILED: ${reason}` }] : [],
  });
  async function bisect(
    acc: string,
    ids: readonly string[],
    batch: readonly Resolved[],
    pre: string | null,
    known: string | null,
  ): Promise<State> {
    if (batch.length === 0) return { commit: acc, landed: ids, rejected: [] };
    if (known !== null && batch.length === 1) return rej1(acc, ids, batch, known || "suite red");
    let fail = known;
    if (fail === null) {
      let target = pre;
      if (target === null) {
        target = acc;
        for (const candidate of batch) {
          const folded = foldOne(opts.repoRoot, target, candidate);
          if (typeof folded !== "string") {
            const rejected = batch.map(({ id }) => ({ id, reason: `COMPOSE_FAILED: ${folded.reason}` }));
            return { commit: acc, landed: ids, rejected };
          }
          target = folded;
        }
      }
      const v = await runVerify(target);
      if (v.ok) return { commit: target, landed: [...ids, ...batch.map((b) => b.id)], rejected: [] };
      fail = v.detail || "suite red";
      if (batch.length === 1) return rej1(acc, ids, batch, fail);
    }
    bisected = true;
    const mid = Math.floor(batch.length / 2);
    const l = await bisect(acc, ids, batch.slice(0, mid), null, null);
    const r = await bisect(l.commit, l.landed, batch.slice(mid), null, l.rejected.length === 0 ? fail : null);
    return { commit: r.commit, landed: r.landed, rejected: [...l.rejected, ...r.rejected] };
  }

  const settled = await bisect(mainBefore, [], compat, composedAll, null);
  const ok = settled.landed.length > 0;
  const finalCommit = ok ? settled.commit : mainBefore;
  if (ok && opts.updateRef !== false && finalCommit !== mainBefore)
    gitRun(["update-ref", mainRef, finalCommit, mainBefore], opts.repoRoot);
  return {
    schema: "siso.fleet.speculative-train/1", ok,
    mainBefore,
    mainAfter: finalCommit,
    winningTreeOid: gitRun(["rev-parse", `${finalCommit}^{tree}`], opts.repoRoot),
    landed: settled.landed,
    conflicted,
    verifyRejected: settled.rejected,
    verifyRuns,
    materializations,
    bisected,
  };
}
