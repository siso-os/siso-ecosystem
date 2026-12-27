// Real Git O(log N) first-parent culprit isolator and verified surgical auto-revert on detached worktrees.
// Never mutates the caller's working tree or checked-out branch; classifies flakes and baseline-red fail-closed.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from '../contract/contract.api.ts';

const SHA1_RE = /^[0-9a-f]{40}$/;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/;

export type BisectProbePhase = 'confirm-bad' | 'confirm-good' | 'bisect' | 'verify-revert';
export interface BisectProbeInput { readonly sha: string; readonly worktreeDir: string; readonly probeIndex: number; readonly phase: BisectProbePhase }
export interface BisectProbeOutcome { readonly ok: boolean; readonly detail?: string; readonly durationMs?: number }
export type BisectProbeFn = (input: BisectProbeInput) => Promise<BisectProbeOutcome> | BisectProbeOutcome;

export interface BisectProbeRecord {
  readonly probeIndex: number;
  readonly phase: BisectProbePhase;
  readonly sha: string;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly detail: string;
}

export interface BisectResult {
  readonly status: 'isolated' | 'flake' | 'baseline-red';
  readonly goodSha: string;
  readonly badSha: string;
  readonly batchCommits: readonly string[];
  readonly culpritSha: string | null;
  readonly culpritIndex: number | null;
  readonly maxExpectedProbes: number;
  readonly probeCount: number;
  readonly probes: readonly BisectProbeRecord[];
}

export interface SurgicalRevertOptions {
  readonly revertBranch?: string;
  readonly authorName?: string;
  readonly authorEmail?: string;
  readonly worktreeParentDir?: string;
}

export interface SurgicalRevertResult {
  readonly ok: boolean;
  readonly status: 'reverted-green' | 'revert-conflict' | 'revert-still-red';
  readonly badSha: string;
  readonly culpritSha: string;
  readonly revertSha: string | null;
  readonly revertBranch: string | null;
  readonly detail: string;
  readonly durationMs: number;
}

function runGit(repoDir: string, args: readonly string[]): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  const res = spawnSync('git', ['-C', repoDir, ...args], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
}

function gitOrThrow(repoDir: string, args: readonly string[]): string {
  const res = runGit(repoDir, args);
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed (${String(res.status)}): ${(res.stderr || res.stdout).trim()}`);
  return res.stdout;
}

export function isAncestorCommit(repoDir: string, ancestorSha: string, descendantSha: string): boolean {
  return runGit(repoDir, ['merge-base', '--is-ancestor', ancestorSha, descendantSha]).status === 0;
}

export function resolveCommitSha(repoDir: string, ref: string): string {
  const sha = gitOrThrow(repoDir, ['rev-parse', '--verify', `${ref}^{commit}`]).trim();
  if (!SHA1_RE.test(sha)) throw new Error(`bisect: invalid commit sha resolved from ${ref}: ${sha}`);
  return sha;
}

function firstParentCommits(repoDir: string, goodSha: string, badSha: string): string[] {
  if (goodSha === badSha) throw new Error('bisect: goodSha and badSha are identical (empty batch)');
  if (!isAncestorCommit(repoDir, goodSha, badSha)) throw new Error(`bisect: goodSha ${goodSha} is not an ancestor of badSha ${badSha}`);
  const commits = gitOrThrow(repoDir, ['rev-list', '--first-parent', '--reverse', `${goodSha}..${badSha}`])
    .split('\n').map((l) => l.trim()).filter((l) => SHA1_RE.test(l));
  if (commits.length === 0) throw new Error(`bisect: no first-parent commits in ${goodSha}..${badSha}`);
  return commits;
}

const fileDigest = (p: string): string | null => (existsSync(p) ? sha256(readFileSync(p)) : null);

function resolveKitPath(repoDir: string, wtDir: string): string | null {
  for (const cand of [process.env['SISO_BEDROCK'], join(repoDir, '.bedrock')]) {
    if (cand && existsSync(cand)) return realpathSync(cand);
  }
  const localPin = join(repoDir, '.siso', 'kit-root.local');
  if (existsSync(localPin)) {
    const p = readFileSync(localPin, 'utf8').trim();
    if (p && existsSync(p)) return realpathSync(p);
  }
  const probe = spawnSync(process.execPath, [join(wtDir, '.agents', 'siso-kit.ts'), '--kit-path'], { cwd: wtDir, encoding: 'utf8', timeout: 10_000 });
  const probed = probe.status === 0 ? probe.stdout.trim() : '';
  return probed && existsSync(probed) ? realpathSync(probed) : null;
}

function linkWorktreeDeps(repoDir: string, wtDir: string): void {
  const srcNm = join(repoDir, 'node_modules'), dstNm = join(wtDir, 'node_modules');
  if (existsSync(srcNm) && !existsSync(dstNm)) {
    const sp = fileDigest(join(repoDir, 'package.json')), dp = fileDigest(join(wtDir, 'package.json'));
    const sl = fileDigest(join(repoDir, 'package-lock.json')), dl = fileDigest(join(wtDir, 'package-lock.json'));
    if (sp !== null && sp === dp && sl === dl) symlinkSync(realpathSync(srcNm), dstNm);
  }
  if (!existsSync(join(wtDir, '.agents', 'siso-kit.ts'))) return;
  const kitPath = resolveKitPath(repoDir, wtDir);
  if (!kitPath) return;
  const dstBedrock = join(wtDir, '.bedrock');
  if (!existsSync(dstBedrock)) symlinkSync(kitPath, dstBedrock);
  const kitPin = join(wtDir, '.siso', 'kit-root.local');
  if (!existsSync(kitPin)) {
    mkdirSync(join(wtDir, '.siso'), { recursive: true });
    writeFileSync(kitPin, `${kitPath}\n`);
  }
}

export async function withDetachedWorktree<T>(
  repoDir: string,
  ref: string,
  fn: (worktreeDir: string) => Promise<T> | T,
  parentDir?: string,
): Promise<T> {
  const wtDir = mkdtempSync(join(parentDir ?? tmpdir(), 'siso-ci-bisect-'));
  try {
    gitOrThrow(repoDir, ['worktree', 'add', '--detach', wtDir, ref]);
    linkWorktreeDeps(repoDir, wtDir);
    return await fn(wtDir);
  } finally {
    runGit(repoDir, ['worktree', 'remove', '--force', wtDir]);
    rmSync(wtDir, { recursive: true, force: true });
  }
}

/** O(log N) first-parent binary search with flake and baseline-red guards on clean detached worktrees. `checkout` gives each probe
 *  its tree; a test may hand it folders of its own. */
export async function bisectBatch(
  repoDir: string,
  goodRef: string,
  badRef: string,
  probeFn: BisectProbeFn,
  worktreeParentDir?: string,
  checkout = withDetachedWorktree<BisectProbeOutcome>,
): Promise<BisectResult> {
  const goodSha = resolveCommitSha(repoDir, goodRef);
  const badSha = resolveCommitSha(repoDir, badRef);
  const batchCommits = firstParentCommits(repoDir, goodSha, badSha);
  const maxExpectedProbes = Math.ceil(Math.log2(batchCommits.length)) + 2;
  const probes: BisectProbeRecord[] = [];

  const runProbe = async (sha: string, phase: BisectProbePhase): Promise<BisectProbeRecord> => {
    if (probes.length >= maxExpectedProbes) throw new Error('bisect: probe budget exceeded');
    const probeIndex = probes.length + 1;
    const t0 = performance.now();
    const out = await checkout(repoDir, sha, (wt) => probeFn({ sha, worktreeDir: wt, probeIndex, phase }), worktreeParentDir);
    const rec: BisectProbeRecord = {
      probeIndex, phase, sha, ok: out.ok,
      durationMs: out.durationMs ?? Math.round(performance.now() - t0),
      detail: out.detail ?? (out.ok ? 'pass' : 'fail'),
    };
    probes.push(rec);
    return rec;
  };

  if ((await runProbe(badSha, 'confirm-bad')).ok) {
    return { status: 'flake', goodSha, badSha, batchCommits, culpritSha: null, culpritIndex: null, maxExpectedProbes, probeCount: probes.length, probes };
  }
  if (!(await runProbe(goodSha, 'confirm-good')).ok) {
    return {
      status: 'baseline-red', goodSha, badSha, batchCommits,
      culpritSha: null, culpritIndex: null, maxExpectedProbes,
      probeCount: probes.length, probes,
    };
  }

  const search = async (lo: number, hi: number): Promise<number> => {
    if (lo >= hi) return lo;
    const mid = Math.floor((lo + hi) / 2);
    const sha = batchCommits[mid];
    if (sha === undefined) return hi;
    const rec = await runProbe(sha, 'bisect');
    return rec.ok ? search(mid + 1, hi) : search(lo, mid);
  };

  const idx = await search(0, batchCommits.length - 1);
  return {
    status: 'isolated', goodSha, badSha, batchCommits,
    culpritSha: batchCommits[idx] ?? badSha, culpritIndex: idx + 1,
    maxExpectedProbes, probeCount: probes.length, probes,
  };
}

/** Create a verified surgical `git revert --no-edit <culpritSha>` on a clean branch worktree off `badSha`. */
export async function createSurgicalRevert(
  repoDir: string,
  badRef: string,
  culpritRef: string,
  probeFn: BisectProbeFn,
  options: SurgicalRevertOptions = {},
): Promise<SurgicalRevertResult> {
  const t0 = performance.now();
  const badSha = resolveCommitSha(repoDir, badRef);
  const culpritSha = resolveCommitSha(repoDir, culpritRef);
  if (!isAncestorCommit(repoDir, culpritSha, badSha)) throw new Error(`revert: culpritSha ${culpritSha} is not an ancestor of badSha ${badSha}`);
  const revertBranch = options.revertBranch ?? `ci/revert-${culpritSha.slice(0, 12)}`;
  if (!BRANCH_RE.test(revertBranch)) throw new Error(`revert: invalid revertBranch ${revertBranch}`);
  const currentBranch = runGit(repoDir, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout.trim();
  if (currentBranch !== '' && currentBranch === revertBranch) throw new Error(`revert: refuses to mutate caller branch ${currentBranch}`);

  const authorName = options.authorName ?? 'SISO CI Bisector';
  const authorEmail = options.authorEmail ?? 'ci-bisect@localhost.invalid';
  const isMerge = gitOrThrow(repoDir, ['rev-list', '--parents', '-n', '1', culpritSha]).trim().split(/\s+/).length > 2;
  const wtDir = mkdtempSync(join(options.worktreeParentDir ?? tmpdir(), 'siso-ci-revert-'));
  let dropBranch = false;

  try {
    gitOrThrow(repoDir, ['worktree', 'add', '-B', revertBranch, wtDir, badSha]);
    const rev = runGit(wtDir, [
      '-c', `user.name=${authorName}`, '-c', `user.email=${authorEmail}`, '-c', 'commit.gpgsign=false',
      'revert', '--no-edit', ...(isMerge ? ['-m', '1'] : []), culpritSha,
    ]);
    if (rev.status !== 0) {
      runGit(wtDir, ['revert', '--abort']);
      dropBranch = true;
      return {
        ok: false, status: 'revert-conflict', badSha, culpritSha, revertSha: null, revertBranch: null,
        detail: (rev.stderr || rev.stdout).trim() || 'git revert conflict', durationMs: Math.round(performance.now() - t0),
      };
    }
    const revertSha = resolveCommitSha(wtDir, 'HEAD');
    linkWorktreeDeps(repoDir, wtDir);
    const verify = await probeFn({ sha: revertSha, worktreeDir: wtDir, probeIndex: 1, phase: 'verify-revert' });
    const durationMs = Math.round(performance.now() - t0);
    if (!verify.ok) {
      return {
        ok: false, status: 'revert-still-red', badSha, culpritSha, revertSha,
        revertBranch, detail: verify.detail ?? 'reverted tree still fails checks', durationMs,
      };
    }
    return {
      ok: true, status: 'reverted-green', badSha, culpritSha, revertSha,
      revertBranch, detail: verify.detail ?? 'surgical revert verified green', durationMs,
    };
  } finally {
    runGit(repoDir, ['worktree', 'remove', '--force', wtDir]);
    rmSync(wtDir, { recursive: true, force: true });
    if (dropBranch) runGit(repoDir, ['branch', '-D', revertBranch]);
  }
}
