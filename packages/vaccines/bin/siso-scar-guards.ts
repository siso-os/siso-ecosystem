// siso-scar-guards: run every `.test.ts` machineGuard SCARS.json names, so a scar's guard is executed, not just present.
//   siso-scar-guards.ts [--repo DIR] [--json]
// With --replant it asks the harder question: with the old bug put back, does its guard go red? (../replant.ts)
//   siso-scar-guards.ts --replant [--repo DIR] [--ledger FILE]... [--base REF [--touched [--direct]]] [--only ID,..] [--guards]
//                       [--mode clone|auto] [--cache-dir DIR [--cache-read-only]] [--jobs N] [--timeout SEC] [--json]
//   --guards    answers the first question too; a guard whose bugs are put back is not run once more for it
//   --base REF  a row that is new since REF needs its bug, and none may lose it (last-release: the newest v* tag)
//   --touched   run only the plants whose row, file or guard changed since then, or a file the guard loads
//   --direct    not for a file the guard loads: for a repo whose guards load most of it, beside a full run elsewhere
//   --mode      clone (default) isolates every run in a copy; auto runs pure/read-only-fs guards in RAM, failing closed to clone
//   --cache-dir       content-keyed verdict cache directory (omitted by default -> --no-cache)
//   --cache-read-only read --cache-dir without creating or writing anything inside it
// Exit 0 = every guard ran >= 1 test and all passed (or SCARS.json names no .test.ts guard), 1 = a guard failed,
// skipped, registered nothing, is missing, none executed or missed its own bug, 2 = usage.
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runScarGuardTests } from '../repo-vaccines.ts';
import type { ScarGuardReport } from '../repo-vaccines.ts';
import { askedFor, lastRelease, LEDGER, readLedgers, replantScars, touchedSince, unplantedNews } from '../replant.ts';
import type { Programs, ReplantMode } from '../replant.ts';

const USAGE = 'usage: siso-scar-guards.ts [--repo DIR] [--json]\n'
  + '       siso-scar-guards.ts --replant [--repo DIR] [--ledger FILE]... [--base REF [--touched [--direct]]] [--only ID,..] [--guards]'
  + ' [--mode clone|auto] [--cache-dir DIR [--cache-read-only]] [--jobs N] [--timeout SEC] [--json]';
const REPLANT_ONLY = ['ledger', 'base', 'touched', 'direct', 'only', 'guards', 'mode', 'cache-dir', 'cache-read-only', 'jobs', 'timeout'] as const;

const parse = (argv: readonly string[]) => parseArgs({ args: [...argv], options: {
  repo: { type: 'string' }, json: { type: 'boolean' }, replant: { type: 'boolean' }, ledger: { type: 'string', multiple: true },
  base: { type: 'string' }, touched: { type: 'boolean' }, direct: { type: 'boolean' },
  only: { type: 'string' }, guards: { type: 'boolean' }, mode: { type: 'string' },
  'cache-dir': { type: 'string' }, 'cache-read-only': { type: 'boolean' },
  jobs: { type: 'string' }, timeout: { type: 'string' } } }).values;
type Flags = ReturnType<typeof parse>;

/** The parsed flags, or the parse error's message. */
function flags(argv: readonly string[]): Flags | string {
  let v: Flags;
  try { v = parse(argv); } catch (e) { return String(e); }
  const stray = v.replant === true ? undefined : REPLANT_ONLY.find((k) => v[k] !== undefined);
  if (stray !== undefined) return `--${stray} needs --replant`;
  if (v.touched === true && v.base === undefined) return '--touched needs --base';
  if (v.direct === true && v.touched !== true) return '--direct needs --touched';
  if (v.mode !== undefined && v.mode !== 'clone' && v.mode !== 'auto') return '--mode must be clone or auto';
  if (v['cache-dir'] !== undefined && v['cache-dir'].trim() === '') return '--cache-dir must not be empty';
  if (v['cache-read-only'] === true && v['cache-dir'] === undefined) return '--cache-read-only needs --cache-dir';
  for (const k of ['jobs', 'timeout'] as const) if (v[k] !== undefined && !/^[1-9]\d{0,4}$/.test(v[k])) return `--${k} must be a whole number above 0`;
  return v;
}

const guardLines = (report: ScarGuardReport): readonly string[] => [
  ...report.rows.map((r) => `${r.ok ? 'PASS' : 'FAIL'} ${r.guard} (${r.scars.join(', ')}): ${r.detail}`),
  `${report.ok ? 'PASS' : 'FAIL'} scar guards: ${String(report.executed)}/${String(report.guards)} executed`];

async function replantMain(v: Flags, by?: Programs): Promise<number> {
  const repo = resolve(v.repo ?? '.'), ledgers = v.ledger ?? [LEDGER];
  const all = readLedgers(repo, ledgers), only = v.only === undefined ? undefined : askedFor(all, v.only.split(',')).map((s) => s.key);
  const base = v.base === 'last-release' ? lastRelease(repo, by) : v.base;
  const debts = base === undefined ? [] : unplantedNews(repo, base, ledgers, by);
  const near = base === undefined || v.touched !== true ? all : touchedSince(repo, base, all, ledgers, v.direct === true, by);
  const mode: ReplantMode | undefined = v.mode === 'clone' || v.mode === 'auto' ? v.mode : undefined;
  const report = replantScars(repo, only ? near.filter((s) => only.includes(s.key)) : near, all, {
    ...(by ? { by } : {}), ...(mode === undefined ? {} : { mode }),
    ...(v['cache-dir'] === undefined ? {} : { cacheDir: v['cache-dir'] }),
    ...(v['cache-read-only'] === true ? { cacheReadOnly: true } : {}),
    ...(v.jobs === undefined ? {} : { jobs: Number(v.jobs) }), ...(v.timeout === undefined ? {} : { timeoutSec: Number(v.timeout) }) });
  const ok = report.ok && debts.length === 0, guards = v.guards === true ? await runScarGuardTests(repo, { clean: report.clean }) : null;
  const scope = v.touched === true ? `; only what changed since ${String(base)} was run` : '';
  // Whoever runs this may keep only the end of what it says, so the rows that failed stand last, just above the sum.
  const rows = [...report.rows].sort((x, y) => Number(y.status === 'caught') - Number(x.status === 'caught'));
  const lines = [...rows.map((r) => `${r.status.toUpperCase().padEnd(6)} ${r.scar} (${r.guard}): ${r.detail}`), ...debts.map((d) => `OWED   ${d}`),
    `${ok ? 'PASS' : 'FAIL'} old bugs put back: ${String(report.caught)} of ${String(report.ran)} caught by their guard; `
      + `${String(report.planted)} of ${String(report.scars)} rows carry their bug${scope}`];
  process.stdout.write(`${v.json === true ? JSON.stringify({ ...report, ok, debts, ...(guards ? { guards } : {}) }, null, 2)
    : [...lines, ...guards ? guardLines(guards) : []].join('\n')}\n`);
  return ok && guards?.ok !== false ? 0 : 1;
}

export async function scarGuardsMain(argv: readonly string[], by?: Programs): Promise<number> {
  const values = flags(argv);
  if (typeof values === 'string') { process.stderr.write(`siso-scar-guards: ${values}\n${USAGE}\n`); return 2; }
  if (values.replant === true) {
    try { return await replantMain(values, by); }
    catch (e) { process.stderr.write(`siso-scar-guards: ${e instanceof Error ? e.message : String(e)}\n`); return 2; }
  }
  const report = await runScarGuardTests(resolve(values.repo ?? '.'));
  process.stdout.write(`${values.json === true ? JSON.stringify(report, null, 2) : guardLines(report).join('\n')}\n`);
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await scarGuardsMain(process.argv.slice(2));
