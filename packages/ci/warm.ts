// Per-device warm cache controller for any-device CI (macOS & Linux).
// Keeps trunk-only writable typecheck buildinfo (E1: PR runs read-only) and manages persistent service-pool lifecycles.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { isRecord, parseJson, sha256 } from '../contract/contract.api.ts';
import type { MergePair } from './merge-tree.ts';

export interface WarmPoolHandle {
  readonly sock: string;
  readonly close: () => Promise<boolean>;
}

export interface LivePool {
  readonly socket: string;
  readonly snapshotKey: string;
  readonly pid: number;
}

export type PoolDecision =
  | { readonly reuse: LivePool }
  | { readonly start: 'cold' | 'stale' }
  | { readonly private: string };

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  delete env['GIT_COMMON_DIR'];
  delete env['GIT_INDEX_FILE'];
  env['GIT_OPTIONAL_LOCKS'] = '0';
  return env;
}

/** Resolve the cache identity for `repo`: its git common dir (shared across sibling worktrees), else its realpath. */
function warmIdentity(repo: string): string {
  const real = realpathSync(repo);
  const r = spawnSync('git', ['--no-optional-locks', '-C', real, 'rev-parse', '--git-common-dir'], {
    encoding: 'utf8',
    env: cleanGitEnv(),
    timeout: 10_000,
  });
  const raw = r.status === 0 ? r.stdout.trim() : '';
  if (raw === '') return real;
  const common = isAbsolute(raw) ? raw : resolve(real, raw);
  try {
    return realpathSync(common);
  } catch {
    return real;
  }
}

/** This repo's warm cache directory, keyed by its git common dir SHA-256 (falling back to realpath outside git). */
export function warmDir(repo: string, cacheRoot: string = join(homedir(), '.cache')): string {
  return join(cacheRoot, 'siso-ci', 'warm', sha256(warmIdentity(repo)));
}

/** Compiler warm cache env for `pair`: PRs read trunk buildinfo without polluting it (E1). */
export function warmTypecheckEnv(
  pair: Pick<MergePair, 'baseSha' | 'headSha'>,
  warm: string,
  envPrefix = 'SISO',
): Readonly<Record<string, string>> {
  const write = pair.headSha === pair.baseSha ? '1' : '0';
  return {
    [`${envPrefix}_TSBUILDINFO_DIR`]: join(warm, 'ts'),
    [`${envPrefix}_TSBUILDINFO_WRITE`]: write,
    NODE_COMPILE_CACHE: join(warm, 'node-compile-cache'),
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Read pool.json in `registry` when its process is alive and its Unix socket exists; otherwise null. */
export function livePool(registry: string, alive: (pid: number) => boolean = isPidAlive): LivePool | null {
  const file = join(registry, 'pool.json');
  if (!existsSync(file)) return null;
  let doc: unknown;
  try {
    doc = parseJson(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!isRecord(doc)) return null;
  const socket = doc['socket'], key = doc['snapshotKey'], pid = doc['pid'];
  if (typeof socket !== 'string' || typeof key !== 'string' || typeof pid !== 'number' || !alive(pid) || !existsSync(socket)) {
    return null;
  }
  return { socket, snapshotKey: key, pid };
}

/** Query active lease count on a JSON-lines pool socket, or null on timeout/error. */
export function queryPoolLeases(socket: string, timeoutMs = 2000): Promise<number | null> {
  return new Promise((done) => {
    const conn = createConnection(socket);
    const timer = setTimeout(() => { conn.destroy(); done(null); }, timeoutMs);
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('connect', () => { conn.write(`${JSON.stringify({ id: 1, op: 'status' })}\n`); });
    conn.on('data', (chunk: string) => {
      buf += chunk;
      if (!buf.includes('\n')) return;
      clearTimeout(timer);
      conn.destroy();
      let leases: unknown = null;
      try {
        const line = buf.split('\n')[0] ?? '';
        const parsed = parseJson(line);
        const status = isRecord(parsed) ? parsed['status'] : null;
        leases = isRecord(status) ? status['leases'] : null;
      } catch {
        leases = null;
      }
      done(typeof leases === 'number' ? leases : null);
    });
    conn.on('error', () => { clearTimeout(timer); done(null); });
  });
}

/** Idempotent close wrapper so multiple cleanup paths close a pool handle at most once. */
export function closeOnce(pool: WarmPoolHandle | null): WarmPoolHandle | null {
  if (pool === null) return null;
  let closing: Promise<boolean> | null = null;
  return { sock: pool.sock, close: () => (closing ??= pool.close()) };
}

/** Pure pool reuse policy: reuse matching schema, replace stale idle pool, isolate when another run holds a lease. */
export function decidePool(live: LivePool | null, key: string | null, leases: number | null): PoolDecision {
  if (key === null) return { private: 'tree produced no service snapshot key' };
  if (live === null) return { start: 'cold' };
  if (live.snapshotKey === key) return { reuse: live };
  if (leases === 0) return { start: 'stale' };
  return { private: `warm pool serves another schema and ${leases === null ? 'did not answer' : `holds ${leases} lease(s)`}` };
}
