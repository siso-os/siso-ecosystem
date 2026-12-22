// The features a change must prove again: one of its files, its own feature-map row or one of its planted mutants
// differs from the commit where HEAD left `base`. Git that cannot answer is an error, never "nothing changed".
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok, type Parsed } from '../../contract/index.ts';
import { isRecord, parseJson, type Feature } from '../../contract/contract.api.ts';
import { globRx } from './inputs.ts';

/** Each row of `key` in a registry's text, by id, as text to compare; an unreadable registry has no rows. */
function rowsById(text: string, key: string): ReadonlyMap<string, string> {
  try {
    const raw = parseJson(text), rows = isRecord(raw) ? raw[key] : undefined;
    return new Map((Array.isArray(rows) ? rows : []).filter(isRecord).map((r) => [String(r['id']), JSON.stringify(r)]));
  } catch (e) { if (e instanceof SyntaxError) return new Map(); throw e; }
}

export function changedFeatures(repo: string, base: string, features: readonly Feature[]): Parsed<Feature[]> {
  const git = (...args: string[]): { readonly ok: boolean; readonly out: string; readonly why: string } => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });
    return { ok: r.status === 0, out: r.stdout ?? '', why: (r.stderr || String(r.error ?? '')).trim() };
  };
  const from = git('merge-base', base, 'HEAD');
  if (!from.ok) return err(`--changed ${base}: no common commit with HEAD (${from.why})`);
  const at = from.out.trim();
  // The work tree, not HEAD: `siso ship` proves what is about to be committed. In CI the two are the same.
  const lists = [git('diff', '--name-only', '--no-renames', '-z', at), git('ls-files', '-z', '--others', '--exclude-standard')];
  const failed = lists.find((l) => !l.ok);
  if (failed) return err(`--changed ${base}: ${failed.why}`);
  const files = lists.flatMap((l) => l.out.split('\0')).filter(Boolean);
  const differs = (file: string, key: string): ((id: string) => boolean) => {
    const was = rowsById(git('show', `${at}:${file}`).out, key), now = rowsById(readFileSync(join(repo, file), 'utf8'), key);
    return (id) => was.get(id) !== now.get(id);
  };
  const row = differs('feature-map.json', 'features'), mutant = differs('mutants.json', 'mutants');
  return ok(features.filter((f) => {
    const mine = f.paths.map(globRx);
    return row(f.id) || f.planted.some(mutant) || files.some((p) => mine.some((g) => g.test(p)));
  }));
}
