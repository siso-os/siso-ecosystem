import { execFileSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, readdirSync, realpathSync, symlinkSync, readlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

// An inherited Git hook environment must not point a test at the caller's index.
export function environment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, TZ: 'UTC', NO_COLOR: '1' };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_') || key === 'NODE_TEST_CONTEXT' || key === 'FORCE_COLOR') delete env[key];
  return env;
}

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: repo, env: environment(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, maxBuffer: 64 * 1024 * 1024,
  });
}

export function rootOf(repo: string): string {
  try {
    return git(repo, 'rev-parse', '--show-toplevel').trimEnd();
  } catch {
    throw new Error(`expected a Git working tree at "${repo}"`);
  }
}

export function commit(repo: string, ref: string): string {
  if (!/^[\w][\w./~^-]*$/.test(ref) || ref.includes('..')) throw new Error('invalid Git revision');
  try {
    return git(repo, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).trim();
  } catch {
    throw new Error(`unknown commit "${ref}" — check the branch and commit history`);
  }
}

function inside(root: string, file: string): boolean {
  const rel = relative(root, file);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

function workingCopy(repo: string, dest: string): void {
  const paths = git(repo, 'ls-files', '--cached', '--others', '--exclude-standard', '-z').split('\0');
  for (const file of paths) {
    if (!file) continue;
    const source = join(repo, file), target = join(dest, file);
    const stat = lstatSync(source, { throwIfNoEntry: false });
    if (!stat) continue;
    if (realpathSync(dirname(source)) !== dirname(source)) throw new Error('working copy contains a linked parent');
    mkdirSync(dirname(target), { recursive: true });
    if (stat.isFile()) copyFileSync(source, target);
    else if (stat.isSymbolicLink()) symlinkSync(readlinkSync(source), target);
    else throw new Error('unsupported working copy entry');
  }
}

export function snapshot(repo: string, dest: string, sha: string | null): void {
  mkdirSync(dest);
  if (sha === null) workingCopy(repo, dest);
  else {
    const archive = `${dest}.tar`;
    git(repo, 'archive', '--format=tar', `--output=${archive}`, sha);
    execFileSync('tar', ['-xf', archive, '-C', dest], { timeout: 60_000 });
  }
  for (const entry of readdirSync(dest, { recursive: true, withFileTypes: true })) {
    if (entry.isSymbolicLink() && !inside(dest, realpathSync(join(entry.parentPath, entry.name)))) {
      throw new Error('link escapes the snapshot');
    }
  }
  const deps = join(repo, 'node_modules');
  const depsStat = lstatSync(deps, { throwIfNoEntry: false });
  if (depsStat?.isDirectory() && !lstatSync(join(dest, 'node_modules'), { throwIfNoEntry: false })) {
    symlinkSync(deps, join(dest, 'node_modules'), 'dir');
  }
}

// Never follow a link when reading a test or creating its destination.
function testPath(root: string, file: string): string {
  const path = resolve(root, file);
  if (!file || isAbsolute(file) || !inside(root, path) || file.split(/[\\/]/).includes('..')) throw new Error('invalid test path');
  let part = path;
  while (part !== root) {
    if (lstatSync(part, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('linked test path');
    part = dirname(part);
  }
  return path;
}

export function addTest(head: string, base: string, file: string): void {
  const source = testPath(head, file), target = testPath(base, file);
  if (!lstatSync(source, { throwIfNoEntry: false })?.isFile()) throw new Error(`expected a test file at "${file}"`);
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw new Error(`cannot replace non-file test path "${file}"`);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
}
