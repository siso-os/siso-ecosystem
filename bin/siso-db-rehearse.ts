#!/usr/bin/env node
// siso-db-rehearse: run the next release's migrations on a private copy of the real database, and say what they would take away.
// Exit 0 nothing is lost, 1 something would be lost or a file fails, 2 the rehearsal could not run.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { findPgBin, RehearsalError, rehearseMigrations, type RehearsalReport, type RehearsalTarget } from '../packages/db/index.ts';

const USAGE = `usage: siso-db-rehearse (--sqlite <file> | --postgres-env <NAME>) [--repo <dir>] [--migrations <dir>]
         (--ledger <table.column> | --from <file name> | --all) [--allow <key>]... [--tmp <dir>] [--json]
  --postgres-env  the variable that holds the postgres:// address, so that no password is typed on a command line
  --ledger        where the database lists the migrations it has had; only the others are run
`;
export interface Io { readonly out: (text: string) => void; readonly err: (text: string) => void; readonly env: NodeJS.ProcessEnv }

function targetOf(sqlite: string | undefined, variable: string | undefined, env: NodeJS.ProcessEnv): RehearsalTarget {
  if ((sqlite === undefined) === (variable === undefined)) throw new RehearsalError('name one database: --sqlite or --postgres-env');
  if (sqlite !== undefined) return { kind: 'sqlite', file: sqlite };
  const url = env[variable ?? ''], bin = findPgBin(env);
  if (!url) throw new RehearsalError(`${variable ?? ''} is not set`);
  if (!bin) throw new RehearsalError('no PostgreSQL 16 programs here. Install them (mise use -g postgres@16) or set PG_BIN');
  return { kind: 'postgres', url, bin };
}
function print(report: RehearsalReport, io: Io): void {
  for (const { file, ms } of report.ran) io.out(`ran ${file} · ${ms} ms\n`);
  if (report.ran.length === 0) io.out('nothing to rehearse: the database has had every migration\n');
  for (const one of report.already) io.out(`already broken before this release: ${one}\n`);
  for (const one of report.unread) io.out(`rows not compared: ${one}\n`);
  for (const one of report.findings) io.out(`✗ ${one.at}: ${one.message}\n  ${one.fix}\n`);
  const rows = report.tables.reduce((sum, one) => sum + one.before, 0);
  if (report.ok) io.out(`✓ nothing is lost: ${report.tables.length} tables and ${rows} rows hold what they held. The copy is deleted.\n`);
}
export async function main(argv: readonly string[], io: Io): Promise<number> {
  try {
    const { values: o } = parseArgs({ args: [...argv], options: {
      sqlite: { type: 'string' }, 'postgres-env': { type: 'string' }, repo: { type: 'string', default: '.' }, migrations: { type: 'string' },
      ledger: { type: 'string' }, from: { type: 'string' }, all: { type: 'boolean' }, allow: { type: 'string', multiple: true },
      tmp: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' },
    } });
    if (o.help) { io.out(USAGE); return 0; }
    // Running every file against a database that has had half of them would fail for the wrong reason.
    if (!o.ledger && !o.from && !o.all) throw new RehearsalError('say which migrations are new: --ledger, --from or --all');
    const report = await rehearseMigrations({
      target: targetOf(o.sqlite, o['postgres-env'], io.env), repo: o.repo, ...(o.migrations ? { migrations: o.migrations } : {}),
      ...(o.ledger ? { ledger: o.ledger } : {}), ...(o.from ? { from: o.from } : {}), ...(o.allow ? { allow: o.allow } : {}), ...(o.tmp ? { tmp: o.tmp } : {}),
    });
    if (o.json) io.out(`${JSON.stringify(report)}\n`);
    else print(report, io);
    return report.ok ? 0 : 1;
  } catch (error) {
    io.err(`siso-db-rehearse: ${error instanceof Error ? error.message : 'failed'}\n${error instanceof RehearsalError ? USAGE : ''}`);
    return 2;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2), {
    out: (text) => { process.stdout.write(text); }, err: (text) => { process.stderr.write(text); }, env: process.env,
  });
}
