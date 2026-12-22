// Write a file whole: readers see the old bytes or the new, never half. Adapted from pingdotgg/t3code
// packages/shared/src/atomicWrite.ts and symlink.ts @ 2df0ccd6 (MIT, (c) 2026 T3 Tools Inc.; THIRD_PARTY_NOTICES.md).
import { randomBytes } from 'node:crypto';
import { closeSync, fchmodSync, fsyncSync, mkdirSync, openSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

export interface WriteFileOptions {
  /** Default: the replaced file's mode, or what a plain write gives a new file. */
  readonly mode?: number;
  /** Flush the bytes and the directory entry before returning. */
  readonly fsync?: boolean;
  readonly mkdir?: boolean;
  /** false: replace `path` itself, a symlink included. Default true: rewrite the link's real file. */
  readonly follow?: boolean;
  /** Runs with the new bytes on disk and the target untouched; a throw leaves the target as it was. */
  readonly beforeRename?: () => void;
}

const errno = (e: unknown): string | undefined => (e instanceof Error && 'code' in e && typeof e.code === 'string' ? e.code : undefined);

/** The file a write to `path` replaces: `path`, or the end of its symlink chain (which may not exist yet). */
export function linkTarget(path: string): string {
  let current = path;
  for (let hop = 0; hop <= 40; hop++) {
    // realpath walks the directory part (`dirLink/..` included) as the kernel does; join() would just trim the text.
    current = join(realDir(dirname(current)), basename(current));
    let link: string;
    try {
      link = readlinkSync(current);
    } catch (e) {
      if (errno(e) === 'EINVAL' || errno(e) === 'ENOENT') return current;
      throw e;
    }
    current = isAbsolute(link) ? link : `${dirname(current)}/${link}`;
  }
  throw Object.assign(new Error(`too many symbolic links: ${path}`), { code: 'ELOOP' });
}

function realDir(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch (e) {
    if (errno(e) === 'ENOENT') return resolve(dir);
    throw e;
  }
}

function modeOf(target: string): number | undefined {
  try {
    return statSync(target).mode & 0o7777;
  } catch (e) {
    if (errno(e) === 'ENOENT') return undefined;
    throw e;
  }
}

/** Replace `path` with `data` through a unique temp beside it; on any failure the temp is gone and the target unchanged. */
export function writeFileWhole(path: string, data: string | Uint8Array, o: WriteFileOptions = {}): void {
  const target = o.follow === false ? resolve(path) : linkTarget(path);
  if (o.mkdir === true) mkdirSync(dirname(target), { recursive: true });
  const mode = o.mode ?? modeOf(target);
  const tmp = join(dirname(target), `.${basename(target)}.${randomBytes(6).toString('hex')}.tmp`);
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
    renameSync(tmp, target);
  } catch (e) {
    unlinkSync(tmp);
    throw e;
  }
  if (o.fsync !== true) return;
  const dir = openSync(dirname(target), 'r');
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}
