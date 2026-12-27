// Concurrent-safe Git fetch with transient ref-lock retry and isolated per-call temp refs.
// Avoids shared FETCH_HEAD mutations and refs/remotes/* collisions during parallel fetches.
import { spawnSync } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';

export interface GitCommandResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
}

export type GitRunner = (repoDir: string, args: readonly string[]) => GitCommandResult;

export interface FetchOptions {
  readonly backoffMs?: readonly number[];
  readonly jitterMs?: number;
  readonly wait?: (ms: number) => void;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly runner?: GitRunner;
  readonly tempRefPrefix?: string;
}

export interface FetchRefSafeOptions<T = undefined> extends FetchOptions {
  readonly withRef?: (tempRef: string, sha: string) => T;
}

const DEFAULT_BACKOFF_MS: readonly number[] = [50, 120, 250, 500];
const DEFAULT_JITTER_MS = 31;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_TEMP_REF_PREFIX = 'refs/tmp-fetch';
const SHA_RE = /^[0-9a-f]{40}$/;

// Only transient contention from a competing Git writer clears on retry. Permission, missing-ref,
// auth, network, and directory/file ref-collision errors fail immediately.
const REF_MOVED = /cannot lock ref '[^']+': (?:is at \S+ but expected \S+|reference already exists)/i;
const LOCK_HELD = /unable to create '[^']*\.lock': file exists|lock file [^\n]*already exists|another git process seems to be running/i;

let tempRefCounter = 0;

function pauseSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isTransientLockFailure(stderr: string): boolean {
  return REF_MOVED.test(stderr) || LOCK_HELD.test(stderr);
}

function assertSafeRemote(remote: string): void {
  if (remote.length === 0 || remote.startsWith('-') || /[\0\r\n]/.test(remote)) {
    throw new Error(`invalid git remote: ${remote}`);
  }
}

function assertSafeRefspec(refspec: string): void {
  if (refspec.length === 0 || refspec.startsWith('-') || /[\0\r\n\s]/.test(refspec)) {
    throw new Error(`invalid git refspec: ${refspec}`);
  }
}

function normalizeSourceRef(refspec: string): string {
  const src = refspec.startsWith('+') ? refspec.slice(1) : refspec;
  if (
    src.length === 0
    || src.startsWith('-')
    || src.includes(':')
    || src.includes('..')
    || src.includes('@{')
    || !/^[^\s^~?*[\]\\]+$/.test(src)
  ) {
    throw new Error(`invalid git source ref: ${refspec}`);
  }
  return src;
}

function normalizeTempPrefix(prefix: string): string {
  const trimmed = prefix.replace(/\/+$/, '');
  if (!/^refs\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(trimmed)) {
    throw new Error(`invalid temp ref prefix: ${prefix}`);
  }
  return trimmed;
}

function defaultRunner(timeoutMs: number, env?: NodeJS.ProcessEnv): GitRunner {
  const runEnv = env ?? { ...process.env, TZ: 'UTC' };
  return (repoDir, args) => {
    const r = spawnSync('git', ['-C', repoDir, ...args], {
      encoding: 'utf8',
      timeout: timeoutMs,
      env: runEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return {
      status: r.status,
      stdout: r.stdout ?? '',
      stderr: r.stderr ?? '',
      ...(r.error ? { error: r.error } : {}),
    };
  };
}

function runGitWithLockRetry(repoDir: string, args: readonly string[], opts?: FetchOptions): string {
  const run = opts?.runner ?? defaultRunner(opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS, opts?.env);
  const backoff = opts?.backoffMs ?? DEFAULT_BACKOFF_MS;
  const jitter = opts?.jitterMs ?? DEFAULT_JITTER_MS;
  const waitFn = opts?.wait ?? ((ms: number): void => {
    pauseSync(ms + (jitter > 0 ? randomInt(0, jitter + 1) : 0));
  });
  let res = run(repoDir, args);
  for (const ms of backoff) {
    if (res.error || res.status === 0 || !isTransientLockFailure(res.stderr)) break;
    waitFn(ms);
    res = run(repoDir, args);
  }
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const detail = res.stderr.trim() || 'unknown git error';
    throw new Error(`git ${args[0] ?? 'command'} failed (${String(res.status)}): ${detail}`);
  }
  return res.stdout.trim();
}

/**
 * Fetch an explicit refspec with bounded jittered retry on transient Git ref-lock contention.
 * Never writes FETCH_HEAD and never applies implicit remote refmaps.
 */
export function fetchWithLockRetry(
  repoDir: string,
  remote: string,
  refspec: string,
  opts?: FetchOptions,
): void {
  assertSafeRemote(remote);
  assertSafeRefspec(refspec);
  runGitWithLockRetry(
    repoDir,
    ['fetch', '--no-tags', '--quiet', '--no-write-fetch-head', '--refmap=', remote, refspec],
    opts,
  );
}

/**
 * Fetch a remote source ref into an isolated per-call temp ref (`refs/tmp-fetch/<pid>-<counter>-<uuid>`),
 * resolve its commit SHA, optionally run `opts.withRef(tempRef, sha)` while pinned, and clean up in `finally`.
 */
export function fetchRefSafe(
  repoDir: string,
  remote: string,
  refspec: string,
  opts?: FetchRefSafeOptions<undefined>,
): string;
export function fetchRefSafe<T>(
  repoDir: string,
  remote: string,
  refspec: string,
  opts: FetchRefSafeOptions<T> & { readonly withRef: (tempRef: string, sha: string) => T },
): T;
export function fetchRefSafe<T>(
  repoDir: string,
  remote: string,
  refspec: string,
  opts?: FetchRefSafeOptions<T>,
): string | T {
  assertSafeRemote(remote);
  const src = normalizeSourceRef(refspec);
  const prefix = normalizeTempPrefix(opts?.tempRefPrefix ?? DEFAULT_TEMP_REF_PREFIX);
  const tempRef = `${prefix}/${process.pid}-${++tempRefCounter}-${randomUUID()}`;
  let tempCreated = false;
  try {
    fetchWithLockRetry(repoDir, remote, `+${src}:${tempRef}`, opts);
    tempCreated = true;
    const sha = runGitWithLockRetry(repoDir, ['rev-parse', '--verify', '--quiet', `${tempRef}^{commit}`], opts);
    if (!SHA_RE.test(sha)) {
      throw new Error(`git rev-parse returned invalid commit SHA for ${tempRef}: ${sha}`);
    }
    return opts?.withRef ? opts.withRef(tempRef, sha) : sha;
  } finally {
    if (tempCreated) runGitWithLockRetry(repoDir, ['update-ref', '-d', tempRef], opts);
  }
}
