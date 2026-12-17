// In-memory speculative git merge-tree verification + freshness fence.
// Verifies the exact merged tree of (base + head) without touching the caller's checkout or worktree.
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const SHA_RE = /^[0-9a-f]{40}$/;

export interface MergePair {
  readonly repo: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly baseRef?: string;
  readonly headRef?: string;
  readonly verifyRemote?: boolean;
  readonly expectedBaseRef?: string;
  readonly expectedHeadRef?: string;
}

export interface MergeTreeResult {
  readonly clean: boolean;
  readonly tree: string;
  readonly conflicts: readonly string[];
  readonly files: readonly string[];
}

function runGit(
  repo: string, args: readonly string[], allowed: readonly number[] = [0],
): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  const r = spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30_000,
    env: { PATH: process.env['PATH'], GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', TZ: 'UTC' },
  });
  // Transport diagnostics can include the configured remote URL. Keep it out of receipts.
  if (args[0] === 'ls-remote' && r.status !== 0) throw new Error('git ls-remote failed for origin');
  if (r.error) throw r.error;
  if (r.status === null || !allowed.includes(r.status)) throw new Error(`git ${args[0] ?? ''}: ${r.stderr.trim() || String(r.signal)}`);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function tip(repo: string, ref: string): string {
  if (ref !== 'HEAD' && !/^refs\/[\w./-]+$/.test(ref)) throw new Error('expected HEAD or a full Git ref');
  return runGit(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], [0, 1]).stdout.trim();
}

/** Pin ref names explicitly so losing origin/main during execution never silently switches to local main. */
export function pinMergePair(pair: MergePair): MergePair {
  const baseRef = pair.baseRef ?? (tip(pair.repo, 'refs/remotes/origin/main') ? 'refs/remotes/origin/main' : 'refs/heads/main');
  const headRef = pair.headRef ?? 'HEAD';
  if (!pair.verifyRemote) return { ...pair, baseRef, headRef };
  const remote = (ref: string): string => (ref === 'HEAD'
    ? runGit(pair.repo, ['symbolic-ref', '--quiet', 'HEAD'], [0, 1]).stdout.trim()
    : ref.replace(/^refs\/remotes\/origin\//, 'refs/heads/'));
  return {
    ...pair,
    baseRef,
    headRef,
    expectedBaseRef: pair.expectedBaseRef ?? remote(baseRef),
    expectedHeadRef: pair.expectedHeadRef ?? remote(headRef),
  };
}

export function assertLocalFresh(pair: MergePair): void {
  const { repo, baseSha, headSha, baseRef, headRef } = pinMergePair(pair);
  if (!SHA_RE.test(baseSha) || !SHA_RE.test(headSha)) throw new Error('expected full base and head commit SHAs');
  if (!baseRef || tip(repo, baseRef) !== baseSha) throw new Error('stale base SHA');
  if (!headRef || tip(repo, headRef) !== headSha) throw new Error('stale head SHA');
}

export function assertFresh(pair: MergePair): void {
  const pinned = pinMergePair(pair);
  assertLocalFresh(pinned);
  if (!pinned.verifyRemote) return;
  const { expectedBaseRef: base, expectedHeadRef: head } = pinned;
  if (!base || !head || ![base, head].every((ref) => /^refs\/[\w./-]+$/.test(ref))) {
    throw new Error('expected full remote base and head refs');
  }
  const lines = runGit(pair.repo, ['ls-remote', '--refs', 'origin', base, head]).stdout.split('\n');
  if (!lines.includes(`${pair.baseSha}\t${base}`)) throw new Error('stale remote base SHA');
  if (!lines.includes(`${pair.headSha}\t${head}`)) throw new Error('stale remote head SHA');
}

export function listFilesAt(repo: string, baseSha: string, prefix: string): string[] {
  if (!SHA_RE.test(baseSha)) throw new Error('invalid trunk SHA');
  return runGit(repo, ['ls-tree', '-r', '-z', '--name-only', baseSha, '--', prefix]).stdout.split('\0').filter(Boolean);
}

/** Compute the exact speculative merge tree of baseSha + headSha in memory without mutating any checkout. */
export function mergeTree(input: MergePair): MergeTreeResult {
  const pair = pinMergePair(input);
  assertFresh(pair);
  const { repo, baseSha, headSha } = pair;
  const result = runGit(repo, ['merge-tree', '--write-tree', '--name-only', '-z', '--no-messages', baseSha, headSha], [0, 1]);
  const [tree = '', ...paths] = result.stdout.split('\0');
  if (!SHA_RE.test(tree)) throw new Error('invalid merge tree');
  const clean = result.status === 0;
  const conflicts = [...new Set(paths.filter(Boolean))].toSorted();
  const diff = clean ? [baseSha, tree] : [`${baseSha}...${headSha}`];
  const files = runGit(repo, ['diff', '--name-only', '--no-renames', '-z', ...diff, '--']).stdout.split('\0').filter(Boolean);
  assertLocalFresh(pair);
  return { clean, tree, conflicts, files };
}

/** Materialize a verified merge tree into an isolated disposable directory via Git object alternates. */
export function materializeMergeTree(pair: MergePair, tree: string, dir: string): void {
  if (!SHA_RE.test(tree)) throw new Error('invalid tree SHA');
  const objects = runGit(pair.repo, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']).stdout.trimEnd();
  runGit(dir, ['init', '--quiet', '--template=']);
  writeFileSync(join(dir, '.git/objects/info/alternates'), `${objects}\n`);
  const parents = [...new Set([pair.baseSha, pair.headSha])].flatMap((id) => ['-p', id]);
  const commit = runGit(dir, ['-c', 'user.name=siso-ci', '-c', 'user.email=ci@localhost.invalid',
    'commit-tree', tree, ...parents, '-m', 'speculative merge']).stdout.trim();
  runGit(dir, ['update-ref', 'HEAD', commit]);
  runGit(dir, ['read-tree', '--reset', '-u', tree]);
  if (runGit(dir, ['write-tree']).stdout.trim() !== tree) throw new Error('materialized tree mismatch');
}
