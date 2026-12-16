// Reuse a parsed graph only while the commit and every visible edit still match.
// A path-only cache misses two saves of the same file. Include its bytes and mode.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '../contract/contract.api.ts';

export interface Snapshot {
  readonly head: string;
  readonly base: string;
  readonly key: string;
  readonly dirty: boolean;
  readonly files: string[];
  readonly unsafe: string[];
}

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['--no-optional-locks', '-C', root, ...args], {
    encoding: 'utf8', maxBuffer: 64 << 20, timeout: 10_000, stdio: 'pipe',
    env: { PATH: process.env['PATH'], TZ: 'UTC', GIT_TERMINAL_PROMPT: '0' },
  });
}
export function repoRoot(dir: string): string {
  const root = realpathSync(dir);
  if (realpathSync(git(root, 'rev-parse', '--show-toplevel').trimEnd()) !== root) throw new Error('use the Git worktree root');
  return root;
}
const commit = (root: string, ref: string) => git(root, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim();

export function snapshot(root: string, baseRef: string): Snapshot {
  const head = commit(root, 'HEAD'), base = baseRef === 'HEAD' ? head : commit(root, baseRef);
  const changes = new Set<string>(), dirty = new Set<string>(), unsafe = new Set<string>();
  function add(status: string, file: string, local: boolean): void {
    if (!file || file.includes('\uFFFD')) throw new Error('invalid Git path');
    changes.add(file);
    if (local) dirty.add(file);
    if (status !== 'M' && status !== 'A') unsafe.add(file);
  }
  function diff(revisions: string[], local: boolean): string {
    const raw = git(root, 'diff', '--no-ext-diff', '--no-renames', '--raw', '--no-abbrev', '-z', ...revisions, '--');
    const fields = raw.split('\0');
    for (let i = 0; i < fields.length - 1; i += 2) {
      const [before, after, , , status] = (fields[i] ?? '').split(' ');
      const file = fields[i + 1] ?? '';
      if (!before?.startsWith(':') || !after || !status) throw new Error('invalid Git change record');
      add(status, file, local);
      if (![before.slice(1), after].every(mode => /^(100644|100755|000000)$/.test(mode))) unsafe.add(file);
    }
    return raw;
  }
  if (head !== base) diff([base + '...' + head], false);
  diff([head], true);
  // Include staged paths even if the worktree was restored or a staged addition removed.
  const staged = diff(['--cached', head], true);
  for (const f of git(root, 'ls-files', '--others', '--exclude-standard', '-z').split('\0')) if (f) add('A', f, true);
  const edits = [...dirty].toSorted().map(file => {
    const path = join(root, file);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) { unsafe.add(file); return [file, 'missing']; }
    if (stat.isSymbolicLink()) { unsafe.add(file); return [file, 'link', readlinkSync(path)]; }
    if (!stat.isFile()) throw new Error('unreadable worktree input');
    return [file, stat.mode, sha256(readFileSync(path))];
  });
  const files = [...changes].toSorted();
  const key = sha256(JSON.stringify([base, head, files, edits, staged]));
  return { head, base, files, dirty: edits.length > 0 || staged !== '', unsafe: [...unsafe], key };
}
