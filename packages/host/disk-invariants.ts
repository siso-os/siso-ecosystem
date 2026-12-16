// Portable fail-closed cleanup invariants, harvested from siso-disk-os (INVARIANTS.md, policy.py, mutator.py, ephemeral.py,
// scanner.py). A cleanup is two steps: `planCleanup` walks each candidate without following a single symlink and writes a
// dry-run receipt with exact reclaimable bytes; `executeCleanup` deletes only what that receipt allowed, and only after a
// fresh re-plan hashes to the same receipt id. Anything that cannot be proved safe is refused, never guessed.
// Zero runtime dependencies: node:fs, node:path, node:crypto and the system `git` (read-only, no optional locks).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseJson } from '../contract/contract.api.ts';

export type InvariantId = 'INV-01' | 'INV-02' | 'INV-03' | 'INV-04' | 'INV-05' | 'INV-06' | 'INV-07' | 'INV-08' | 'INV-09';

/** The portable reading of each siso-disk-os invariant; the source invariant is named in brackets. */
export const INVARIANTS: Readonly<Record<InvariantId, string>> = {
  'INV-01': 'Protected roots win: the root itself, a declared protected path, an ancestor of one, or a sacred segment is never deleted [INV-01].',
  'INV-02': 'Ignored secrets and databases block removal: .env*, .npmrc, .netrc, *.db, *.sqlite*, *.pem, *.key and kin refuse [INV-02].',
  'INV-03': 'Tracked and unsaved work blocks removal: a candidate holding tracked files or a dirty git worktree refuses [INV-03, INV-15].',
  'INV-04': 'Exact byte accounting: allocated bytes come from st_blocks, a hard link shared outside the candidate is pinned, not reclaimable [INV-04].',
  'INV-05': 'Live owners block removal: a lease, an active lock/WAL/pid file, or a write newer than the min-age window refuses [INV-05, INV-10, INV-15].',
  'INV-06': 'Tenant isolation: with tenants declared, a candidate must sit inside exactly one tenant and never contain a tenant root [INV-06].',
  'INV-07': 'Off-host copy first: a git repo with commits but no remote, unpushed commits, or a stash refuses [INV-07, INV-15].',
  'INV-08': 'Honest observability: a truncated or unreadable walk refuses; execution needs an untampered dry-run receipt that re-plans '
    + 'to the same id [INV-08].',
  'INV-09': 'Anchored walks: no symlinked target or parent, no escape outside the root, no crossing into another device or mount [INV-09].',
};

export interface CleanupPolicy {
  /** Absolute. Every candidate must resolve beneath it. */
  readonly root: string;
  /** Relative to root (or absolute beneath it). Never deleted, and never deleted as part of an ancestor. */
  readonly protectedPaths: readonly string[];
  /** Paths a live owner holds: an IDE thread, an agent, a shell, a watcher. */
  readonly leasedPaths: readonly string[];
  /** Relative tenant roots. Empty means one tenant. */
  readonly tenantRoots: readonly string[];
  /** A candidate with any write newer than this (outside dependency/build dirs) is still somebody's work. */
  readonly minAgeMs: number;
  /** Walk budget per candidate. Hitting it refuses the candidate: a partial walk proves nothing. */
  readonly maxEntries: number;
}

export interface Refusal {
  readonly invariant: InvariantId;
  readonly code: string;
  /** Relative to the root, '/' separated. */
  readonly at: string;
  readonly detail: string;
}

export interface CandidateVerdict {
  readonly target: string;
  readonly allowed: boolean;
  readonly refusals: readonly Refusal[];
  readonly entries: number;
  readonly apparentBytes: number;
  readonly allocatedBytes: number;
  /** Allocated bytes held by hard links outside the candidate: deleting it frees none of them. */
  readonly pinnedBytes: number;
  readonly fingerprint: string;
}

export interface DryRunReceipt {
  readonly schema: 'siso.disk-cleanup-dry-run/1';
  readonly mode: 'dry-run';
  readonly rootId: string;
  readonly policyId: string;
  readonly candidates: readonly CandidateVerdict[];
  readonly allowedCount: number;
  readonly refusedCount: number;
  readonly reclaimableApparentBytes: number;
  readonly reclaimableAllocatedBytes: number;
  readonly id: string;
}

export interface ExecutionReceipt {
  readonly schema: 'siso.disk-cleanup-executed/1';
  readonly planId: string;
  readonly deleted: readonly string[];
  readonly skippedRefused: readonly string[];
  readonly failed: readonly { readonly target: string; readonly code: string }[];
  readonly freedAllocatedBytes: number;
}

export class DiskInvariantError extends Error {
  override readonly name = 'DiskInvariantError';
  readonly invariant: InvariantId;
  readonly code: string;
  constructor(invariant: InvariantId, code: string, message: string) {
    super(`${invariant} ${code}: ${message}`);
    this.invariant = invariant;
    this.code = code;
  }
}

export interface GitResult {
  readonly ok: boolean;
  readonly out: string;
}
export type GitRunner = (repo: string, args: readonly string[]) => GitResult;

export interface PlanOptions {
  readonly now?: number;
  readonly git?: GitRunner;
}

const SACRED_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.credentials']);
const SENSITIVE_NAMES = new Set(['.env', '.envrc', '.dev.vars', '.npmrc', '.netrc']);
const SENSITIVE_SUFFIXES = ['.sqlite', '.sqlite3', '.db', '.duckdb', '.pem', '.key', '.p12', '.jks', '.kdbx', '.tfstate'];
const TEMPLATE_SUFFIXES = ['.example', '.sample', '.template', '.schema'];
const LOCK_NAMES = new Set(['index.lock', 'LOCK', '.siso-lease', 'lockfile']);
const LOCK_SUFFIXES = ['.pid', '-wal', '-shm', '-journal', '.lck', '.lock'];
/** Manifest lockfiles pin dependencies; they are not held by a live process. */
const MANIFEST_LOCKS = new Set(['yarn.lock', 'Cargo.lock', 'Gemfile.lock', 'poetry.lock', 'composer.lock', 'flake.lock', 'bun.lock', 'uv.lock',
  'Pipfile.lock', 'Podfile.lock', 'mix.lock', 'pubspec.lock', 'package.resolved.lock']);
/** Dirs whose mtimes reflect installs and builds, not a person's or an agent's work. */
const BULK_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'target', '.turbo', '.pnpm-store', '.venv', 'build', '.cache', '__pycache__']);

export function isSensitiveFile(name: string): boolean {
  const low = name.toLowerCase();
  if (TEMPLATE_SUFFIXES.some((s) => low.endsWith(s))) return false;
  if (SENSITIVE_NAMES.has(low) || low.startsWith('.env.') || low.startsWith('.dev.vars.')) return true;
  return SENSITIVE_SUFFIXES.some((s) => low.endsWith(s));
}

export function isActiveLock(name: string): boolean {
  if (MANIFEST_LOCKS.has(name)) return false;
  return LOCK_NAMES.has(name) || LOCK_SUFFIXES.some((s) => name.endsWith(s));
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const toPosix = (rel: string): string => rel.split(sep).join('/');
const within = (child: string, parent: string): boolean => child === parent || child.startsWith(parent + sep);

/** Read-only git: no optional locks (never rewrites the index), no prompts, no hooks run by status or log. */
export const systemGit: GitRunner = (repo, args) => {
  try {
    const out = execFileSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    });
    return { ok: true, out };
  } catch {
    return { ok: false, out: '' };
  }
};

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

interface Resolved {
  readonly realRoot: string;
  readonly rootDev: number;
  readonly protectedAbs: readonly string[];
  readonly leasedAbs: readonly string[];
  readonly tenantAbs: readonly string[];
}

function resolvePolicy(policy: CleanupPolicy): Resolved {
  if (!isAbsolute(policy.root)) throw new DiskInvariantError('INV-09', 'ROOT_NOT_ABSOLUTE', 'policy.root must be absolute');
  if (!Number.isSafeInteger(policy.minAgeMs) || policy.minAgeMs < 0) throw new DiskInvariantError('INV-05', 'BAD_MIN_AGE', 'minAgeMs >= 0');
  if (!Number.isSafeInteger(policy.maxEntries) || policy.maxEntries < 1) throw new DiskInvariantError('INV-08', 'BAD_BUDGET', 'maxEntries >= 1');
  const rootStat = lstatOrNull(policy.root);
  if (rootStat === null || !rootStat.isDirectory()) throw new DiskInvariantError('INV-09', 'ROOT_NOT_DIRECTORY', 'policy.root must be a real directory');
  const realRoot = realpathSync(policy.root);
  const anchor = (p: string): string => resolve(realRoot, isAbsolute(p) ? relative(policy.root, p) : p);
  return {
    realRoot,
    rootDev: rootStat.dev,
    protectedAbs: policy.protectedPaths.map(anchor),
    leasedAbs: policy.leasedPaths.map(anchor),
    tenantAbs: policy.tenantRoots.map(anchor),
  };
}

interface Walk {
  entries: number;
  apparent: number;
  allocated: number;
  pinned: number;
  newestWorkMs: number;
  readonly lines: string[];
  readonly repos: string[];
  readonly refusals: Refusal[];
}

function refuse(walk: Walk, invariant: InvariantId, code: string, at: string, detail: string): void {
  if (!walk.refusals.some((r) => r.code === code && r.at === at)) walk.refusals.push({ invariant, code, at, detail });
}

function readdirOrNull(dir: string): string[] | null {
  try {
    return readdirSync(dir).toSorted();
  } catch {
    return null;
  }
}

/** Walk without following links. Directories are pushed only after their own lstat says "directory, same device". */
function walkCandidate(abs: string, r: Resolved, policy: CleanupPolicy, walk: Walk): void {
  const links = new Map<string, { nlink: number; seen: number; blocks: number }>();
  const stack: string[] = [abs];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) break;
    const names = readdirOrNull(dir);
    if (names === null) {
      refuse(walk, 'INV-08', 'UNREADABLE_DIR', toPosix(relative(r.realRoot, dir)), 'a directory that cannot be listed cannot be proved empty of work');
      continue;
    }
    for (const name of names) {
      walk.entries += 1;
      if (walk.entries > policy.maxEntries) {
        refuse(walk, 'INV-08', 'WALK_TRUNCATED', toPosix(relative(r.realRoot, abs)), `walk budget ${policy.maxEntries} hit; a partial walk proves nothing`);
        return;
      }
      const path = join(dir, name);
      const at = toPosix(relative(r.realRoot, path));
      const st = lstatOrNull(path);
      if (st === null) {
        refuse(walk, 'INV-08', 'VANISHED_ENTRY', at, 'an entry disappeared mid-walk: something is still writing here');
        continue;
      }
      if (st.dev !== r.rootDev) refuse(walk, 'INV-09', 'NESTED_MOUNT', at, 'crosses into another device or mount');
      if (SACRED_SEGMENTS.has(name)) refuse(walk, 'INV-01', 'SACRED_SEGMENT', at, `${name} is sacred`);
      if (name === '.git') walk.repos.push(dir);
      const inBulk = toPosix(relative(abs, path)).split('/').some((part) => BULK_DIRS.has(part));
      if (!inBulk) walk.newestWorkMs = Math.max(walk.newestWorkMs, st.mtimeMs);
      walk.lines.push([at, st.isDirectory() ? 'd' : st.isSymbolicLink() ? 'l' : 'f', st.size, Math.trunc(st.mtimeMs), st.ino].join('\u0000'));
      if (st.isDirectory()) {
        walk.allocated += st.blocks * 512;
        if (st.dev === r.rootDev) stack.push(path);
        continue;
      }
      if (st.isFile() && isSensitiveFile(name)) refuse(walk, 'INV-02', 'SENSITIVE_FILE', at, 'an ignored secret or database would be destroyed');
      if (isActiveLock(name)) refuse(walk, 'INV-05', 'ACTIVE_LOCK', at, 'a lock, WAL, journal or pid file: a live owner may hold it');
      walk.apparent += st.size;
      if (st.nlink > 1 && st.isFile()) {
        const key = `${st.dev}:${st.ino}`;
        const seen = links.get(key);
        links.set(key, { nlink: st.nlink, seen: (seen?.seen ?? 0) + 1, blocks: st.blocks });
      } else {
        walk.allocated += st.blocks * 512;
      }
    }
  }
  for (const link of links.values()) {
    if (link.seen >= link.nlink) walk.allocated += link.blocks * 512;
    else walk.pinned += link.blocks * 512;
  }
}

function probeRepos(walk: Walk, r: Resolved, git: GitRunner): void {
  for (const repo of walk.repos) {
    const at = toPosix(relative(r.realRoot, repo)) || '.';
    if (!git(repo, ['rev-parse', '--git-dir']).ok) {
      refuse(walk, 'INV-03', 'GIT_PROBE_FAILED', at, 'a .git marker git cannot read: unsaved work cannot be ruled out');
      continue;
    }
    const status = git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=no']);
    if (!status.ok) refuse(walk, 'INV-03', 'GIT_PROBE_FAILED', at, 'git status failed');
    else if (status.out.length > 0) refuse(walk, 'INV-03', 'DIRTY_WORKTREE', at, 'uncommitted or untracked work');
    const head = git(repo, ['rev-parse', '--verify', '-q', 'HEAD']);
    if (!head.ok || head.out.trim() === '') continue;
    const remotes = git(repo, ['remote']);
    if (!remotes.ok) refuse(walk, 'INV-07', 'GIT_PROBE_FAILED', at, 'git remote failed');
    else if (remotes.out.trim() === '') refuse(walk, 'INV-07', 'COMMITS_WITHOUT_REMOTE', at, 'commits exist only on this disk');
    const unpushed = git(repo, ['log', '--branches', '--not', '--remotes', '--oneline', '-1']);
    if (!unpushed.ok) refuse(walk, 'INV-07', 'GIT_PROBE_FAILED', at, 'git log failed');
    else if (unpushed.out.trim() !== '') refuse(walk, 'INV-07', 'UNPUSHED_COMMITS', at, 'a branch holds commits no remote has');
    const stash = git(repo, ['stash', 'list']);
    if (!stash.ok) refuse(walk, 'INV-07', 'GIT_PROBE_FAILED', at, 'git stash list failed');
    else if (stash.out.trim() !== '') refuse(walk, 'INV-07', 'STASHED_WORK', at, 'a stash lives only on this disk');
  }
}

/** A candidate inside a checkout must hold zero tracked files: build-dir names alone prove nothing (INV-03). */
function probeEnclosingRepo(abs: string, r: Resolved, git: GitRunner, walk: Walk): void {
  let dir = abs;
  while (within(dir, r.realRoot) && dir !== r.realRoot) {
    dir = resolve(dir, '..');
    if (lstatOrNull(join(dir, '.git')) === null) continue;
    const tracked = git(dir, ['ls-files', '-z', '--', toPosix(relative(dir, abs))]);
    const at = toPosix(relative(r.realRoot, abs));
    if (!tracked.ok) refuse(walk, 'INV-03', 'GIT_PROBE_FAILED', at, 'git ls-files failed in the enclosing checkout');
    else if (tracked.out.length > 0) refuse(walk, 'INV-03', 'TRACKED_FILES', at, 'the enclosing checkout tracks files under this path');
    return;
  }
}

function judge(target: string, policy: CleanupPolicy, r: Resolved, now: number, git: GitRunner): CandidateVerdict {
  const walk: Walk = { entries: 0, apparent: 0, allocated: 0, pinned: 0, newestWorkMs: 0, lines: [], repos: [], refusals: [] };
  const abs = isAbsolute(target) ? resolve(target) : resolve(r.realRoot, target);
  const rel = relative(r.realRoot, abs);
  const at = toPosix(rel) || '.';
  const verdict = (): CandidateVerdict => {
    const allowed = walk.refusals.length === 0;
    return {
      target: at,
      allowed,
      refusals: walk.refusals.toSorted((a, b) => (a.at + a.code < b.at + b.code ? -1 : 1)),
      entries: walk.entries,
      apparentBytes: walk.apparent,
      allocatedBytes: walk.allocated,
      pinnedBytes: walk.pinned,
      fingerprint: sha256(walk.lines.join('\n')),
    };
  };
  if (rel === '') {
    refuse(walk, 'INV-01', 'ROOT_ITSELF', at, 'the root is never a candidate');
    return verdict();
  }
  if (rel.startsWith('..') || isAbsolute(rel)) {
    refuse(walk, 'INV-09', 'PATH_ESCAPE', at, 'the candidate is not beneath the root');
    return verdict();
  }
  // RESOLVE_NO_SYMLINKS: every component from the root down, the target included, must be a real entry.
  let cursor = r.realRoot;
  for (const part of rel.split(sep)) {
    cursor = join(cursor, part);
    const st = lstatOrNull(cursor);
    if (st === null) {
      refuse(walk, 'INV-08', 'MISSING', at, 'a candidate that is not there cannot be measured');
      return verdict();
    }
    if (st.isSymbolicLink()) {
      let escapes = true;
      try {
        escapes = !within(realpathSync(cursor), r.realRoot);
      } catch {
        escapes = true;
      }
      refuse(walk, 'INV-09', escapes ? 'SYMLINK_ESCAPE' : 'SYMLINK_IN_PATH', toPosix(relative(r.realRoot, cursor)), 'symlinks are never followed');
      return verdict();
    }
    if (st.dev !== r.rootDev) {
      refuse(walk, 'INV-09', 'CROSS_DEVICE', at, 'crosses into another device or mount');
      return verdict();
    }
  }
  if (rel.split(sep).some((part) => SACRED_SEGMENTS.has(part))) refuse(walk, 'INV-01', 'SACRED_SEGMENT', at, 'a sacred segment is in the path');
  for (const p of r.protectedAbs) {
    if (within(abs, p)) refuse(walk, 'INV-01', 'PROTECTED_PATH', at, 'inside a protected path');
    else if (within(p, abs)) refuse(walk, 'INV-01', 'PROTECTED_DESCENDANT', at, 'an ancestor of a protected path');
  }
  for (const p of r.leasedAbs) if (within(abs, p) || within(p, abs)) refuse(walk, 'INV-05', 'LEASED', at, 'a live owner holds a lease here');
  if (r.tenantAbs.length > 0) {
    const owners = r.tenantAbs.filter((t) => within(abs, t));
    if (r.tenantAbs.some((t) => within(t, abs) && t !== abs) || owners.length !== 1 || owners.includes(abs)) {
      refuse(walk, 'INV-06', 'TENANT_SPAN', at, 'a candidate must sit inside exactly one tenant and never be or contain a tenant root');
    }
  }
  const top = lstatOrNull(abs);
  if (top !== null) {
    walk.lines.push(['.', top.isDirectory() ? 'd' : 'f', top.size, Math.trunc(top.mtimeMs), top.ino].join('\u0000'));
    walk.newestWorkMs = top.mtimeMs;
    if (top.isDirectory()) {
      walk.allocated += top.blocks * 512;
      walkCandidate(abs, r, policy, walk);
    } else {
      const name = rel.split(sep).at(-1) ?? '';
      if (isSensitiveFile(name)) refuse(walk, 'INV-02', 'SENSITIVE_FILE', at, 'an ignored secret or database would be destroyed');
      if (isActiveLock(name)) refuse(walk, 'INV-05', 'ACTIVE_LOCK', at, 'a lock, WAL, journal or pid file: a live owner may hold it');
      walk.apparent += top.size;
      if (top.nlink > 1) walk.pinned += top.blocks * 512;
      else walk.allocated += top.blocks * 512;
    }
  }
  if (now - walk.newestWorkMs < policy.minAgeMs) {
    refuse(walk, 'INV-05', 'RECENT_ACTIVITY', at, `work changed within the ${policy.minAgeMs} ms min-age window`);
  }
  probeEnclosingRepo(abs, r, git, walk);
  probeRepos(walk, r, git);
  return verdict();
}

function policyId(policy: CleanupPolicy): string {
  const { protectedPaths, leasedPaths, tenantRoots, minAgeMs, maxEntries } = policy;
  const sorted = (xs: readonly string[]): string[] => xs.toSorted();
  return sha256(JSON.stringify([sorted(protectedPaths), sorted(leasedPaths), sorted(tenantRoots), minAgeMs, maxEntries]));
}

function receiptId(body: Omit<DryRunReceipt, 'id'>): string {
  return sha256(JSON.stringify(body));
}

/** Dry run: judge every candidate and price what deleting the allowed ones would free. Touches nothing. */
export function planCleanup(policy: CleanupPolicy, targets: readonly string[], options: PlanOptions = {}): DryRunReceipt {
  const r = resolvePolicy(policy);
  const now = options.now ?? Date.now();
  const git = options.git ?? systemGit;
  const candidates = targets.map((t) => judge(t, policy, r, now, git));
  const allowed = candidates.filter((c) => c.allowed);
  const names = allowed.map((c) => c.target);
  const nested = names.some((a) => names.some((b) => a !== b && a.startsWith(`${b}/`)));
  if (nested || new Set(names).size !== names.length) {
    throw new DiskInvariantError('INV-04', 'OVERLAPPING_TARGETS', 'allowed targets must be distinct and disjoint, or bytes are counted twice');
  }
  const body: Omit<DryRunReceipt, 'id'> = {
    schema: 'siso.disk-cleanup-dry-run/1',
    mode: 'dry-run',
    rootId: sha256(r.realRoot),
    policyId: policyId(policy),
    candidates,
    allowedCount: allowed.length,
    refusedCount: candidates.length - allowed.length,
    reclaimableApparentBytes: allowed.reduce((s, c) => s + c.apparentBytes, 0),
    reclaimableAllocatedBytes: allowed.reduce((s, c) => s + c.allocatedBytes, 0),
  };
  return { ...body, id: receiptId(body) };
}

/**
 * Delete exactly what an untampered dry-run receipt allowed, after a fresh re-plan of the same targets reproduces the
 * same receipt id. Any write, new file, lease or flipped verdict since the dry run makes the plan stale.
 */
export function executeCleanup(receipt: DryRunReceipt, policy: CleanupPolicy, options: PlanOptions = {}): ExecutionReceipt {
  if (receipt.schema !== 'siso.disk-cleanup-dry-run/1' || receipt.mode !== 'dry-run') {
    throw new DiskInvariantError('INV-08', 'NOT_A_DRY_RUN', 'execution needs a dry-run receipt first');
  }
  const { id, ...body } = receipt;
  if (receiptId(body) !== id) throw new DiskInvariantError('INV-08', 'RECEIPT_TAMPERED', 'the receipt does not hash to its id');
  const fresh = planCleanup(policy, receipt.candidates.map((c) => c.target), options);
  if (fresh.rootId !== receipt.rootId || fresh.policyId !== receipt.policyId) {
    throw new DiskInvariantError('INV-08', 'POLICY_MISMATCH', 'the receipt was planned under another root or policy');
  }
  if (fresh.id !== id) throw new DiskInvariantError('INV-08', 'STALE_PLAN', 'the disk changed since the dry run; plan again');
  const r = resolvePolicy(policy);
  const deleted: string[] = [];
  const failed: { target: string; code: string }[] = [];
  let freed = 0;
  for (const c of fresh.candidates) {
    if (!c.allowed) continue;
    const abs = resolve(r.realRoot, c.target);
    const st = lstatOrNull(abs);
    if (st === null || st.isSymbolicLink() || !within(abs, r.realRoot) || abs === r.realRoot) {
      failed.push({ target: c.target, code: 'REVALIDATION_FAILED' });
      continue;
    }
    try {
      rmSync(abs, { recursive: true, force: false });
      deleted.push(c.target);
      freed += c.allocatedBytes;
    } catch (error: unknown) {
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'RM_FAILED';
      failed.push({ target: c.target, code });
    }
  }
  return {
    schema: 'siso.disk-cleanup-executed/1',
    planId: id,
    deleted,
    skippedRefused: fresh.candidates.filter((c) => !c.allowed).map((c) => c.target),
    failed,
    freedAllocatedBytes: freed,
  };
}

const POLICY_KEYS = new Set(['root', 'protectedPaths', 'leasedPaths', 'tenantRoots', 'minAgeMs', 'maxEntries']);

function stringList(value: unknown, key: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new DiskInvariantError('INV-01', 'BAD_POLICY', `${key} must be an array of strings`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item === '') throw new DiskInvariantError('INV-01', 'BAD_POLICY', `${key} holds a non-string or empty entry`);
    out.push(item);
  }
  return out;
}

/** Parse a policy file. Unknown keys refuse: a misspelled `protectedPath` must not silently protect nothing. */
export function parseCleanupPolicy(text: string): CleanupPolicy {
  const value = parseJson(text);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new DiskInvariantError('INV-01', 'BAD_POLICY', 'not an object');
  const record = new Map<string, unknown>(Object.entries(value));
  const extra = [...record.keys()].filter((k) => !POLICY_KEYS.has(k));
  if (extra.length > 0) throw new DiskInvariantError('INV-01', 'BAD_POLICY', `unknown keys: ${extra.join(', ')}`);
  const root = record.get('root');
  const minAgeMs = record.get('minAgeMs') ?? 48 * 3_600_000;
  const maxEntries = record.get('maxEntries') ?? 200_000;
  if (typeof root !== 'string' || !isAbsolute(root)) throw new DiskInvariantError('INV-09', 'BAD_POLICY', 'root must be an absolute path');
  if (typeof minAgeMs !== 'number' || typeof maxEntries !== 'number') throw new DiskInvariantError('INV-05', 'BAD_POLICY', 'numbers expected');
  return {
    root,
    protectedPaths: stringList(record.get('protectedPaths'), 'protectedPaths'),
    leasedPaths: stringList(record.get('leasedPaths'), 'leasedPaths'),
    tenantRoots: stringList(record.get('tenantRoots'), 'tenantRoots'),
    minAgeMs,
    maxEntries,
  };
}
