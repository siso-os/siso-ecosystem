// Hash paths and bytes once for both provers. Keep this below flywheel to avoid a dependency cycle.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

/** `**` crosses directories, `*` and `?` do not. */
export function globRx(glob: string): RegExp {
  const body = glob.split('**/').map((part) => part.split('**').map((p) => p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')).join('.*')).join('(?:.*/)?');
  return new RegExp(`^${body}$`);
}
export const matchesAny = (path: string, globs: readonly string[]): boolean => globs.some((g) => globRx(g).test(path));

const SKIP = new Set(['.git', 'node_modules']);
/** Every file under root as a sorted posix relative path. */
export function walk(root: string, skip: ReadonlySet<string> = SKIP): string[] {
  const out: string[] = [];
  const visit = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(e.name)) continue;
      const abs = join(dir, e.name);
      if (e.isDirectory()) visit(abs);
      else if (e.isFile()) out.push(relative(root, abs).split(sep).join('/'));
    }
  };
  visit(root);
  return out.toSorted();
}

/** One walk per read-only batch. Discard both the tree and any content hashes before running a verifier. */
export function inputsSha(root: string, globs: readonly string[], tree: readonly string[] = walk(root), hashes?: Map<string, string>) {
  const filters = globs.map(globRx);
  const mine = tree.filter((p) => filters.some((r) => r.test(p)));
  const digest = (p: string): string => {
    const file = join(root, p), hit = hashes?.get(file);
    if (hit !== undefined) return hit;
    const value = sha256(readFileSync(file));
    hashes?.set(file, value);
    return value;
  };
  return { files: mine.length, sha256: sha256(mine.map((p) => `${digest(p)} ${p}`).join('\n')) };
}
