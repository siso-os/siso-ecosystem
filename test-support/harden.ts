// Shared by the hardening suites (hooks, bypass battery, kit, survivors and locks): throwaway git repos under
// /tmp/harden-*, committed with a fixed identity and date (nothing reads the user's git config or the clock), and the
// score files each suite writes from what it actually counted (.out/scores/<suite>.json), never a claimed number.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ROOT } from './harness.ts';

const GIT_ENV: Readonly<Record<string, string>> = {
  GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test',
  GIT_AUTHOR_DATE: '2026-12-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-12-01T00:00:00Z', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
};

/** `git -C repo ...args`; throws with git's stderr on a non-zero exit. */
export function git(repo: string, args: readonly string[]): string {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, ...GIT_ENV }, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${repo}: ${r.stderr}`);
  return r.stdout;
}

export function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, body] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
  }
}

export interface RepoOptions { readonly commit?: boolean; readonly forceAdd?: readonly string[] }

/** A new repo under /tmp/harden-<tag>-XXXX holding `files`, committed once unless commit is false. */
export function makeRepo(tag: string, files: Readonly<Record<string, string>>, opts: RepoOptions = {}): string {
  const repo = mkdtempSync(`/tmp/harden-${tag}-`);
  writeFiles(repo, files);
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['add', '--', '.']);
  for (const f of opts.forceAdd ?? []) git(repo, ['add', '-f', '--', f]);
  if (opts.commit !== false) git(repo, ['commit', '-q', '-m', 'fixture', '--no-gpg-sign']);
  return repo;
}

export function removeRepo(path: string): void {
  if (path.startsWith('/tmp/harden-')) rmSync(path, { recursive: true, force: true });
}

const SCORE_DIR = join(ROOT, '.out', 'scores');

/** What a suite measured, written where the score report reads it. */
export function recordScore(suite: string, data: Readonly<Record<string, unknown>>): void {
  mkdirSync(SCORE_DIR, { recursive: true });
  writeFileSync(join(SCORE_DIR, `${suite}.json`), `${JSON.stringify({ suite, ...data }, null, 2)}\n`);
}
