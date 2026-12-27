// shared-cas-layer: read-only shared CAS layer (`more/` symlink), dead-prekey pruning, and atomic
// non-overwrite hard-link publishing for multi-slot ephemeral runners on a shared filesystem.
// Zero runtime dependencies: node:crypto, node:fs, node:path only.
import { randomBytes } from 'node:crypto';
import {
  constants as fsConstants,
  copyFileSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statfsSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** Name of the read-only symlink inside each slot CAS directory pointing at the shared CAS store. */
export const SHARED_CAS_READ_LINK = 'more';
/** Default file-count ceiling for dead-prekey pruning (matches multi-slot CI box retention). */
export const DEFAULT_MAX_PREKEY_FILES = 12_000;
/** Recommended free-space floor (12 GiB) for callers enforcing disk-pressure prekey pruning. */
export const DEFAULT_MIN_FREE_BYTES = 12 * 1024 ** 3;
/** Recommended grace window (1 hour) protecting recently written receipts from eviction. */
export const DEFAULT_PREKEY_GRACE_MS = 3_600_000;

export type SharedCasErrorCode =
  | 'INVALID_PATH'
  | 'PATH_TRAVERSAL_REFUSED'
  | 'SYMLINK_REFUSED'
  | 'NOT_A_DIRECTORY'
  | 'SELF_TARGET_REFUSED'
  | 'LINK_TARGET_CONFLICT'
  | 'CROSS_DEVICE_REFUSED'
  | 'INVALID_OPTIONS';

export class SharedCasError extends Error {
  override readonly name = 'SharedCasError';
  readonly code: SharedCasErrorCode;

  constructor(code: SharedCasErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

export interface SharedCasLinkResult {
  readonly linkPath: string;
  readonly targetPath: string;
  readonly status: 'created' | 'verified' | 'updated';
}

export interface PruneDeadPrekeysOptions {
  /** Maximum total files allowed under prekeyDir (default: 12000). */
  readonly maxFiles?: number;
  /** Minimum free bytes required on the store filesystem (default: 0 = disabled unless set). */
  readonly minFreeBytes?: number;
  /** Observed free bytes on the store filesystem; queried via statfsSync when omitted. */
  readonly availBytes?: number;
  /** Optional per-subdirectory ceiling applied before global oldest-first eviction. */
  readonly keepPerPrekey?: number;
  /** Files newer than nowMs - graceMs are protected from pruning (default: 0). */
  readonly graceMs?: number;
  /** Injected epoch clock in milliseconds (defaults to Date.now()). */
  readonly nowMs?: number;
  /** Compute pruning plan without removing files or empty directories (default: false). */
  readonly dryRun?: boolean;
}

export interface PruneDeadPrekeysResult {
  readonly prekeyDir: string;
  readonly scannedFiles: number;
  readonly removedFiles: readonly string[];
  readonly keptFiles: number;
  readonly reclaimedBytes: number;
  readonly removedEmptyDirs: readonly string[];
  readonly triggeredBy: readonly ('max-files' | 'min-free-bytes')[];
  readonly dryRun: boolean;
}

export interface MergeSlotCasOptions {
  /** Only publish slot files whose max(ctimeMs, mtimeMs) >= sinceMs. */
  readonly sinceMs?: number;
  /** 'hardlink' (default, zero-copy with EXDEV fallback) or 'copy' (staged atomic copy + link). */
  readonly mode?: 'hardlink' | 'copy';
}

export interface MergeSlotCasResult {
  readonly merged: readonly string[];
  readonly skippedExisting: readonly string[];
  readonly skippedMore: boolean;
  readonly methodByFile: Readonly<Record<string, 'hardlink' | 'atomic-copy-link'>>;
}

interface WalkedFile {
  readonly absPath: string;
  readonly relPath: string;
  readonly parentRel: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function errCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { readonly code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function assertNoTraversalSegments(rawPath: string, label: string): void {
  if (rawPath.trim() === '' || rawPath.includes('\0')) {
    throw new SharedCasError('INVALID_PATH', `${label} must be a non-empty path without NUL bytes`);
  }
  const segments = rawPath.split(/[\\/]/);
  if (segments.includes('..')) {
    throw new SharedCasError('PATH_TRAVERSAL_REFUSED', `${label} contains parent traversal segment (".."): ${rawPath}`);
  }
}

function assertContainedPath(rootReal: string, candidatePath: string): void {
  const rel = relative(rootReal, resolve(candidatePath));
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new SharedCasError(
      'PATH_TRAVERSAL_REFUSED',
      `path "${candidatePath}" escapes root "${rootReal}"`,
    );
  }
}

function assertRealDirectory(
  dirPath: string,
  label: string,
  allowCreate: boolean,
): { readonly realPath: string; readonly dev: number } {
  assertNoTraversalSegments(dirPath, label);
  const existing = lstatSync(dirPath, { throwIfNoEntry: false });
  if (existing === undefined) {
    if (!allowCreate) {
      throw new SharedCasError('NOT_A_DIRECTORY', `${label} does not exist: ${dirPath}`);
    }
    mkdirSync(dirPath, { recursive: true });
  } else if (existing.isSymbolicLink()) {
    throw new SharedCasError('SYMLINK_REFUSED', `${label} must be a real directory, not a symlink: ${dirPath}`);
  } else if (!existing.isDirectory()) {
    throw new SharedCasError('NOT_A_DIRECTORY', `${label} is not a directory: ${dirPath}`);
  }
  const after = lstatSync(dirPath);
  if (after.isSymbolicLink()) {
    throw new SharedCasError('SYMLINK_REFUSED', `${label} resolved to a symlink: ${dirPath}`);
  }
  if (!after.isDirectory()) {
    throw new SharedCasError('NOT_A_DIRECTORY', `${label} is not a directory: ${dirPath}`);
  }
  return { realPath: realpathSync(dirPath), dev: after.dev };
}

function isTempStagingName(name: string): boolean {
  return name.startsWith('.merge-tmp-') || name.includes('.tmp');
}

function walkSafeTree(
  rootReal: string,
  rootDev: number,
  opts: { readonly skipTopMore: boolean; readonly skipTempFiles: boolean },
): { readonly files: WalkedFile[]; readonly dirs: string[]; readonly skippedMore: boolean } {
  const files: WalkedFile[] = [];
  const dirs: string[] = [];
  let skippedMore = false;

  const visit = (dirAbs: string, dirRel: string, depth: number): void => {
    const entries = readdirSync(dirAbs, { withFileTypes: true }).toSorted((a, b) => cmpStr(a.name, b.name));
    for (const entry of entries) {
      if (depth === 0 && opts.skipTopMore && entry.name === SHARED_CAS_READ_LINK) {
        skippedMore = true;
        continue;
      }
      if (opts.skipTempFiles && isTempStagingName(entry.name)) {
        continue;
      }
      const absPath = join(dirAbs, entry.name);
      assertContainedPath(rootReal, absPath);
      const relPath = dirRel === '' ? entry.name : `${dirRel}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        throw new SharedCasError('SYMLINK_REFUSED', `refusing symlink inside CAS tree: ${relPath}`);
      }
      const st = lstatSync(absPath);
      if (st.isSymbolicLink()) {
        throw new SharedCasError('SYMLINK_REFUSED', `refusing symlink inside CAS tree: ${relPath}`);
      }
      if (st.dev !== rootDev) {
        throw new SharedCasError('CROSS_DEVICE_REFUSED', `path crosses filesystem boundary: ${relPath}`);
      }
      if (st.isDirectory()) {
        dirs.push(relPath);
        visit(absPath, relPath, depth + 1);
      } else if (st.isFile()) {
        files.push({
          absPath,
          relPath,
          parentRel: dirRel,
          size: st.size,
          mtimeMs: st.mtimeMs,
          ctimeMs: st.ctimeMs,
        });
      }
    }
  };

  visit(rootReal, '', 0);
  return { files, dirs, skippedMore };
}

function ensureSafeSubdirs(rootReal: string, relDir: string): void {
  if (relDir === '' || relDir === '.') return;
  let cur = rootReal;
  for (const seg of relDir.split('/')) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new SharedCasError('PATH_TRAVERSAL_REFUSED', `invalid relative segment "${seg}" in "${relDir}"`);
    }
    cur = join(cur, seg);
    assertContainedPath(rootReal, cur);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st === undefined) {
      mkdirSync(cur);
    } else if (st.isSymbolicLink()) {
      throw new SharedCasError('SYMLINK_REFUSED', `destination directory component is a symlink: ${cur}`);
    } else if (!st.isDirectory()) {
      throw new SharedCasError('NOT_A_DIRECTORY', `destination parent is not a directory: ${cur}`);
    }
  }
}

/**
 * Create or verify `<slotCasDir>/more -> <sharedCasDir>` atomically so ephemeral slots read the
 * shared CAS layer directly without copying thousands of existing receipts into each workspace.
 */
export function linkSharedCasReadLayer(slotCasDir: string, sharedCasDir: string): SharedCasLinkResult {
  const shared = assertRealDirectory(sharedCasDir, 'sharedCasDir', false);
  const slot = assertRealDirectory(slotCasDir, 'slotCasDir', true);
  if (slot.realPath === shared.realPath) {
    throw new SharedCasError('SELF_TARGET_REFUSED', `slotCasDir and sharedCasDir must differ: ${slot.realPath}`);
  }

  const linkPath = join(slot.realPath, SHARED_CAS_READ_LINK);
  assertContainedPath(slot.realPath, linkPath);
  const existing = lstatSync(linkPath, { throwIfNoEntry: false });
  if (existing !== undefined) {
    if (!existing.isSymbolicLink()) {
      throw new SharedCasError(
        'LINK_TARGET_CONFLICT',
        `${linkPath} already exists and is not a symlink; refusing to overwrite`,
      );
    }
    const rawTarget = readlinkSync(linkPath);
    const resolvedTarget = resolve(slot.realPath, rawTarget);
    let currentReal: string | null = null;
    try {
      currentReal = realpathSync(resolvedTarget);
    } catch (err) {
      const code = errCode(err);
      if (code !== 'ENOENT' && code !== 'ELOOP' && code !== 'ENOTDIR') throw err;
    }
    if (currentReal === shared.realPath) {
      return { linkPath, targetPath: shared.realPath, status: 'verified' };
    }
  }

  const tmpLink = join(
    slot.realPath,
    `.${SHARED_CAS_READ_LINK}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`,
  );
  symlinkSync(shared.realPath, tmpLink, 'dir');
  let renamed = false;
  try {
    renameSync(tmpLink, linkPath);
    renamed = true;
  } finally {
    if (!renamed) {
      const leftover = lstatSync(tmpLink, { throwIfNoEntry: false });
      if (leftover !== undefined) unlinkSync(tmpLink);
    }
  }

  const verifiedStat = lstatSync(linkPath);
  if (!verifiedStat.isSymbolicLink() || realpathSync(linkPath) !== shared.realPath) {
    throw new SharedCasError('LINK_TARGET_CONFLICT', `failed to verify symlink ${linkPath} -> ${shared.realPath}`);
  }
  return {
    linkPath,
    targetPath: shared.realPath,
    status: existing === undefined ? 'created' : 'updated',
  };
}

function validatePruneOptions(opts: PruneDeadPrekeysOptions): {
  readonly maxFiles: number;
  readonly minFreeBytes: number;
  readonly availBytes: number | undefined;
  readonly keepPerPrekey: number | undefined;
  readonly graceMs: number;
  readonly nowMs: number;
  readonly dryRun: boolean;
} {
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_PREKEY_FILES;
  const minFreeBytes = opts.minFreeBytes ?? 0;
  const graceMs = opts.graceMs ?? 0;
  const nowMs = opts.nowMs ?? Date.now();
  if (!Number.isInteger(maxFiles) || maxFiles < 0) {
    throw new SharedCasError('INVALID_OPTIONS', `maxFiles must be a non-negative integer, got ${String(maxFiles)}`);
  }
  if (!Number.isFinite(minFreeBytes) || minFreeBytes < 0) {
    throw new SharedCasError(
      'INVALID_OPTIONS',
      `minFreeBytes must be a finite non-negative number, got ${String(minFreeBytes)}`,
    );
  }
  if (opts.availBytes !== undefined && (!Number.isFinite(opts.availBytes) || opts.availBytes < 0)) {
    throw new SharedCasError(
      'INVALID_OPTIONS',
      `availBytes must be a finite non-negative number, got ${String(opts.availBytes)}`,
    );
  }
  if (opts.keepPerPrekey !== undefined && (!Number.isInteger(opts.keepPerPrekey) || opts.keepPerPrekey < 1)) {
    throw new SharedCasError(
      'INVALID_OPTIONS',
      `keepPerPrekey must be a positive integer, got ${String(opts.keepPerPrekey)}`,
    );
  }
  if (!Number.isFinite(graceMs) || graceMs < 0) {
    throw new SharedCasError('INVALID_OPTIONS', `graceMs must be a finite non-negative number, got ${String(graceMs)}`);
  }
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    throw new SharedCasError('INVALID_OPTIONS', `nowMs must be a finite non-negative number, got ${String(nowMs)}`);
  }
  return {
    maxFiles,
    minFreeBytes,
    availBytes: opts.availBytes,
    keepPerPrekey: opts.keepPerPrekey,
    graceMs,
    nowMs,
    dryRun: opts.dryRun === true,
  };
}

/**
 * Enforce file-count ceiling (`maxFiles`, default 12000) and optional free-space floor (`minFreeBytes`)
 * by pruning the oldest entries strictly inside `prekeyDir`. Refuses symlinks, path traversals, and
 * cross-device escapes fail-closed before unlinking anything.
 */
export function pruneDeadPrekeys(
  prekeyDir: string,
  opts: PruneDeadPrekeysOptions = {},
): PruneDeadPrekeysResult {
  const cfg = validatePruneOptions(opts);
  const root = assertRealDirectory(prekeyDir, 'prekeyDir', false);
  const { files, dirs } = walkSafeTree(root.realPath, root.dev, {
    skipTopMore: false,
    skipTempFiles: false,
  });

  const observedAvail = cfg.minFreeBytes > 0
    ? (cfg.availBytes ?? (() => {
      const sf = statfsSync(root.realPath);
      return sf.bavail * sf.bsize;
    })())
    : 0;

  const triggeredBy: ('max-files' | 'min-free-bytes')[] = [];
  if (files.length > cfg.maxFiles) triggeredBy.push('max-files');
  if (cfg.minFreeBytes > 0 && observedAvail < cfg.minFreeBytes) triggeredBy.push('min-free-bytes');

  if (triggeredBy.length === 0) {
    return {
      prekeyDir: root.realPath,
      scannedFiles: files.length,
      removedFiles: [],
      keptFiles: files.length,
      reclaimedBytes: 0,
      removedEmptyDirs: [],
      triggeredBy,
      dryRun: cfg.dryRun,
    };
  }

  const graceCutoffMs = cfg.graceMs > 0 ? cfg.nowMs - cfg.graceMs : Number.POSITIVE_INFINITY;
  const toRemove = new Map<string, WalkedFile>();
  let reclaimedBytes = 0;

  if (cfg.keepPerPrekey !== undefined) {
    const byParent = new Map<string, WalkedFile[]>();
    for (const f of files) {
      const bucket = byParent.get(f.parentRel);
      if (bucket !== undefined) bucket.push(f);
      else byParent.set(f.parentRel, [f]);
    }
    for (const bucket of byParent.values()) {
      const descendingByMtime = bucket.toSorted((a, b) => b.mtimeMs - a.mtimeMs || cmpStr(a.relPath, b.relPath));
      for (let i = cfg.keepPerPrekey; i < descendingByMtime.length; i++) {
        const candidate = descendingByMtime[i];
        if (candidate !== undefined && candidate.mtimeMs <= graceCutoffMs) {
          toRemove.set(candidate.relPath, candidate);
          reclaimedBytes += candidate.size;
        }
      }
    }
  }

  const remainingOldestFirst = files
    .filter((f) => !toRemove.has(f.relPath))
    .toSorted((a, b) => a.mtimeMs - b.mtimeMs || cmpStr(a.relPath, b.relPath));

  let remainingCount = remainingOldestFirst.length;
  for (const candidate of remainingOldestFirst) {
    const overCount = remainingCount > cfg.maxFiles;
    const underSpace = cfg.minFreeBytes > 0 && observedAvail + reclaimedBytes < cfg.minFreeBytes;
    if (!overCount && !underSpace) break;
    if (candidate.mtimeMs > graceCutoffMs) continue;
    toRemove.set(candidate.relPath, candidate);
    remainingCount -= 1;
    reclaimedBytes += candidate.size;
  }

  const removedFiles = [...toRemove.values()]
    .toSorted((a, b) => a.mtimeMs - b.mtimeMs || cmpStr(a.relPath, b.relPath));

  const removedEmptyDirs: string[] = [];
  if (!cfg.dryRun) {
    for (const file of removedFiles) {
      assertContainedPath(root.realPath, file.absPath);
      const st = lstatSync(file.absPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new SharedCasError('SYMLINK_REFUSED', `refusing to unlink non-regular file: ${file.relPath}`);
      }
      unlinkSync(file.absPath);
    }

    const dirsDeepestFirst = dirs.toSorted(
      (a, b) => b.split('/').length - a.split('/').length || cmpStr(a, b),
    );
    for (const relDir of dirsDeepestFirst) {
      const absDir = join(root.realPath, relDir);
      assertContainedPath(root.realPath, absDir);
      const st = lstatSync(absDir, { throwIfNoEntry: false });
      if (st === undefined || st.isSymbolicLink() || !st.isDirectory()) continue;
      if (readdirSync(absDir).length === 0) {
        rmdirSync(absDir);
        removedEmptyDirs.push(relDir);
      }
    }
  }

  return {
    prekeyDir: root.realPath,
    scannedFiles: files.length,
    removedFiles: removedFiles.map((f) => f.relPath),
    keptFiles: files.length - removedFiles.length,
    reclaimedBytes,
    removedEmptyDirs,
    triggeredBy,
    dryRun: cfg.dryRun,
  };
}

function publishViaStagedLink(srcPath: string, dstPath: string): 'merged' | 'exists' {
  const dstDir = dirname(dstPath);
  const tmpPath = join(dstDir, `.merge-tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  copyFileSync(srcPath, tmpPath, fsConstants.COPYFILE_EXCL);
  try {
    linkSync(tmpPath, dstPath);
    return 'merged';
  } catch (err) {
    if (errCode(err) === 'EEXIST') return 'exists';
    throw err;
  } finally {
    const leftover = lstatSync(tmpPath, { throwIfNoEntry: false });
    if (leftover !== undefined) unlinkSync(tmpPath);
  }
}

/**
 * Atomically publish new CAS files from `slotCasDir` into `sharedCasDir` using hard-links (with
 * same-filesystem staged copy+link fallback on EXDEV or `mode: 'copy'`). Never overwrites existing
 * immutable content-addressed entries, always skips the top-level `more/` read-layer symlink, and
 * refuses any other symlink inside either tree.
 */
export function mergeSlotCasAtomic(
  slotCasDir: string,
  sharedCasDir: string,
  opts: MergeSlotCasOptions = {},
): MergeSlotCasResult {
  if (opts.sinceMs !== undefined && (!Number.isFinite(opts.sinceMs) || opts.sinceMs < 0)) {
    throw new SharedCasError('INVALID_OPTIONS', `sinceMs must be a finite non-negative number`);
  }
  const mode = opts.mode ?? 'hardlink';
  if (mode !== 'hardlink' && mode !== 'copy') {
    throw new SharedCasError('INVALID_OPTIONS', `mode must be "hardlink" or "copy", got ${String(mode)}`);
  }

  const slot = assertRealDirectory(slotCasDir, 'slotCasDir', false);
  const shared = assertRealDirectory(sharedCasDir, 'sharedCasDir', true);
  if (slot.realPath === shared.realPath) {
    throw new SharedCasError('SELF_TARGET_REFUSED', `slotCasDir and sharedCasDir must differ: ${slot.realPath}`);
  }

  const { files, skippedMore } = walkSafeTree(slot.realPath, slot.dev, {
    skipTopMore: true,
    skipTempFiles: true,
  });

  const merged: string[] = [];
  const skippedExisting: string[] = [];
  const methodByFile: Record<string, 'hardlink' | 'atomic-copy-link'> = {};

  for (const file of files) {
    if (opts.sinceMs !== undefined && Math.max(file.ctimeMs, file.mtimeMs) < opts.sinceMs) {
      continue;
    }
    const dstPath = join(shared.realPath, file.relPath);
    assertContainedPath(shared.realPath, dstPath);
    ensureSafeSubdirs(shared.realPath, file.parentRel);

    const existing = lstatSync(dstPath, { throwIfNoEntry: false });
    if (existing !== undefined) {
      if (existing.isSymbolicLink()) {
        throw new SharedCasError('SYMLINK_REFUSED', `destination entry is a symlink: ${file.relPath}`);
      }
      skippedExisting.push(file.relPath);
      continue;
    }

    if (mode === 'copy') {
      const outcome = publishViaStagedLink(file.absPath, dstPath);
      if (outcome === 'merged') {
        merged.push(file.relPath);
        methodByFile[file.relPath] = 'atomic-copy-link';
      } else {
        skippedExisting.push(file.relPath);
      }
      continue;
    }

    try {
      linkSync(file.absPath, dstPath);
      merged.push(file.relPath);
      methodByFile[file.relPath] = 'hardlink';
    } catch (err) {
      const code = errCode(err);
      if (code === 'EEXIST') {
        skippedExisting.push(file.relPath);
      } else if (code === 'EXDEV') {
        const outcome = publishViaStagedLink(file.absPath, dstPath);
        if (outcome === 'merged') {
          merged.push(file.relPath);
          methodByFile[file.relPath] = 'atomic-copy-link';
        } else {
          skippedExisting.push(file.relPath);
        }
      } else {
        throw err;
      }
    }
  }

  return { merged, skippedExisting, skippedMore, methodByFile };
}
