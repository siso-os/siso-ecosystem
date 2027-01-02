// What a migration took away, judged from the two copies. Anything it may take must be named in `allow`.
import type { SchemaThing } from './rehearsal-copy.ts';

export interface RehearsalFinding { readonly rule: string; readonly at: string; readonly message: string; readonly fix: string }
/** What happened to one table, counted over the columns it had before and still has. */
export interface TableChange {
  readonly table: string; readonly before: number; readonly after: number;
  /** Rows that were there before and are not there now with the same values. */
  readonly lost: number;
}
const finding = (rule: string, at: string, message: string, fix: string): RehearsalFinding => ({ rule: `rehearsal/${rule}`, at, message, fix });

export function judgeSchema(before: readonly SchemaThing[], after: readonly SchemaThing[], allow: ReadonlySet<string>): RehearsalFinding[] {
  const now = new Set(after.map((one) => one.key));
  return before.filter((one) => !now.has(one.key) && !allow.has(one.key) && (one.table === undefined || now.has(`table:${one.table}`)))
    .map(({ key }) => finding('dropped', key, `${key.replace(':', ' ')} is gone after the migrations`,
      `Keep it for one more release, so the running version still works. If it really may go: --allow ${key}`));
}
export function judgeRows(changes: readonly TableChange[], allow: ReadonlySet<string>): RehearsalFinding[] {
  return changes.filter((one) => one.lost > 0 && !allow.has(`rows:${one.table}`)).map((one) => {
    const gone = Math.max(0, one.before - one.after), key = `rows:${one.table}`;
    return gone > 0
      ? finding('rows-lost', key, `${one.table} had ${one.before} rows and has ${one.after}`,
          `Do not delete rows in a migration. If they really may go: --allow ${key}`)
      : finding('rows-changed', key, `${one.lost} of ${one.before} rows in ${one.table} no longer hold what they held`,
        `If one column is meant to change: --allow values:${one.table}.<column>. The other columns stay checked.`);
  });
}
export function judgeFaults(before: readonly string[], after: readonly string[]): RehearsalFinding[] {
  const known = new Set(before);
  return after.filter((one) => !known.has(one)).map((one) =>
    finding('broken', one.slice(0, one.indexOf(':')), one, 'Repair it in the same migration that breaks it.'));
}
/** A permission that no longer matches anything would hide the next loss with the same name. */
export function judgeAllow(allow: ReadonlySet<string>, used: ReadonlySet<string>): RehearsalFinding[] {
  return [...allow].filter((one) => !used.has(one))
    .map((one) => finding('allow-unused', one, `--allow ${one} matches nothing these migrations did`, 'Remove it.'));
}

export interface MigrationFile { readonly name: string; readonly sha256: string }
/** The files the database has not had yet. A ledger may name them by file, by name, by number or by checksum. */
export function pendingFiles(files: readonly MigrationFile[], applied: readonly string[]): readonly string[] | null {
  const had = new Set(applied), base = (name: string): string => name.slice(name.lastIndexOf('/') + 1);
  const numbers = files.map(({ name }) => /^\d+/.exec(base(name))?.[0]);
  const names = files.map(({ name, sha256 }, i) => {
    const number = numbers[i], own = number !== undefined && numbers.indexOf(number) === numbers.lastIndexOf(number) ? [number, String(Number(number))] : [];
    return [name, base(name), base(name).replace(/\.sql$/, ''), sha256, ...own];
  });
  const open = files.filter((_, i) => !names[i]?.some((one) => had.has(one))).map(({ name }) => name);
  return applied.length > 0 && open.length === files.length ? null : open;
}
