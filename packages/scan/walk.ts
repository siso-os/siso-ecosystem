// Lists a repo's files once, honouring every .gitignore on the way down (and .git/info/exclude), plus config excludes.
// Symlinks are not followed. Paths are repo-relative with `/`.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { globMatcher, isIgnored, parseGitignore } from './glob.ts';
import type { IgnoreRule } from './glob.ts';

export interface WalkOptions {
  /** Extra globs never walked (a directory glob prunes the whole subtree). */
  readonly exclude?: readonly string[];
}

const ALWAYS_SKIP = new Set(['.git', 'node_modules']);

function readRules(abs: string, base: string): IgnoreRule[] {
  try {
    return parseGitignore(readFileSync(abs, 'utf8'), base);
  } catch {
    return [];
  }
}

/** The same list out of one that git made: without what `exclude` names, or a folder that it names. */
export function listedBut(listed: readonly string[], exclude: readonly string[]): string[] {
  const excluded = globMatcher(exclude), dirs = new Map<string, boolean>([['', false]]);
  const inside = (dir: string): boolean => {
    const known = dirs.get(dir);
    if (known !== undefined) return known;
    const out = inside(dir.slice(0, Math.max(0, dir.lastIndexOf('/')))) || excluded(dir) || excluded(`${dir}/`);
    dirs.set(dir, out);
    return out;
  };
  return listed.filter((p) => !inside(p.slice(0, Math.max(0, p.lastIndexOf('/')))) && !excluded(p));
}

export function walk(root: string, options: WalkOptions = {}): string[] {
  const excluded = globMatcher(options.exclude ?? []);
  const files: string[] = [];
  const rootRules = [...readRules(join(root, '.git', 'info', 'exclude'), ''), ...readRules(join(root, '.gitignore'), '')];
  const visit = (rel: string, rules: IgnoreRule[]): void => {
    const abs = rel ? join(root, rel) : root;
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch (error) {
      // A directory that vanished or is unreadable mid-walk holds nothing to scan; any other failure is real.
      if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'ENOTDIR')) return;
      throw error;
    }
    let here = rules;
    if (rel && entries.some((e) => e.name === '.gitignore' && e.isFile())) here = [...rules, ...readRules(join(abs, '.gitignore'), rel)];
    for (const e of entries) {
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (ALWAYS_SKIP.has(e.name) || isIgnored(here, path, true) || excluded(path) || excluded(`${path}/`)) continue;
        visit(path, here);
      } else if (e.isFile()) {
        if (isIgnored(here, path, false) || excluded(path)) continue;
        files.push(path);
      }
    }
  };
  visit('', rootRules);
  return files.toSorted();
}
