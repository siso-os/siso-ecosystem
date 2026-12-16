// The work-tree key siso-check's verdict cache is held to: a cheap stat key over every non-ignored file, and a content
// key recomputed only when the stat key moved, so a touch (same bytes, new mtime) keeps the cache and an edit does not.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { listFiles } from './glob.ts';
import { sha256 as sha, TREE_SKIP } from './state.ts';

/** Every non-ignored file under root, sorted, as posix paths. */
export const listTree = (root: string): string[] => listFiles(root, (n) => TREE_SKIP.has(n), 'tree');

export interface TreeKey { readonly stat: string; readonly content: string }

/** The stat key is cheap; the content key is computed only when the stat key differs from the cached one. */
export function treeKey(root: string, cached: TreeKey | null): TreeKey {
  const files = listTree(root);
  const stat = sha(files.map((f) => { const s = statSync(join(root, f)); return `${f}\0${s.size}\0${s.mtimeMs}`; }).join('\n'));
  if (cached && cached.stat === stat) return cached;
  return { stat, content: sha(files.map((f) => `${f}\0${sha(readFileSync(join(root, f)))}`).join('\n')) };
}
