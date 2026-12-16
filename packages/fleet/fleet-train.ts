// siso-merge-train: atomically combines N green disjoint leaf branches in a temporary materialized tree
// using git merge-tree (never touching main checkout), runs ONE consolidated verify suite, fast-forwards
// main via compare-and-swap on 100% green, and removes merged leaf worktrees.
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
