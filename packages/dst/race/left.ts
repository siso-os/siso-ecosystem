// What a program leaves on disk. Everything under its tree is looked over before and after; what changed is compared by content,
// then put back, so that the next one starts from the same place.
import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { field, sha256 } from '../../contract/contract.api.ts';
import type { Stats } from 'node:fs';
import type { Left } from './race.core.ts';

const SKIP: ReadonlySet<string> = new Set(['.git', 'node_modules']);
export type Look = ReadonlyMap<string, string>;

export function look(tree: string): Look {
  const seen = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(e.name)) continue;
      const path = join(dir, e.name);
      if (e.isDirectory()) { seen.set(relative(tree, path), 'a folder'); walk(path); continue; }
      const s = lstatSync(path, { bigint: true });
      seen.set(relative(tree, path), `${s.size} ${s.mtimeNs} ${s.mode} ${s.ino}`);
    }
  };
  walk(tree);
  return seen;
}

/** null when nothing is there, also when what should hold it is a file by now. */
const stat = (path: string): Stats | null => {
  try { return lstatSync(path); } catch (e) { if (field(e, 'code') === 'ENOENT' || field(e, 'code') === 'ENOTDIR') return null; throw e; }
};
const print = (root: string, file: string, own: string): string | null => {
  const path = join(root, file), s = stat(path);
  if (!s) return null;
  if (s.isSymbolicLink()) return `a link to ${readlinkSync(path).replaceAll(own, '<tree>')}`;
  if (!s.isFile()) return s.isDirectory() ? 'a folder' : 'neither file nor link';
  return `${(s.mode & 0o777).toString(8)} ${sha256(readFileSync(path, 'latin1').replaceAll(own, '<tree>')).slice(0, 16)}`;
};

/** The files and folders that are not what they were, put back as `pristine` has them once all their fingerprints are taken. A folder
 *  counts: left standing, it would make the next run's `mkdir` fail, and today's second run would no longer be its first. */
export function leftBehind(tree: string, before: Look, pristine: string): Left {
  const now = look(tree), left = new Map<string, string>();
  for (const file of [...new Set([...before.keys(), ...now.keys()])].toSorted()) {
    if (before.get(file) === now.get(file)) continue;
    const mine = print(tree, file, tree);
    if (mine !== print(pristine, file, tree)) left.set(file, mine ?? '(gone)');
  }
  for (const file of left.keys()) rmSync(join(tree, file), { recursive: true, force: true });
  // Sorted, so a folder is back before what is in it.
  for (const file of left.keys()) {
    const from = join(pristine, file), was = stat(from);
    if (was?.isDirectory()) mkdirSync(join(tree, file));
    else if (was) cpSync(from, join(tree, file), { verbatimSymlinks: true, preserveTimestamps: true });
  }
  return left;
}
