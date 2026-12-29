// Optional native host adapter. A missing helper or a malformed reply is an error.
import { spawnSync } from 'node:child_process';
import { isRecord, parseJson } from '../contract/contract.api.ts';

/** A repo path that is safe to write under a destination: relative, no '.', '..' or '.git' segments, no NUL. */
export const safeRepoPath = (p: string): boolean =>
  p !== '' && !p.startsWith('/') && !p.includes('\0') && !p.includes('\\')
  && p.split('/').every((s) => s !== '' && s !== '.' && s !== '..' && s.toLowerCase() !== '.git');

export interface HashInputsOptions {
  readonly paths?: readonly string[];
  readonly cache?: string;
  readonly gitFast?: boolean;
  readonly bin?: string;
}

export interface InputDigest {
  readonly digest: string;
  readonly file_count: number;
  readonly total_bytes: number;
  readonly cache_hits: number;
  readonly cache_misses: number;
  readonly racy_rehashes: number;
  readonly elapsed_ms: number;
}

function run(bin: string | undefined, args: string[], input = ''): Buffer {
  const result = spawnSync(bin ?? process.env['SISO_GIT_GUARD_BIN'] ?? 'siso-git-guard', args,
    { input, maxBuffer: 1024 ** 3, timeout: 300_000, env: { ...process.env, TZ: 'UTC' } });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`siso-git-guard exit ${String(result.status)} ${result.stderr.toString().trim()}`);
  return result.stdout;
}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('invalid native counter');
  return value;
}

/** Hash the selected tree relative to root. By default Git supplies tracked and non-ignored untracked names. */
export function hashInputs(root: string, options: HashInputsOptions = {}): InputDigest {
  const args = ['hash-inputs', '--root', root];
  if (options.cache !== undefined) args.push('--cache', options.cache);
  if (options.gitFast) args.push('--git-fast');
  if (options.paths !== undefined) {
    if (options.paths.length === 0 || !options.paths.every(safeRepoPath)) throw new Error('unsafe repository path');
    args.push('--paths0');
  }
  const result = parseJson(run(options.bin, args, options.paths?.join('\0')).toString('utf8'));
  if (!isRecord(result) || typeof result['digest'] !== 'string' || !/^[0-9a-f]{64}$/u.test(result['digest'])) {
    throw new Error('invalid native digest');
  }
  const value = {
    digest: result['digest'], file_count: count(result['file_count']), total_bytes: count(result['total_bytes']),
    cache_hits: count(result['cache_hits']), cache_misses: count(result['cache_misses']),
    racy_rehashes: count(result['racy_rehashes']), elapsed_ms: count(result['elapsed_ms']),
  };
  if (value.cache_hits + value.cache_misses !== value.file_count || value.racy_rehashes > value.cache_misses) {
    throw new Error('inconsistent native counters');
  }
  return value;
}

export type GitQuery =
  | { readonly op: 'ls-tree'; readonly rev?: string }
  | { readonly op: 'diff-names'; readonly revisions?: readonly string[] }
  | { readonly op: 'cat-batch'; readonly objects: readonly string[] };

/** Returns Git's raw -z records or --batch frames. Batch keys are full IDs or rev:path. */
export function gitGuard(root: string, query: GitQuery, bin?: string): Buffer {
  const args = ['git-guard', '--root', root, query.op];
  if (query.op === 'cat-batch') {
    if (query.objects.some((s) => /[\r\n\0]/u.test(s) || s === '')) throw new Error('invalid batch key');
    return run(bin, args, query.objects.map((s) => `${s}\n`).join(''));
  }
  if (query.op === 'ls-tree' && query.rev !== undefined) args.push(query.rev);
  if (query.op === 'diff-names') args.push(...query.revisions ?? []);
  return run(bin, args);
}

/** Destination must be new. File contents and permissions can be changed independently. */
export function cloneFixture(src: string, dst: string, bin?: string): void {
  run(bin, ['clone-fixture', src, dst]);
}
