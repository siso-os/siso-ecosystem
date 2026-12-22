// Write a file whole: readers see the old bytes or the new, never half. Adapted from pingdotgg/t3code
// packages/shared/src/atomicWrite.ts @ 2df0ccd6 (MIT, (c) 2026 T3 Tools Inc.; THIRD_PARTY_NOTICES.md).
// A symlink at `path` is replaced, never written through: a link in a repo we check could point at any file of its reader.
import { randomBytes } from 'node:crypto';
import { closeSync, fchmodSync, fsyncSync, mkdirSync, openSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

export interface WriteFileOptions {
  /** Default: the replaced file's mode, or what a plain write gives a new file. */
  readonly mode?: number;
  /** Flush the bytes and the directory entry before returning. */
  readonly fsync?: boolean;
  readonly mkdir?: boolean;
  /** Runs with the new bytes on disk and the target untouched; a throw leaves the target as it was. */
  readonly beforeRename?: () => void;
}

const errno = (e: unknown): string | undefined => (e instanceof Error && 'code' in e && typeof e.code === 'string' ? e.code : undefined);

function modeOf(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o7777;
  } catch (e) {
    if (errno(e) === 'ENOENT') return undefined;
    throw e;
  }
}

/** Replace `path` with `data` through a unique temp beside it; on any failure the temp is gone and the target unchanged. */
export function writeFileWhole(path: string, data: string | Uint8Array, o: WriteFileOptions = {}): void {
  const folder = dirname(path);
  if (o.mkdir === true) mkdirSync(folder, { recursive: true });
  const mode = o.mode ?? modeOf(path);
  const tmp = `${folder}/.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`; // not join(): it would trim `linkedFolder/..`
  const fd = openSync(tmp, 'wx', mode ?? 0o666); // a new file: what a plain write gives, the umask applied by the kernel
  try {
    try {
      if (mode !== undefined) fchmodSync(fd, mode); // before any byte, so a 0o600 secret is never readable mid-write
      writeFileSync(fd, data);
      if (o.fsync === true) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    o.beforeRename?.();
    renameSync(tmp, path);
  } catch (e) {
    unlinkSync(tmp);
    throw e;
  }
  if (o.fsync !== true) return;
  const dir = openSync(folder, 'r');
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}
