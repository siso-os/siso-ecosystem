// Write a file whole: readers see the old bytes or the new, never half. Adapted from pingdotgg/t3code
// packages/shared/src/atomicWrite.ts @ 2df0ccd6 (MIT, (c) 2026 T3 Tools Inc.; THIRD_PARTY_NOTICES.md).
// A symlink at `path` is replaced, never written through: a link in a repo we check could point at any file of its reader.
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

/** Replace `path` with `data` through a unique temp beside it; on any failure the temp is gone and the target unchanged. */
export function writeFileWhole(path: string, data: string | Uint8Array, o: WriteFileOptions = {}): void {
  const folder = dirname(path);
  if (o.mkdir === true) mkdirSync(folder, { recursive: true });
  const old = statSync(path, { throwIfNoEntry: false });
  const mode = o.mode ?? (old && old.mode & 0o7777);
  const tmp = `${folder}/.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`; // not join(): it would trim `linkedFolder/..`
  try {
    // Made no wider than `mode`, so a 0o600 secret is never readable mid-write; chmod then gives back what the umask took.
    writeFileSync(tmp, data, { flag: 'wx', mode: mode ?? 0o666, flush: o.fsync === true });
    if (mode !== undefined) chmodSync(tmp, mode);
    o.beforeRename?.();
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  if (o.fsync === true) syncFolder(folder);
}

function syncFolder(folder: string): void {
  const fd = openSync(folder, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
