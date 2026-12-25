// The test named for each planted mistake, and which names a commit may have made wrong: those of a mistake whose row, file, test or name
// it changed.
import { spawnSync } from 'node:child_process';
import { relative, sep } from 'node:path';
import { isRecord, parseJson, readJsonFile } from '../../contract/contract.api.ts';

/** Names by mistake: from a list's rows `{ "id": .., "by": test name }`, or from an object of names by id. The repo keeps rows, for `id: name`
 *  reads like keys and their secrets to a scanner. A list that is missing or unreadable names none. */
export function readNames(file: string): Record<string, string> {
  let raw: unknown;
  try { raw = readJsonFile(file); } catch { return {}; }
  const pairs: unknown[][] = Array.isArray(raw) ? raw.filter(isRecord).map((r) => [r['id'], r['by']]) : isRecord(raw) ? Object.entries(raw) : [];
  return Object.fromEntries(pairs.filter((p): p is [string, string] => p.every((x) => typeof x === 'string')));
}

interface Row { readonly id: string; readonly file?: unknown; readonly test?: unknown }
export interface Now {
  readonly mutants: { readonly file: string; readonly rows: readonly Row[] };
  /** Without it a name does not count: for a run that judges each by its whole command. */
  readonly names?: { readonly file: string; readonly of: Readonly<Record<string, string>> };
}

/** Answers per mistake. Whatever git cannot tell (no such commit, no repo) counts as changed. */
export function changedSince(repo: string, commit: string, now: Now): (m: Row) => boolean {
  const git = (...args: string[]): string | null => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });
    return r.status === 0 ? r.stdout : null;
  };
  const diff = git('diff', '--name-only', '--relative', '--no-renames', '-z', commit, '--'), added = git('ls-files', '--others', '--exclude-standard', '-z');
  if (diff === null || added === null) return () => true;
  const files = new Set([...diff.split('\0'), ...added.split('\0')]);
  /** The rows a list had at that commit, each as text by its id. */
  const before = (file: string): Map<string, string> => {
    const text = git('show', `${commit}:./${relative(repo, file).split(sep).join('/')}`);
    let raw: unknown;
    // A list that was not there, or not JSON, had no row: each of today's counts as changed.
    try { raw = text === null ? [] : parseJson(text); } catch { raw = []; }
    const rows: unknown = isRecord(raw) ? raw['mutants'] : raw;
    return new Map((Array.isArray(rows) ? rows.filter(isRecord) : []).map((r) => [String(r['id']), JSON.stringify(r)]));
  };
  const rows = before(now.mutants.file), { names } = now, named = names === undefined ? null : before(names.file);
  return (m) => files.has(String(m.file)) || (String(m.test).match(/[\w./-]+\.[cm]?[jt]sx?\b/g) ?? []).some((f) => files.has(f))
    || rows.get(m.id) !== JSON.stringify(now.mutants.rows.find((x) => x.id === m.id))
    || (named !== null && named.get(m.id) !== JSON.stringify({ id: m.id, by: names?.of[m.id] }));
}
