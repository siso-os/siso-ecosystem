// Rehearse the next release's migrations on a private copy of the real database, and compare it with a second copy they never touched.
// The answer names every table, column, constraint and row they would have taken away. It holds no row's content.
import { readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sha256 } from '../contract/contract.api.ts';
import { RehearsalError, withCopies, type Copies, type DatabaseCopy, type RehearsalTarget } from './rehearsal-copy.ts';
import { judgeAllow, judgeFaults, judgeRows, judgeSchema, pendingFiles, type RehearsalFinding, type TableChange } from './rehearsal.core.ts';
import { migrationFiles } from './sql-safety-gate.ts';

export interface RehearsalOptions {
  readonly target: RehearsalTarget;
  readonly repo: string;
  /** The folder with the migrations. Left out, every `migrations` folder in the repo. */
  readonly migrations?: string;
  /** Run the files from this name on. */
  readonly from?: string;
  /** `table.column` where the database lists what it already had. Files it names are left out. */
  readonly ledger?: string;
  /** What may be taken away: a key from a finding, or `values:<table>.<column>`. */
  readonly allow?: readonly string[];
  readonly tmp?: string;
}
export interface RehearsalReport {
  readonly schema: 'siso.db-rehearsal/1';
  readonly ok: boolean;
  readonly ran: readonly { readonly file: string; readonly ms: number }[];
  readonly tables: readonly TableChange[];
  /** Tables whose rows cannot be compared, such as a search index. */
  readonly unread: readonly string[];
  /** What was already broken before any migration ran. */
  readonly already: readonly string[];
  readonly findings: readonly RehearsalFinding[];
}
type Ledger = NonNullable<RehearsalOptions['ledger']>;

async function choose(copy: DatabaseCopy, o: RehearsalOptions): Promise<readonly string[]> {
  const files = migrationFiles(o.repo, o.migrations, o.from).filter((name) => !/[._-](?:down|rollback)\.sql$/i.test(name));
  if (files.length === 0) throw new RehearsalError(`no migrations in ${o.migrations ?? o.repo}${o.from ? ` from ${o.from}` : ''}`);
  return o.ledger ? pendingIn(copy, o, files, o.ledger) : files;
}
async function pendingIn(copy: DatabaseCopy, o: RehearsalOptions, files: readonly string[], ledger: Ledger): Promise<readonly string[]> {
  const dot = ledger.lastIndexOf('.');
  if (dot < 1) throw new RehearsalError('--ledger takes table.column');
  const applied = await copy.values(ledger.slice(0, dot), ledger.slice(dot + 1));
  const open = pendingFiles(files.map((name) => ({ name, sha256: sha256(read(o.repo, name)) })), applied);
  if (!open) throw new RehearsalError(`${ledger} holds ${applied.length} entries and none of them names a file here. Use --from instead`);
  return open;
}
const read = (repo: string, name: string): string => readFileSync(isAbsolute(name) ? name : join(repo, name), 'utf8');

/** Row hashes go to a file, so a table of any size is compared without holding it in memory. */
async function compare(copies: Copies, scratch: DatabaseSync, table: string, columns: readonly string[]): Promise<TableChange> {
  scratch.exec('DELETE FROM seen; BEGIN');
  const had = scratch.prepare('INSERT INTO seen (hash,n) VALUES (?,1) ON CONFLICT(hash) DO UPDATE SET n=n+1');
  const has = scratch.prepare('UPDATE seen SET n=n-1 WHERE hash=?');
  let before = 0, after = 0;
  for await (const hash of copies.before.rows(table, columns)) { had.run(hash); before++; }
  for await (const hash of copies.after.rows(table, columns)) { has.run(hash); after++; }
  const lost = Number(scratch.prepare('SELECT COALESCE(SUM(n),0) AS n FROM seen WHERE n>0').get()?.['n']);
  scratch.exec('COMMIT');
  return { table, before, after, lost };
}
async function tableChanges(copies: Copies, scratch: DatabaseSync, allow: ReadonlySet<string>, used: Set<string>): Promise<TableChange[]> {
  const now = new Set(await copies.after.tables()), out: TableChange[] = [];
  for (const table of (await copies.before.tables()).filter((name) => now.has(name))) {
    const still = new Set(await copies.after.columns(table)), shared = (await copies.before.columns(table)).filter((name) => still.has(name));
    const strict = shared.filter((name) => !allow.has(`values:${table}.${name}`));
    if (strict.length < shared.length) {
      // Each permission is checked on its own, or one that changed nothing would stay for good.
      for (const name of shared.filter((one) => !strict.includes(one))) {
        if ((await compare(copies, scratch, table, [name])).lost > 0) used.add(`values:${table}.${name}`);
      }
    }
    out.push(await compare(copies, scratch, table, strict));
  }
  return out;
}
async function run(copies: Copies, dir: string, o: RehearsalOptions): Promise<RehearsalReport> {
  const allow = new Set(o.allow), ran: { file: string; ms: number }[] = [], files = await choose(copies.before, o);
  const already = await copies.before.faults();
  const answer = (findings: readonly RehearsalFinding[], tables: readonly TableChange[] = [], unread: readonly string[] = []): RehearsalReport =>
    ({ schema: 'siso.db-rehearsal/1', ok: findings.length === 0, ran, tables, unread, already, findings });
  for (const file of files) {
    const started = performance.now(), failed = await copies.after.apply(read(o.repo, file));
    ran.push({ file, ms: Math.round(performance.now() - started) });
    // Later files build on this one, so their result would say nothing.
    if (failed) {
      const fix = 'The same file would fail on the real database. Repair it before the release.';
      return answer([{ rule: 'rehearsal/failed', at: file, message: failed, fix }]);
    }
  }
  const scratch = new DatabaseSync(join(dir, 'seen.db')), used = new Set<string>();
  try {
    scratch.exec('PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; CREATE TABLE seen (hash TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID');
    const was = await copies.before.things(), is = await copies.after.things(), tables = await tableChanges(copies, scratch, allow, used);
    for (const one of judgeSchema(was, is, new Set())) used.add(one.at);
    for (const one of judgeRows(tables, new Set())) used.add(one.at);
    const findings = [...judgeSchema(was, is, allow), ...judgeRows(tables, allow),
      ...judgeFaults(already, await copies.after.faults()), ...judgeAllow(allow, used)];
    return answer(findings, tables, await copies.before.unread());
  } finally { scratch.close(); }
}
export function rehearseMigrations(options: RehearsalOptions): Promise<RehearsalReport> {
  const o = { ...options, repo: resolve(options.repo) };
  return withCopies(o.target, (copies, dir) => run(copies, dir, o), o.tmp);
}
