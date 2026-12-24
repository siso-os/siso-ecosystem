// knip's cache keeps, for each file, where its imports lead, and drops that only when the file itself changes. A file that is deleted
// leaves its importers as they were, so knip goes on saying the import is fine. The cache is therefore kept only while the set of
// files and everything that decides how an import resolves are the same: one file more or less starts it over.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { writeFileWhole } from '../contract/contract.api.ts';

export const knipCacheDir = (kind: 'full' | 'production'): string => `.out/knip-cache/${kind}`;
const SETTLES = /^(?:package(?:-lock)?|knip|tsconfig[\w.-]*)\.jsonc?$/;

/** What the kept answers rest on besides each file's own text; null outside git, where the files cannot be listed. */
function restsOn(repo: string): string | null {
  const ls = (...flags: string[]): string[] | null => {
    const r = spawnSync('git', ['ls-files', '-z', ...flags], { cwd: repo, encoding: 'utf8', maxBuffer: 64 << 20 });
    return r.status === 0 ? r.stdout.split('\0').filter((f) => f !== '') : null;
  };
  const known = ls('--cached', '--others', '--exclude-standard'), gone = ls('--deleted');
  if (known === null || gone === null) return null;
  const away = new Set(gone), h = createHash('sha256');
  for (const f of [...new Set(known)].filter((x) => !away.has(x)).toSorted()) {
    h.update(`${f}\0`);
    const p = join(repo, f);
    if (SETTLES.test(basename(f)) && existsSync(p)) h.update(readFileSync(p));
  }
  const installed = join(repo, 'node_modules/.package-lock.json');
  return h.update(existsSync(installed) ? readFileSync(installed) : 'nothing installed').digest('hex');
}

/** The arguments that give knip its cache for this tree, after dropping one that no longer holds; none when that cannot be told. */
export function knipCache(repo: string, kind: 'full' | 'production'): string[] {
  const dir = knipCacheDir(kind), mark = join(repo, dir, 'rests-on'), now = restsOn(repo);
  if (now === null || !existsSync(mark) || readFileSync(mark, 'utf8') !== now) rmSync(join(repo, dir), { recursive: true, force: true });
  if (now === null) return [];
  writeFileWhole(mark, now);
  return ['--cache', '--cache-location', dir];
}
