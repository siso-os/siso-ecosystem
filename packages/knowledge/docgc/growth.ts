// growth: total markdown bytes in scope now against the tree of the last commit 30 days before --now. Over 10% is a
// finding pinned on the file that grew most; over 5% a warning. No commit that old (or no markdown in scope then) is a
// warning, since there is nothing to grow from. Paths in the old tree are classified exactly as files on disk are.
import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { Finding } from './checks.ts';

export interface Grew { readonly finding: Finding | null; readonly warning: string | null; readonly bytesNow: number; readonly bytesThen: number | null }
export type Growth = Grew | { readonly error: string };

export const FAIL_PCT = 10;
export const WARN_PCT = 5;
export const WINDOW_DAYS = 30;

function treeBlobs(out: string, inScope: (file: string) => boolean): [string, string][] {
  const matched: [string, string][] = [];
  for (const entry of out.split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const path = entry.slice(tab + 1);
    if (!inScope(path)) continue;
    const m = /^\d+ blob (\w+)$/.exec(entry.slice(0, tab));
    if (m?.[1]) matched.push([path, m[1]]);
  }
  return matched;
}

/** Measures only in-scope blob sizes via `ls-tree -z` (no `-l`) + `cat-file --batch-check`, skipping all other blobs. */
function scopedBlobSizes(root: string, sha: string, inScope: (file: string) => boolean): Map<string, number> | { readonly error: string } {
  const tree = spawnSync('git', ['--no-optional-locks', 'ls-tree', '-r', '-z', sha], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
  if (tree.status !== 0) return { error: `git ls-tree ${sha} failed: ${(tree.stderr ?? '').trim()}` };
  const matched = treeBlobs(tree.stdout, inScope);
  const then = new Map<string, number>();
  if (!matched.length) return then;
  const oids = [...new Set(matched.map(([, oid]) => oid))];
  const cat = spawnSync('git', ['--no-optional-locks', 'cat-file', '--batch-check=%(objectsize)'], {
    cwd: root,
    encoding: 'utf8',
    input: `${oids.join('\n')}\n`,
    maxBuffer: 64 << 20,
  });
  if (cat.status !== 0) return { error: `git cat-file failed: ${(cat.stderr ?? '').trim()}` };
  const lines = cat.stdout.split('\n');
  const oidSizes = new Map<string, number>();
  for (let i = 0; i < oids.length; i++) {
    const oid = oids[i] ?? '';
    const raw = lines[i] ?? '';
    if (!/^\d+$/.test(raw)) return { error: `git cat-file returned unexpected size "${raw}" for ${oid}` };
    oidSizes.set(oid, Number(raw));
  }
  for (const [path, oid] of matched) then.set(path, oidSizes.get(oid) ?? 0);
  return then;
}

export function growth(root: string, now: string, files: readonly string[], inScope: (file: string) => boolean): Growth {
  const sizes = new Map(files.map((f) => [f, statSync(join(root, f)).size]));
  const bytesNow = [...sizes.values()].reduce((n, b) => n + b, 0);
  const before = new Date(Date.parse(`${now}T00:00:00Z`) - WINDOW_DAYS * 86_400_000).toISOString();
  const rev = spawnSync('git', ['--no-optional-locks', 'rev-list', '-1', `--before=${before}`, 'HEAD'], { cwd: root, encoding: 'utf8' });
  if (rev.status !== 0) return { error: `git rev-list failed: ${(rev.stderr ?? '').trim()}` };
  const sha = rev.stdout.trim();
  if (!sha) return { finding: null, warning: `growth: no commit on or before ${before.slice(0, 10)}, nothing to compare`, bytesNow, bytesThen: null };
  const then = scopedBlobSizes(root, sha, inScope);
  if ('error' in then) return then;
  const bytesThen = [...then.values()].reduce((n, b) => n + b, 0);
  if (!bytesThen) return { finding: null, warning: `growth: no markdown in scope at ${sha.slice(0, 12)}, nothing to compare`, bytesNow, bytesThen };
  const pct = ((bytesNow - bytesThen) / bytesThen) * 100;
  const what = `markdown in scope grew ${pct.toFixed(1)}% in ${WINDOW_DAYS} days (${bytesThen} -> ${bytesNow} bytes since ${sha.slice(0, 12)})`;
  if (pct <= FAIL_PCT) return { finding: null, warning: pct > WARN_PCT ? `growth: ${what} (warn at ${WARN_PCT}%)` : null, bytesNow, bytesThen };
  const [file = '.', delta = 0] = [...sizes]
    .map(([f, b]): [string, number] => [f, b - (then.get(f) ?? 0)])
    .toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0] ?? [];
  const finding: Finding = {
    code: 'growth', file, line: 1,
    message: `${what}; this file grew most (+${delta} bytes)`,
    fix: `distill or retire inbox docs until the ${WINDOW_DAYS}-day growth is under ${FAIL_PCT}%`,
  };
  return { finding, warning: null, bytesNow, bytesThen };
}
