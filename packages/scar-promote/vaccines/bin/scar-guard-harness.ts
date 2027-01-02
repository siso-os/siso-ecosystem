// scar-guard-harness: the reporter a scar's guard is run with, `node --test-reporter=<this file> <guard>`: one process, started once. It
// counts the runner's own test events, never the guard's stdout, so a guard that prints "# tests 1 / # pass 1" registers 0 tests. The
// verdict goes to a file in $SISO_SCAR_VERDICTS, not to stdout; a run with an old bug in it (siso-ach-mutate names that one) leaves none.
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { TestEvent } from 'node:test/reporters';

type Counts = { tests: number; pass: number; fail: number; skipped: number; todo: number; cancelled: number; fileFailed: boolean };

/** Suite hooks can fail even when node reports a successful summary. Neither suites nor the synthetic
 *  file result for an empty or crashed guard count as registered tests. */
function tally(c: Counts, e: TestEvent, guard: string): void {
  if (e.type === 'test:diagnostic' && e.data.level === 'error') c.fileFailed = true;
  if (e.type === 'test:summary' && !e.data.success && !c.fail && !c.cancelled) c.fileFailed = true;
  if (e.type !== 'test:pass' && e.type !== 'test:fail') return;
  const d = e.data;
  if (d.details.type === 'suite' || (d.nesting === 0 && d.name === guard)) {
    c.fileFailed ||= e.type === 'test:fail' || d.skip !== undefined || d.todo !== undefined;
    return;
  }
  c.tests++;
  if (d.skip !== undefined) c.skipped++;
  else if (d.todo !== undefined) c.todo++;
  else if (e.type === 'test:pass') c.pass++;
  else if (e.type === 'test:fail' && 'failureType' in e.data.details.error && e.data.details.error.failureType === 'cancelledByParent') c.cancelled++;
  else c.fail++;
}

/** An interrupted stream must never publish a partial pass. Runner errors propagate before the verdict write. */
export async function guardCounts(events: AsyncIterable<TestEvent>, file: string): Promise<Counts> {
  const counts: Counts = { tests: 0, pass: 0, fail: 0, skipped: 0, todo: 0, cancelled: 0, fileFailed: false };
  let finished = false;
  for await (const e of events) {
    tally(counts, e, file);
    if (e.type === 'test:summary') finished = true;
  }
  counts.fileFailed ||= !finished;
  return counts;
}

/** What differs from one run of a guard to the next without being a different run: where it may write, and what the shell keeps for itself. */
const OWN = new Set(['TMPDIR', 'NODE_COMPILE_CACHE', 'NODE_COMPILE_CACHE_PORTABLE', 'SISO_SCAR_VERDICTS',
  'PWD', 'OLDPWD', 'SHLVL', '_', '__CF_USER_TEXT_ENCODING']);
/** Node's TAP, and the runner's own, which it starts in its place (truth/bin/tap-ended.ts). They only print, so the run is the same. */
const TAP = /^--test-reporter=(?:tap|\/.*\/truth\/bin\/tap-ended\.ts)$/;
/** One mark for how a guard was run: node's own arguments and the environment. A verdict got in another way does not answer for this one. */
export const runMark = (args: readonly string[], env: NodeJS.ProcessEnv): string => createHash('sha256').update(JSON.stringify([
  args.filter((a) => !TAP.test(a)),
  Object.entries(env).filter(([k, v]) => v !== undefined && !OWN.has(k)).toSorted(([a], [b]) => (a < b ? -1 : 1))])).digest('hex');
/** Where the verdict on this guard is left: a name of its own, whatever its path looks like. */
export const verdictFile = (dir: string, guard: string): string => join(dir, `${createHash('sha256').update(guard).digest('hex')}.json`);

// Read as this file loads, before the guard does: a test may give the process other arguments or another environment while it runs.
const guard = process.argv[1] ?? '', dir = process.env['SISO_SCAR_VERDICTS'], bug = process.env['SISO_ACH_MUTANT_ID'], cwd = process.cwd();
const filtered = process.execArgv.some((a) => a.startsWith('--test-name-pattern'));
const ran = runMark(process.execArgv, process.env);
export default async function* report(events: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  const counts = await guardCounts(events, guard);
  // A guard can also turn itself red without a test: by the exit code it leaves behind.
  if (counts.fail + counts.cancelled === 0 && Number(process.exitCode ?? 0) !== 0) counts.fileFailed = true;
  if (!filtered && dir !== undefined && bug === undefined) {
    writeFileSync(verdictFile(dir, relative(cwd, guard)), `${JSON.stringify({ schema: 'siso.scar-guard-verdict/1', ran, ...counts })}\n`);
  }
  yield '';
}
