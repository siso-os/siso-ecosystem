// The health board: run each of a project's checks under its own time limit and say green only for what was seen.
// A check that exits 0 without saying how much it looked at, or that looked at nothing, is NOT MEASURED, never a pass.
import { isRecord, mapBounded } from '../contract/contract.api.ts';
import { runCmd, type RunResult } from './lib/run.ts';

export interface Check { readonly name: string; readonly run: string; readonly limitMs: number; readonly saw: RegExp | null }
export type Verdict = 'pass' | 'fail' | 'not-measured';
export interface Row { readonly name: string; readonly verdict: Verdict; readonly why: string; readonly ms: number }
export type BoardStatus = 'GREEN' | 'RED' | 'UNPROVEN';

const DEFAULT_LIMIT_MS = 60_000;

/** The checks a settings file lists, or why it cannot be used. */
export function readChecks(settings: unknown): readonly Check[] | string {
  const rows = isRecord(settings) && Array.isArray(settings['checks']) ? settings['checks'] : null;
  if (rows === null) return 'the settings need a "checks" list';
  const checks: Check[] = [];
  for (const row of rows) {
    if (!isRecord(row) || typeof row['name'] !== 'string' || typeof row['run'] !== 'string') return 'every check needs a "name" and a "run" line';
    const { name, run, limitMs = DEFAULT_LIMIT_MS, saw } = row;
    if (typeof limitMs !== 'number' || limitMs <= 0) return `${name}: "limitMs" must be a number above 0`;
    if (saw !== undefined && typeof saw !== 'string') return `${name}: "saw" must be a pattern whose first group is the count`;
    checks.push({ name, run, limitMs, saw: saw === undefined ? null : new RegExp(saw, 'gm') });
  }
  return checks;
}

const last = (out: string, pattern: RegExp): number | null => {
  const found = [...out.matchAll(pattern)].at(-1)?.[1];
  return found === undefined ? null : Number(found.replaceAll(',', ''));
};
/** A line of the test runner's own summary. */
const tap = (out: string, key: string): number | null => last(out, new RegExp(`^(?:#|ℹ) ${key} (\\d+)$`, 'gm'));

function judge(check: Check, r: RunResult): Row {
  const row = (verdict: Verdict, why: string): Row => ({ name: check.name, verdict, why, ms: r.durationMs });
  if (r.timedOut) return row('fail', `over its limit of ${check.limitMs} ms`);
  if (r.error !== null || r.status === 127) return row('not-measured', `it did not start: ${r.error ?? 'command not found'}`);
  const admits = /^NOT MEASURED/m.test(r.out);
  if (r.status === 2 && admits) return row('not-measured', 'it says it measured nothing');
  if (r.status !== 0) return row('fail', `exit ${r.status ?? r.signal}: ${r.out.trim().split('\n').at(-1)?.slice(0, 200) ?? ''}`);
  const left = ['skipped', 'todo', 'cancelled'].reduce((n, key) => n + (tap(r.out, key) ?? 0), 0);
  if (left > 0) return row('not-measured', `${left} tests were skipped, left to do or cancelled`);
  const ended = /^# files ended (\d+) of (\d+)/m.exec(r.out);
  if (ended !== null && Number(ended[1]) < Number(ended[2])) return row('not-measured', `${Number(ended[2]) - Number(ended[1])} test files never ended`);
  const count = check.saw === null ? tap(r.out, 'tests') : last(r.out, check.saw);
  if (count === null) return row('not-measured', 'it did not say how much it looked at (name the count with "saw")');
  if (count === 0) return row('not-measured', 'it looked at nothing');
  return row('pass', `saw ${count}${admits ? ', with parts it says it did not measure' : ''}`);
}

export async function runBoard(checks: readonly Check[], cwd: string, jobs: number): Promise<Row[]> {
  return mapBounded(checks, jobs, async (check) => judge(check, await runCmd(check.run, { cwd, timeoutMs: check.limitMs })));
}

export function boardStatus(rows: readonly Row[]): BoardStatus {
  if (rows.some((r) => r.verdict === 'fail')) return 'RED';
  return rows.length === 0 || rows.some((r) => r.verdict === 'not-measured') ? 'UNPROVEN' : 'GREEN';
}

const escape = (s: string): string => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const COLOUR = { pass: '#176b2c', fail: '#a4161a', 'not-measured': '#7a5200' } as const;

export function boardHtml(rows: readonly Row[], at: string): string {
  const body = rows.map((r) => `<tr><td>${escape(r.name)}</td><td style="color:${COLOUR[r.verdict]}"><b>${r.verdict}</b></td>`
    + `<td>${escape(r.why)}</td><td>${(r.ms / 1000).toFixed(1)}s</td></tr>`).join('\n');
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Health: ${boardStatus(rows)}</title>
<style>body{font:16px system-ui;margin:24px}td{padding:6px 12px;border-bottom:1px solid #ddd;vertical-align:top}</style>
<h1>${boardStatus(rows)}</h1><p>${escape(at)}</p><table>
${body}
</table>
`;
}
