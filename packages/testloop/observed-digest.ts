// What an observed input looked like, as one string, shared by the observer hook (at the moment of the read) and the cache (at
// lookup). Two kinds:
//   f  a path's content: `absent`, `dir`, `denied`, `file:<sha256 of the bytes>` or `other:<kind>` (a socket, a fifo, a device)
//   l  a folder's listing: `absent`, `notdir`, `denied` or `list:<sha256 of the sorted name/kind lines>`
// Pure JS on node:fs, so the same digests come out on Linux and macOS with no kernel tracer.
import { createHash } from 'node:crypto';
import fs from 'node:fs';

/** Kept local: the hook loads this file into every observed process, so it imports nothing but node builtins. */
export const sha256 = (b: string | Buffer): string => createHash('sha256').update(b).digest('hex');

/** The observation dir: one `<pid>.jsonl` log per observed process. Its presence turns the hook on. */
export const OBS_DIR_ENV = 'SISO_OBS_DIR';
/** The test files a process observes for, one absolute path a line; descendants inherit it. */
export const OBS_FILES_ENV = 'SISO_OBS_FILES';

export interface DigestIo {
  statSync(p: string, o: { throwIfNoEntry: false }): Pick<fs.Stats, 'isFile' | 'isDirectory' | 'isSocket' | 'isFIFO'> | undefined;
  readFileSync(p: string): Buffer | string;
  readdirSync(p: string, o: { withFileTypes: true }): readonly Pick<fs.Dirent, 'name' | 'isFile' | 'isDirectory' | 'isSymbolicLink'>[];
}

export const realIo: DigestIo = {
  statSync: (p, o) => fs.statSync(p, o),
  readFileSync: (p) => fs.readFileSync(p),
  readdirSync: (p, o) => fs.readdirSync(p, o),
};

const kindOf = (d: Pick<fs.Dirent, 'isFile' | 'isDirectory' | 'isSymbolicLink'>): string =>
  d.isSymbolicLink() ? 'link' : d.isDirectory() ? 'dir' : d.isFile() ? 'file' : 'other';

/** The digest of `abs` as `kind` sees it now. Never throws: an unreadable path is `denied`. */
export function digestOf(io: DigestIo, kind: 'f' | 'l', abs: string): string {
  let st: ReturnType<DigestIo['statSync']>;
  try { st = io.statSync(abs, { throwIfNoEntry: false }); } catch { return 'denied'; }
  if (st === undefined) return 'absent';
  try {
    if (kind === 'l') {
      if (!st.isDirectory()) return 'notdir';
      const lines = io.readdirSync(abs, { withFileTypes: true }).map((d) => `${d.name}\t${kindOf(d)}`).toSorted();
      return `list:${sha256(lines.join('\n'))}`;
    }
    if (st.isDirectory()) return 'dir';
    if (!st.isFile()) return `other:${st.isSocket() ? 'socket' : st.isFIFO() ? 'fifo' : 'device'}`;
    return `file:${sha256(io.readFileSync(abs))}`;
  } catch { return 'denied'; }
}
