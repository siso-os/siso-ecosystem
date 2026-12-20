// scar-guard-harness: the trusted child runScarGuardTests spawns for one guard. It runs the guard through node:test's
// programmatic run() (the guard in its own process) and counts the runner's own test events, never the guard's stdout,
// so a guard that prints "# tests 1 / # pass 1" registers 0 tests. The verdict goes to the file named in argv, not stdout.
//   scar-guard-harness.ts <verdict.json> <guard file> <timeout ms>
import { realpathSync, writeFileSync } from 'node:fs';
import { run } from 'node:test';
import type { TestEvent } from 'node:test/reporters';
import { pathToFileURL } from 'node:url';

const USAGE = 'usage: scar-guard-harness.ts <verdict.json> <guard file> <timeout ms>';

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
export async function guardCounts(events: AsyncIterable<TestEvent>, guard: string): Promise<Counts> {
  const counts: Counts = { tests: 0, pass: 0, fail: 0, skipped: 0, todo: 0, cancelled: 0, fileFailed: false };
  let finished = false;
  for await (const e of events) {
    tally(counts, e, guard);
    if (e.type === 'test:summary' && e.data.file === undefined) finished = true;
  }
  counts.fileFailed ||= !finished;
  return counts;
}

export async function harnessMain(argv: readonly string[]): Promise<void> {
  const [verdictFile, guard, timeoutRaw] = argv;
  if (verdictFile === undefined || guard === undefined || timeoutRaw === undefined) { process.stderr.write(`${USAGE}\n`); process.exitCode = 2; return; }
  const counts = await guardCounts(run({ files: [guard], concurrency: 1, timeout: Number(timeoutRaw) }), guard);
  writeFileSync(verdictFile, `${JSON.stringify({ schema: 'siso.scar-guard-verdict/1', ...counts })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await harnessMain(process.argv.slice(2));
