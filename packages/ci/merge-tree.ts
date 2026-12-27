// In-memory speculative git merge-tree verification + freshness fence.
// Verifies the exact merged tree of (base + head) without touching the caller's checkout or worktree.
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, fstatSync, openSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { fetchRefSafe } from './git-fetch.ts';

export const SHA_RE = /^[0-9a-f]{40}$/;

export interface MergePair {
  readonly repo: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly baseRef?: string;
  readonly headRef?: string;
  readonly verifyRemote?: boolean;
  readonly fetchRemote?: boolean;
  readonly remote?: string;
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
    env: { PATH: process.env['PATH'], GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', TZ: 'UTC' },
  });
  // Transport diagnostics can include the configured remote URL. Keep it out of receipts.
  if (args[0] === 'ls-remote' && r.status !== 0) throw new Error(`git ls-remote failed for ${args[2] ?? 'origin'}`);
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
  const remoteName = pair.remote ?? 'origin';
  const remotePrefix = `refs/remotes/${remoteName}/`;
  const baseRef = pair.baseRef ?? (tip(pair.repo, `${remotePrefix}main`) ? `${remotePrefix}main` : 'refs/heads/main');
  const headRef = pair.headRef ?? 'HEAD';
  if (!pair.verifyRemote && !pair.fetchRemote) return { ...pair, baseRef, headRef };
  const remote = (ref: string): string => (ref === 'HEAD'
    ? runGit(pair.repo, ['symbolic-ref', '--quiet', 'HEAD'], [0, 1]).stdout.trim()
    : (ref.startsWith(remotePrefix) ? `refs/heads/${ref.slice(remotePrefix.length)}` : ref));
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
  const remoteName = pinned.remote ?? 'origin';
  if (!/^[A-Za-z0-9_.-]+$/.test(remoteName)) throw new Error('invalid remote name');
  const { expectedBaseRef: base, expectedHeadRef: head } = pinned;
  if (!base || !head || ![base, head].every((ref) => /^refs\/[\w./-]+$/.test(ref))) {
    throw new Error('expected full remote base and head refs');
  }
  const lines = runGit(pair.repo, ['ls-remote', '--refs', remoteName, base, head]).stdout.split('\n');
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
  if (pair.fetchRemote) {
    const remoteName = pair.remote ?? 'origin';
    const { expectedBaseRef: baseSrc, expectedHeadRef: headSrc } = pair;
    if (!baseSrc || !headSrc || ![baseSrc, headSrc].every((ref) => /^refs\/[\w./-]+$/.test(ref))) {
      throw new Error('expected full remote base and head refs');
    }
    return fetchRefSafe(pair.repo, remoteName, baseSrc, {
      withRef: (baseTmpRef) => fetchRefSafe(pair.repo, remoteName, headSrc, {
        withRef: (headTmpRef) => mergeTree({
          ...pair,
          fetchRemote: false,
          baseRef: baseTmpRef,
          headRef: headTmpRef,
        }),
      }),
    });
  }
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

const NS_PER_SEC = 1_000_000_000n;
const MAX_SETTLE_ATTEMPTS = 25;
const SETTLE_DEADLINE_MS = 2_000;
const SLEEP_WORD = new Int32Array(new SharedArrayBuffer(4));

/**
 * Advance `.git/index` mtime strictly past the filesystem-clock second in which files were checked out,
 * eliminating racy-git full-repo re-hashing while keeping subsequent same-second edits detectable.
 */
function settleIndex(dir: string): void {
  const idxPath = join(dir, '.git', 'index');
  if (!existsSync(idxPath)) return;
  const idxSec = statSync(idxPath, { bigint: true }).mtimeNs / NS_PER_SEC;
  const probePath = join(dir, '.git', '.index-settle-probe');
  const deadline = Date.now() + SETTLE_DEADLINE_MS;
  try {
    for (let attempt = 0; attempt < MAX_SETTLE_ATTEMPTS; attempt++) {
      const waitMs = Number((idxSec + 1n) * 1_000n - BigInt(Date.now())) + 2;
      if (waitMs > SETTLE_DEADLINE_MS) return;
      if (waitMs > 0) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return;
        Atomics.wait(SLEEP_WORD, 0, 0, Math.min(waitMs, remaining));
      }
      const fd = openSync(probePath, 'w');
      let probeSec: bigint;
      try {
        writeSync(fd, 'x');
        probeSec = fstatSync(fd, { bigint: true }).mtimeNs / NS_PER_SEC;
      } finally {
        closeSync(fd);
      }
      if (probeSec > idxSec) {
        const sec = Number(probeSec);
        utimesSync(idxPath, sec, sec);
        return;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      Atomics.wait(SLEEP_WORD, 0, 0, Math.min(50, remaining));
    }
  } finally {
    rmSync(probePath, { force: true });
  }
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
  runGit(dir, ['-c', 'checkout.workers=0', 'read-tree', '--reset', '-u', tree]);
  if (runGit(dir, ['write-tree']).stdout.trim() !== tree) throw new Error('materialized tree mismatch');
  settleIndex(dir);
}
