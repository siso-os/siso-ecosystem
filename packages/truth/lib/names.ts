// Which planted mistakes a commit may have given a wrong test name: those whose row, file, test or name it changed.
import { spawnSync } from 'node:child_process';
import { relative, sep } from 'node:path';
import { isRecord, parseJson } from '../../contract/contract.api.ts';

interface Row { readonly id: string; readonly file?: unknown; readonly test?: unknown }
export interface Now {
  readonly mutants: { readonly file: string; readonly rows: readonly Row[] };
  readonly names: { readonly file: string; readonly of: Readonly<Record<string, string>> };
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
  const rows = before(now.mutants.file), names = before(now.names.file);
  return (m) => files.has(String(m.file)) || (String(m.test).match(/[\w./-]+\.[cm]?[jt]sx?\b/g) ?? []).some((f) => files.has(f))
    || rows.get(m.id) !== JSON.stringify(now.mutants.rows.find((x) => x.id === m.id))
    || names.get(m.id) !== JSON.stringify({ id: m.id, by: now.names.of[m.id] });
}
