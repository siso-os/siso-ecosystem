// Test discovery with node --test's own glob semantics, so siso-test runs exactly the files `npm test` runs:
// `**` crosses directories, `*` and `?` stay inside one segment, a segment that starts with a dot is matched only by
// a pattern segment that starts with one, and node_modules is never entered (both checked against node 22.23).
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

/** The globs in siso-bedrock's package.json `test` script: the default when a repo names none. */
export const DEFAULT_GLOBS: readonly string[] = [
  'packages/**/*.test.ts', 'packs/**/*.test.ts', 'bin/**/*.test.ts', '.agents/**/*.test.ts',
  'test-support/**/*.test.ts', 'evals/**/*.test.ts', 'specs/**/*.test.ts', 'test/*.test.ts',
];

const escapeRx = (s: string): string => s.replace(/[.+^${}()|[\]\\]/g, '\\$&');

export function globRx(glob: string): RegExp {
  const parts = glob.split('/');
  let rx = '';
  for (const [i, part] of parts.entries()) {
    const last = i === parts.length - 1;
    if (part === '**') {
      rx += last ? '(?:[^/.][^/]*(?:/[^/.][^/]*)*)?' : '(?:[^/.][^/]*/)*';
      continue;
    }
    const seg = escapeRx(part).replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
    rx += `${part.startsWith('.') ? '' : '(?!\\.)'}${seg}${last ? '' : '/'}`;
  }
  return new RegExp(`^${rx}$`);
}

/** Every file under root as a sorted posix path, never descending into a directory `skipDir` names. */
export function listFiles(root: string, skipDir: (name: string) => boolean, mode: 'files' | 'tree' | 'portable' = 'files'): string[] {
  const out: string[] = [];
  const visit = (rel: string): void => {
    for (const e of readdirSync(rel ? join(root, rel) : root, { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      // Across worktrees .git can be a machine-specific pointer file. Include empty directories for traced I/O.
      if (mode === 'tree' && skipDir(e.name)) continue;
      if (mode === 'portable') {
        if (e.name === '.git') continue;
        if (e.isDirectory()) out.push(`${p}/`);
        if (e.isSymbolicLink() && !skipDir(e.name)) out.push(`${p}//`);
      }
      if (e.isDirectory()) {
        if (!skipDir(e.name)) visit(p);
      } else if (e.isFile()) out.push(p);
    }
  };
  visit('');
  return out.toSorted();
}

const DISCOVERY_SKIP: ReadonlySet<string> = new Set(['node_modules', '.git', '.out']);
export function discover(root: string, globs: readonly string[]): string[] {
  const rxs = globs.map(globRx);
  return listFiles(root, (n) => DISCOVERY_SKIP.has(n)).filter((p) => rxs.some((rx) => rx.test(p)));
}
