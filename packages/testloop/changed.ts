// --changed: the paths git reports as different from a base (staged, unstaged and untracked), and the test files
// they reach. A test is affected when it changed, when a file in its import closure or its last traced inputs changed,
// when it is keyed on the whole tree and anything outside the generated directories changed, or when a manifest's
// resolving part changed (a lockfile, or package.json dependencies/engines/exports; not its version or scripts).
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { manifestCore } from './parse.ts';
import { TREE_SKIP } from './state.ts';

export const MANIFESTS: readonly string[] = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'npm-shrinkwrap.json'];

export interface Changed { readonly paths: readonly string[]; readonly manifests: boolean }
export function changedPaths(root: string, base: string): Changed | { readonly error: string } {
  const git = (args: string[]): { ok: boolean; out: string } => {
    const r = spawnSync('git', ['--no-optional-locks', ...args], {
      cwd: root, encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    return { ok: r.status === 0, out: r.status === 0 ? r.stdout : r.stderr || r.error?.message || '' };
  };
  const diff = git(['diff', '--no-renames', '--name-only', '-z', '--relative', base, '--']);
  if (!diff.ok) return { error: `git diff ${base} failed: ${diff.out.trim()}` };
  const untracked = git(['ls-files', '--others', '--exclude-standard', '-z']);
  if (!untracked.ok) return { error: `git ls-files failed: ${untracked.out.trim()}` };
  const paths = [...new Set(`${diff.out}${untracked.out}`.split('\0').filter(Boolean))].toSorted();
  const now = (m: string): string | null => (existsSync(join(root, m)) ? readFileSync(join(root, m), 'utf8') : null);
  const was = (m: string): string | null => { const r = git(['show', `${base}:./${m}`]); return r.ok ? r.out : null; };
  const manifests = MANIFESTS.some((m) => paths.includes(m) && manifestCore(m, was(m)) !== manifestCore(m, now(m)));
  return { paths, manifests };
}

// Metadata consumers can declare a file or its directory. A resolution change still reaches every test.
export function metadataGroup(path: string): string | null {
  if (path === 'package.json') return path;
  return /^(docs\/(?:flywheel(?=\/RUN-)|proof|receipts))\/[^/]+\.json$/.exec(path)?.[1] ?? null;
}

export interface Reach {
  readonly file: string; readonly closure: readonly string[]; readonly traced: readonly string[]; readonly tree: boolean;
  readonly declared?: readonly string[];
}

export function affected(r: Reach, changed: ReadonlySet<string>, manifests: boolean): boolean {
  if (manifests || changed.has(r.file)) return true;
  if (r.closure.some((p) => changed.has(p)) || r.traced.some((p) => changed.has(p))) return true;
  return [...changed].some((p) => {
    const group = metadataGroup(p);
    if (group && r.declared) return r.declared.includes(group) || r.traced.includes(group);
    return r.tree && !TREE_SKIP.has(p.split('/')[0] ?? '');
  });
}

/** The sibling tests of a source file: itself if a test, `<base>.test.ts` beside it or in ../test/, else package `<pkg>.test.ts`. */
export function siblingTests(repo: string, file: string): string[] {
  if (file.endsWith('.test.ts')) return [file];
  const base = basename(file).replace(/\.ts$/, '');
  const direct = [join(dirname(file), `${base}.test.ts`), join(dirname(file), '..', 'test', `${base}.test.ts`)].filter((p) => existsSync(join(repo, p)));
  if (direct.length > 0) return direct;
  const pkg = /^packages\/([^/]+)\//.exec(file)?.[1];
  if (!pkg) return [];
  const pkgTest = join('packages', pkg, `${pkg}.test.ts`);
  return existsSync(join(repo, pkgTest)) ? [pkgTest] : [];
}

/** Code files the work tree changed or added (git status, both sides of renames), or null outside a git tree. */
export function changedFiles(repo: string): string[] | null {
  const r = spawnSync('git', ['--no-optional-locks', '-C', repo, 'status', '--porcelain=v1', '--no-renames', '-z', '--untracked-files=all'], {
    encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  if (r.status !== 0) return null;
  const parts = r.stdout.split('\0');
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] ?? '';
    if (entry.length < 4) continue;
    const path = entry.slice(3);
    if (/\.(?:[cm]?ts|tsx)$/.test(path)) out.push(path);
  }
  return out.toSorted();
}
