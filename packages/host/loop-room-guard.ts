// loop-room-guard: sparse loop-disk overcommit protection (`.held-back` ballast).
// Keeps a sparse loop filesystem's reported available space at least `reserveBytes` (default 8 GiB)
// below the backing disk's free space so callers hit clean ENOSPC instead of corrupting the loop image.
// Zero runtime dependencies: node:child_process, node:crypto, node:fs, node:path only.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  ftruncateSync,
  lstatSync,
  openSync,
  realpathSync,
  statfsSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { findOnPath } from './tool-probe.ts';

/** Ballast filename held inside a sparse loop mount to cap its reported free space. */
export const LOOP_BALLAST_FILENAME = '.held-back';
/** Default backing-disk headroom reserve (8 GiB). */
export const DEFAULT_LOOP_RESERVE_BYTES = 8 * 1024 ** 3;
/** Optional anti-flap shrink deadband (2 GiB) for high-churn loop mounts. */
export const DEFAULT_SHRINK_DEADBAND_BYTES = 2 * 1024 ** 3;
/** Optional cushion retained when shrinking ballast (1 GiB). */
export const DEFAULT_SHRINK_HYSTERESIS_BYTES = 1024 ** 3;

export type LoopRoomGuardErrorCode =
  | 'INVALID_INPUT'
  | 'PATH_TRAVERSAL_REFUSED'
  | 'SYMLINK_REFUSED'
  | 'NOT_A_DIRECTORY'
  | 'BALLAST_NOT_REGULAR_FILE'
  | 'RESERVE_BREACHED'
  | 'NOT_WRITABLE'
  | 'ALLOCATE_FAILED';

export class LoopRoomGuardError extends Error {
  override readonly name = 'LoopRoomGuardError';
  readonly code: LoopRoomGuardErrorCode;

  constructor(code: LoopRoomGuardErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

export type LoopRoomGuardAction = 'none' | 'keep' | 'grow' | 'shrink' | 'remove';

export interface LoopRoomGuardInput {
  readonly backingFreeBytes: number;
  readonly loopAvailBytes: number;
  /** Minimum headroom (bytes) kept between backing free space and loop available space (default: 8 GiB). */
  readonly reserveBytes?: number;
  /** Current size of `<loopMountDir>/.held-back` in bytes (default: 0). */
  readonly currentHeldBytes?: number;
  /** Optional shrink deadband (bytes); skips shrinking while excess headroom <= deadband (default: 0). */
  readonly shrinkDeadbandBytes?: number;
  /** Optional cushion (bytes) retained when shrinking ballast (default: 0). */
  readonly shrinkHysteresisBytes?: number;
}

export interface LoopRoomGuardPlan {
  readonly backingFreeBytes: number;
  readonly loopAvailBytes: number;
  readonly reserveBytes: number;
  readonly currentHeldBytes: number;
  readonly safeLoopCeilingBytes: number;
  /** Positive when loopAvailBytes > backingFreeBytes - reserveBytes; negative when excess headroom exists. */
  readonly overcommitBytes: number;
  readonly targetHeldBytes: number;
  readonly deltaBytes: number;
  readonly projectedLoopAvailBytes: number;
  readonly action: LoopRoomGuardAction;
  /** True iff backingFreeBytes >= reserveBytes and projected loop avail stays within the safe ceiling. */
  readonly admitSafe: boolean;
  readonly refusalReason: string | null;
}

export interface ApplyLoopRoomGuardOptions {
  /** Override loop available bytes (otherwise queried via fs.statfsSync(loopMountDir)). */
  readonly loopAvailBytes?: number;
  /** Minimum headroom reserve in bytes (default: 8 GiB). */
  readonly reserveBytes?: number;
  /** Optional shrink deadband in bytes (default: 0). */
  readonly shrinkDeadbandBytes?: number;
  /** Optional shrink hysteresis cushion in bytes (default: 0). */
  readonly shrinkHysteresisBytes?: number;
  /** 'truncate' (portable default) or 'fallocate' (Linux extent reservation without writing zeros). */
  readonly allocate?: 'truncate' | 'fallocate';
  /** Throw LoopRoomGuardError('RESERVE_BREACHED') if the host remains unsafe to admit work. */
  readonly failClosed?: boolean;
  /** Compute plan and validate containment without mutating `.held-back`. */
  readonly dryRun?: boolean;
}

export interface LoopRoomGuardReceipt {
  readonly loopMountDir: string;
  readonly ballastPath: string;
  readonly plan: LoopRoomGuardPlan;
  readonly applied: boolean;
  readonly appliedHeldBytes: number;
  readonly admitSafe: boolean;
  readonly refusalReason: string | null;
}

function assertNonNegativeFinite(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new LoopRoomGuardError('INVALID_INPUT', `${label} must be a finite non-negative number, got ${String(value)}`);
  }
}

function assertSafeMountDir(loopMountDir: string): string {
  if (loopMountDir.trim() === '' || loopMountDir.includes('\0')) {
    throw new LoopRoomGuardError('INVALID_INPUT', 'loopMountDir must be a non-empty path without NUL bytes');
  }
  if (loopMountDir.split(/[\\/]/).includes('..')) {
    throw new LoopRoomGuardError(
      'PATH_TRAVERSAL_REFUSED',
      `loopMountDir contains parent traversal segment (".."): ${loopMountDir}`,
    );
  }
  const st = lstatSync(loopMountDir, { throwIfNoEntry: false });
  if (st === undefined) {
    throw new LoopRoomGuardError('NOT_A_DIRECTORY', `loopMountDir does not exist: ${loopMountDir}`);
  }
  if (st.isSymbolicLink()) {
    throw new LoopRoomGuardError('SYMLINK_REFUSED', `loopMountDir must not be a symlink: ${loopMountDir}`);
  }
  if (!st.isDirectory()) {
    throw new LoopRoomGuardError('NOT_A_DIRECTORY', `loopMountDir is not a directory: ${loopMountDir}`);
  }
  return realpathSync(loopMountDir);
}

function assertContainedBallast(mountReal: string, ballastPath: string): void {
  const rel = relative(mountReal, resolve(ballastPath));
  if (
    dirname(ballastPath) !== mountReal
    || rel !== LOOP_BALLAST_FILENAME
    || isAbsolute(rel)
    || rel.startsWith(`..${sep}`)
  ) {
    throw new LoopRoomGuardError(
      'PATH_TRAVERSAL_REFUSED',
      `ballast path "${ballastPath}" must sit directly inside "${mountReal}"`,
    );
  }
}

/**
 * Pure planner computing the exact `.held-back` ballast size so sparse loop reported available space
 * stays at least `reserveBytes` (default 8 GiB) below `backingFreeBytes`. Never returns negative ballast.
 */
export function planLoopRoomGuard(input: LoopRoomGuardInput): LoopRoomGuardPlan {
  const reserveBytes = input.reserveBytes ?? DEFAULT_LOOP_RESERVE_BYTES;
  const currentHeldBytes = input.currentHeldBytes ?? 0;
  const shrinkDeadbandBytes = input.shrinkDeadbandBytes ?? 0;
  const shrinkHysteresisBytes = input.shrinkHysteresisBytes ?? 0;

  assertNonNegativeFinite(input.backingFreeBytes, 'backingFreeBytes');
  assertNonNegativeFinite(input.loopAvailBytes, 'loopAvailBytes');
  assertNonNegativeFinite(reserveBytes, 'reserveBytes');
  assertNonNegativeFinite(currentHeldBytes, 'currentHeldBytes');
  assertNonNegativeFinite(shrinkDeadbandBytes, 'shrinkDeadbandBytes');
  assertNonNegativeFinite(shrinkHysteresisBytes, 'shrinkHysteresisBytes');

  const safeLoopCeilingBytes = Math.max(0, input.backingFreeBytes - reserveBytes);
  const overcommitBytes = input.loopAvailBytes - (input.backingFreeBytes - reserveBytes);

  let targetHeldBytes = currentHeldBytes;
  let action: LoopRoomGuardAction = currentHeldBytes > 0 ? 'keep' : 'none';

  if (overcommitBytes > 0) {
    const growBy = Math.min(overcommitBytes, input.loopAvailBytes);
    targetHeldBytes = currentHeldBytes + growBy;
    action = growBy > 0 ? 'grow' : (currentHeldBytes > 0 ? 'keep' : 'none');
  } else if (overcommitBytes < 0 && currentHeldBytes > 0) {
    const excessHeadroom = -overcommitBytes;
    if (excessHeadroom > shrinkDeadbandBytes) {
      const shrinkBy = Math.min(currentHeldBytes, Math.max(0, excessHeadroom - shrinkHysteresisBytes));
      targetHeldBytes = Math.max(0, currentHeldBytes - shrinkBy);
      if (targetHeldBytes === 0) action = 'remove';
      else if (shrinkBy > 0) action = 'shrink';
      else action = 'keep';
    }
  }

  const deltaBytes = targetHeldBytes - currentHeldBytes;
  const projectedLoopAvailBytes = Math.max(0, input.loopAvailBytes - deltaBytes);

  let admitSafe = true;
  let refusalReason: string | null = null;
  if (input.backingFreeBytes < reserveBytes) {
    admitSafe = false;
    refusalReason =
      `BACKING_BELOW_RESERVE: backing free (${input.backingFreeBytes} B) is below reserve (${reserveBytes} B)`;
  } else if (projectedLoopAvailBytes > safeLoopCeilingBytes) {
    admitSafe = false;
    refusalReason =
      `LOOP_OVERCOMMITTED: projected loop avail (${projectedLoopAvailBytes} B) exceeds safe ceiling (${safeLoopCeilingBytes} B)`;
  }

  return {
    backingFreeBytes: input.backingFreeBytes,
    loopAvailBytes: input.loopAvailBytes,
    reserveBytes,
    currentHeldBytes,
    safeLoopCeilingBytes,
    overcommitBytes,
    targetHeldBytes,
    deltaBytes,
    projectedLoopAvailBytes,
    action,
    admitSafe,
    refusalReason,
  };
}

function resizeBallastFile(
  ballastPath: string,
  targetBytes: number,
  allocate: 'truncate' | 'fallocate',
  growing: boolean,
): void {
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const flags = growing
    ? (fsConstants.O_CREAT | fsConstants.O_WRONLY | noFollow)
    : (fsConstants.O_WRONLY | noFollow);
  const fd = openSync(ballastPath, flags, 0o600);
  try {
    if (!growing || allocate === 'truncate') {
      ftruncateSync(fd, targetBytes);
    }
  } finally {
    closeSync(fd);
  }
  if (growing && allocate === 'fallocate') {
    const fallocateBin = findOnPath('fallocate', process.env['PATH'] ?? '');
    if (fallocateBin === null) {
      throw new LoopRoomGuardError('ALLOCATE_FAILED', 'fallocate binary not found on PATH');
    }
    try {
      execFileSync(fallocateBin, ['-l', String(targetBytes), ballastPath], { stdio: 'pipe', timeout: 30_000 });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new LoopRoomGuardError('ALLOCATE_FAILED', `fallocate failed for ${ballastPath}: ${detail}`);
    }
  }
}

/**
 * Materialize, shrink, or remove `<loopMountDir>/.held-back` safely to hold sparse loop free space
 * below `backingFreeBytes - reserveBytes`. Always validates containment and refuses symlinks.
 */
export function applyLoopRoomGuard(
  loopMountDir: string,
  backingFreeBytes: number,
  opts: ApplyLoopRoomGuardOptions = {},
): LoopRoomGuardReceipt {
  const allocate = opts.allocate ?? 'truncate';
  if (allocate !== 'truncate' && allocate !== 'fallocate') {
    throw new LoopRoomGuardError(
      'INVALID_INPUT',
      `allocate must be "truncate" or "fallocate", got ${String(allocate)}`,
    );
  }
  const mountReal = assertSafeMountDir(loopMountDir);
  const ballastPath = join(mountReal, LOOP_BALLAST_FILENAME);
  assertContainedBallast(mountReal, ballastPath);

  const existing = lstatSync(ballastPath, { throwIfNoEntry: false });
  if (existing !== undefined) {
    if (existing.isSymbolicLink()) {
      throw new LoopRoomGuardError('SYMLINK_REFUSED', `ballast path must not be a symlink: ${ballastPath}`);
    }
    if (!existing.isFile()) {
      throw new LoopRoomGuardError(
        'BALLAST_NOT_REGULAR_FILE',
        `ballast path exists and is not a regular file: ${ballastPath}`,
      );
    }
  }
  const currentHeldBytes = existing !== undefined ? existing.size : 0;

  const loopAvailBytes = opts.loopAvailBytes ?? (() => {
    const sf = statfsSync(mountReal);
    return sf.bavail * sf.bsize;
  })();

  const planInput: LoopRoomGuardInput = {
    backingFreeBytes,
    loopAvailBytes,
    currentHeldBytes,
    ...(opts.reserveBytes !== undefined ? { reserveBytes: opts.reserveBytes } : {}),
    ...(opts.shrinkDeadbandBytes !== undefined ? { shrinkDeadbandBytes: opts.shrinkDeadbandBytes } : {}),
    ...(opts.shrinkHysteresisBytes !== undefined ? { shrinkHysteresisBytes: opts.shrinkHysteresisBytes } : {}),
  };
  const plan = planLoopRoomGuard(planInput);

  const dryRun = opts.dryRun === true;
  let applied = false;
  if (!dryRun) {
    if (plan.action === 'grow') {
      resizeBallastFile(ballastPath, plan.targetHeldBytes, allocate, true);
      applied = true;
    } else if (plan.action === 'shrink') {
      resizeBallastFile(ballastPath, plan.targetHeldBytes, allocate, false);
      applied = true;
    } else if (plan.action === 'remove') {
      const checkStat = lstatSync(ballastPath, { throwIfNoEntry: false });
      if (checkStat !== undefined) {
        if (checkStat.isSymbolicLink() || !checkStat.isFile()) {
          throw new LoopRoomGuardError('SYMLINK_REFUSED', `refusing to unlink non-regular ballast: ${ballastPath}`);
        }
        unlinkSync(ballastPath);
        applied = true;
      }
    }
  }

  const afterStat = lstatSync(ballastPath, { throwIfNoEntry: false });
  const appliedHeldBytes = afterStat !== undefined && afterStat.isFile() ? afterStat.size : 0;

  if (opts.failClosed === true && !plan.admitSafe) {
    throw new LoopRoomGuardError(
      'RESERVE_BREACHED',
      plan.refusalReason ?? `backing free (${backingFreeBytes} B) violates reserve guard`,
    );
  }

  return {
    loopMountDir: mountReal,
    ballastPath,
    plan,
    applied,
    appliedHeldBytes,
    admitSafe: plan.admitSafe,
    refusalReason: plan.refusalReason,
  };
}

/**
 * Fail-closed admission check: verifies `loopMountDir` is writable, applies the protective ballast,
 * and throws `RESERVE_BREACHED` if backing free space cannot cover `reserveBytes`.
 */
export function assertLoopRoomAdmissible(
  loopMountDir: string,
  backingFreeBytes: number,
  opts: ApplyLoopRoomGuardOptions = {},
): LoopRoomGuardReceipt {
  const mountReal = assertSafeMountDir(loopMountDir);
  const probePath = join(mountReal, `.room-probe-${process.pid}-${randomBytes(4).toString('hex')}`);
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let created = false;
  try {
    const fd = openSync(probePath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollow, 0o600);
    closeSync(fd);
    created = true;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new LoopRoomGuardError('NOT_WRITABLE', `loop mount "${mountReal}" is not writable: ${detail}`);
  } finally {
    if (created) {
      const st = lstatSync(probePath, { throwIfNoEntry: false });
      if (st !== undefined && st.isFile()) unlinkSync(probePath);
    }
  }
  return applyLoopRoomGuard(mountReal, backingFreeBytes, { ...opts, failClosed: true });
}

/** Returns true iff both paths reside on the same filesystem (`st_dev`), required for XFS reflinks. */
export function isSameFilesystem(pathA: string, pathB: string): boolean {
  if (pathA.trim() === '' || pathB.trim() === '') {
    throw new LoopRoomGuardError('INVALID_INPUT', 'both paths must be non-empty');
  }
  return statSync(pathA).dev === statSync(pathB).dev;
}
