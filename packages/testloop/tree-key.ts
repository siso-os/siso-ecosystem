// The work-tree key siso-check's verdict cache is held to: a cheap stat key over every non-ignored file, and a content
// key recomputed only when the stat key moved, so a touch (same bytes, new mtime) keeps the cache and an edit does not.
import { readFileSync, statSync, type Stats } from 'node:fs';
import { resolve } from 'node:path';
import { listFiles } from './glob.ts';
import { sha256 as sha, TREE_SKIP } from './state.ts';

/** Every non-ignored file under root, sorted, as posix paths. */
export const listTree = (root: string): string[] => listFiles(root, (n) => TREE_SKIP.has(n), 'tree');

export interface TreeKey { readonly stat: string; readonly content: string }

const MAX_STAMP_CACHE = 50_000;
type FileStamp = readonly [number, number, number, number, string];
const stampCache = new Map<string, FileStamp>();

function fileHash(abs: string, s: Stats): string {
  const old = stampCache.get(abs);
  if (old && old[0] === s.size && old[1] === s.mtimeMs && old[2] === s.ctimeMs && old[3] === s.ino) return old[4];
  const digest = sha(readFileSync(abs));
  if (stampCache.size > MAX_STAMP_CACHE) stampCache.clear();
  stampCache.set(abs, [s.size, s.mtimeMs, s.ctimeMs, s.ino, digest]);
  return digest;
}

/** The stat key is cheap; the content key is computed only when the stat key differs from the cached one. */
export function treeKey(root: string, cached: TreeKey | null): TreeKey {
  const files = listTree(root);
  const stats = files.map((f) => {
    const abs = resolve(root, f);
    return { f, abs, s: statSync(abs) };
  });
  const stat = sha(stats.map(({ f, s }) => `${f}\0${s.size}\0${s.mtimeMs}`).join('\n'));
  if (cached && cached.stat === stat) return cached;
  return { stat, content: sha(stats.map(({ f, abs, s }) => `${f}\0${fileHash(abs, s)}`).join('\n')) };
}
