// Minimal recursive file lister (Node built-ins only). Paths come back repo-relative with forward slashes, sorted, so
// every gate that reads a tree is deterministic across machines.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export const DEFAULT_SKIP_DIRS: readonly string[] = ['node_modules', '.git', '.out', 'dist', 'build', 'coverage'];

export interface WalkOptions {
  readonly skipDirs?: readonly string[];
  readonly extensions?: readonly string[];
}

export function listFiles(root: string, options: WalkOptions = {}): string[] {
  const skip = new Set(options.skipDirs ?? DEFAULT_SKIP_DIRS);
  const exts = options.extensions;
  const out: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) visit(abs);
      } else if (entry.isFile()) {
        if (exts === undefined || exts.some((e) => entry.name.endsWith(e))) out.push(relative(root, abs).split(sep).join('/'));
      }
    }
  };
  visit(root);
  return out.toSorted();
}

/** Reads every listed file into a path -> text map. */
export function readTree(root: string, options: WalkOptions = {}): Map<string, string> {
  const tree = new Map<string, string>();
  for (const rel of listFiles(root, options)) tree.set(rel, readFileSync(join(root, rel), 'utf8'));
  return tree;
}
