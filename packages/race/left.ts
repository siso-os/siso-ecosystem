// What a program leaves on disk. Everything under its tree is looked over before and after; what changed is compared by content,
// then put back, so that the next one starts from the same place.
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { sha256 } from '../contract/contract.api.ts';
import type { Left } from './race.core.ts';

const SKIP: ReadonlySet<string> = new Set(['.git', 'node_modules']);
export type Look = ReadonlyMap<string, string>;

export function look(tree: string): Look {
  const seen = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(e.name)) continue;
      const path = join(dir, e.name);
      if (e.isDirectory()) { walk(path); continue; }
      const s = lstatSync(path, { bigint: true });
      seen.set(relative(tree, path), `${s.size} ${s.mtimeNs} ${s.mode} ${s.ino}`);
    }
  };
  walk(tree);
  return seen;
}

const print = (root: string, file: string, own: string): string | null => {
  const path = join(root, file), s = lstatSync(path, { throwIfNoEntry: false });
  if (!s) return null;
  if (s.isSymbolicLink()) return `a link to ${readlinkSync(path).replaceAll(own, '<tree>')}`;
  if (!s.isFile()) return 'neither file nor link';
  return `${(s.mode & 0o777).toString(8)} ${sha256(readFileSync(path, 'latin1').replaceAll(own, '<tree>')).slice(0, 16)}`;
};

/** The files that are not what they were, put back as `pristine` has them once their fingerprints are taken. */
export function leftBehind(tree: string, before: Look, pristine: string): Left {
  const now = look(tree), left = new Map<string, string>();
  for (const file of new Set([...before.keys(), ...now.keys()])) {
    if (before.get(file) === now.get(file)) continue;
    const mine = print(tree, file, tree);
    if (mine === print(pristine, file, tree)) continue;
    left.set(file, mine ?? '(gone)');
    const to = join(tree, file), from = join(pristine, file);
    rmSync(to, { force: true });
    if (existsSync(from)) { mkdirSync(dirname(to), { recursive: true }); cpSync(from, to, { verbatimSymlinks: true, preserveTimestamps: true }); }
  }
  return left;
}
