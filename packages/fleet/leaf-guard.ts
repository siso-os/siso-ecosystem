import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { LEAF_SCOPE_FILE, matchesAnyGlob, parseLeafScope, type LeafScope } from './scope.ts';
import { gitRun } from './worktree-spawn.ts';

export const MIN_HEAVY_SUITE_RAM_BYTES = 6 * 1024 ** 3;

export interface LeafGuardResult {
  readonly ok: boolean;
  readonly lane: string;
  readonly touchedFiles: readonly string[];
  readonly outOfScope: readonly string[];
  readonly exceedsMaxFiles: boolean;
  readonly errors: readonly string[];
}

export interface RamGuardResult {
  readonly ok: boolean;
  readonly availableBytes: number;
  readonly requiredBytes: number;
  readonly message: string;
}

export function readAvailableRamBytes(): number {
  // On Linux, Node 22 checks MemAvailable and the worker's cgroup separately.
  try {
    const host = os.freemem();
    const worker = process.availableMemory();
    return Number.isSafeInteger(host) && Number.isSafeInteger(worker) ? Math.min(host, worker) : NaN;
  } catch {
    return NaN;
  }
}

export function guardHeavySuiteRam(availableBytes = readAvailableRamBytes(), requiredBytes = MIN_HEAVY_SUITE_RAM_BYTES): RamGuardResult {
  const refuse = 'LOW_RAM_REFUSE_HEAVY_IN_LEAF';
  if (!Number.isSafeInteger(availableBytes) || availableBytes < 0 || !Number.isSafeInteger(requiredBytes) || requiredBytes <= 0) {
    return { ok: false, availableBytes, requiredBytes, message: `${refuse}: invalid available or required RAM in bytes` };
  }
  const ok = availableBytes >= requiredBytes;
  const avail = (availableBytes / 1024 ** 3).toFixed(2);
  const need = (requiredBytes / 1024 ** 3).toFixed(1);
  const message = ok ? `RAM ok (${avail} GiB available, ${need} GiB required)`
    : `${refuse}: ${avail} GiB available, ${need} GiB required. Offload the heavy suite to the merge train.`;
  return { ok, availableBytes, requiredBytes, message };
}

export function checkLeafWorktree(worktreeDir: string, baseRef = 'HEAD'): LeafGuardResult {
  const scopePath = join(worktreeDir, LEAF_SCOPE_FILE);
  if (!existsSync(scopePath)) {
    throw new Error(`MISSING_LEAF_SCOPE: ${scopePath} not found; spawn worktrees via siso-worktree-spawn`);
  }
  const scope: LeafScope = parseLeafScope(readFileSync(scopePath, 'utf8'));
  const diffCommitted = gitRun(['diff', '--name-only', `${baseRef}...HEAD`], worktreeDir).split('\n').filter(Boolean);
  const diffWorking = gitRun(['diff', '--name-only'], worktreeDir).split('\n').filter(Boolean);
  const untracked = gitRun(['ls-files', '--others', '--exclude-standard'], worktreeDir)
    .split('\n')
    .filter((f) => f !== '' && f !== LEAF_SCOPE_FILE);
  const touchedFiles = [...new Set([...diffCommitted, ...diffWorking, ...untracked])].toSorted();
  const outOfScope = touchedFiles.filter((f) => !matchesAnyGlob(f, scope.ownedGlobs));
  const exceedsMaxFiles = touchedFiles.length > scope.maxFiles;
  const errors: string[] = [];
  for (const f of outOfScope) errors.push(`OUT_OF_SCOPE_EDIT: "${f}" is outside ownedGlobs [${scope.ownedGlobs.join(', ')}]`);
  if (exceedsMaxFiles) errors.push(`MAX_FILES_EXCEEDED: touched ${touchedFiles.length} files (cap ${scope.maxFiles})`);
  return { ok: errors.length === 0, lane: scope.lane, touchedFiles, outOfScope, exceedsMaxFiles, errors };
}
