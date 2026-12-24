// One name for everything a copy of the repo holds: the same name means the same bytes under the same paths.
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from './equivalence.ts';
import { DEFAULT_SKIP_COPY } from './fast-clone.ts';

/** Tools a repo keeps beside its code (a CI checkout of the kit is a whole repo): linked into each copy, never copied. */
export const LINKED = ['node_modules', '.bedrock', '.siso-kit'] as const;
export const SKIP_COPY: ReadonlySet<string> = new Set([...DEFAULT_SKIP_COPY, ...LINKED]);

/** Every file the copy holds (the skip names count at the top level only, as in fastClone), with its content hash or
 *  symlink target, sorted by path. */
export function treeHashes(root: string, rel = ''): [string, string][] {
  return readdirSync(rel === '' ? root : join(root, rel)).toSorted().flatMap((name): [string, string][] => {
    if (rel === '' && SKIP_COPY.has(name)) return [];
    const r = rel === '' ? name : `${rel}/${name}`, st = lstatSync(join(root, r));
    if (st.isDirectory()) return treeHashes(root, r);
    if (st.isSymbolicLink()) return [[r, `link:${readlinkSync(join(root, r))}`]];
    return st.isFile() ? [[r, sha256(readFileSync(join(root, r)))]] : [];
  });
}
export const treeSha = (root: string): string => sha256(JSON.stringify(treeHashes(root)));
