// What a path answers now, for each way of asking that the recorder tells apart. '?' in front: it could not be asked, so nothing stands on it.
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { sha256 } from '../lib/inputs.ts';

const type = (s: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): string =>
  s.isFile() ? 'f' : s.isDirectory() ? 'd' : s.isSymbolicLink() ? 'l' : 'o';
const mode = (s: Stats): string => `${type(s)}${(s.mode & 0o7777).toString(8)}`;
/** Where a path leads when a link stands in the way: the same words over another file are another answer. */
const leads = (abs: string): string => { const to = realpathSync(abs); return to === abs ? '' : `>${to}`; };

/** how: O opened, X started, I named by a #! line or a program header, D listed, S size asked, A is it there, L the link itself. */
export function stateNow(root: string, how: string, path: string): string {
  const abs = isAbsolute(path) ? path : join(root, path);
  try {
    if (how === 'L') {
      const s = lstatSync(abs, { throwIfNoEntry: false });
      if (!s) return '-';
      return s.isSymbolicLink() ? `l>${readlinkSync(abs)}` : s.isFile() ? `${mode(s)}:${s.size}` : mode(s);
    }
    if (!existsSync(abs)) return '-';
    const s = statSync(abs);
    if (how === 'A') return mode(s) + leads(abs);
    if (how === 'S') return (s.isFile() ? `${mode(s)}:${s.size}` : mode(s)) + leads(abs);
    if (!['O', 'X', 'I', 'D'].includes(how)) return `? no such way to ask: ${how}`;
    if (s.isDirectory()) return `${mode(s)}:${sha256(readdirSync(abs, { withFileTypes: true }).map((e) => `${e.name}\0${type(e)}`).toSorted().join('\n'))}`;
    return s.isFile() ? `${mode(s)}:${sha256(readFileSync(abs))}${leads(abs)}` : `? not a file: ${path}`;
  } catch (e) { return `? ${e instanceof Error ? e.message : String(e)}`; }
}
