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

/** Fold one runner event into the counts. node reports a file that registered no test (or crashed before one) as a
 *  single test named by the file's path: that marks the file failed and is never counted as a test. */
function tally(c: Counts, e: TestEvent, guard: string): void {
  if ((e.type !== 'test:pass' && e.type !== 'test:fail') || e.data.details.type === 'suite') return;
  const d = e.data;
  if (d.nesting === 0 && d.name === guard) { c.fileFailed ||= e.type === 'test:fail'; return; }
  c.tests++;
  if (d.skip !== undefined && d.skip !== false) c.skipped++;
  else if (d.todo !== undefined && d.todo !== false) c.todo++;
  else if (e.type === 'test:pass') c.pass++;
  else if (e.type === 'test:fail' && 'failureType' in e.data.details.error && e.data.details.error.failureType === 'cancelledByParent') c.cancelled++;
  else c.fail++;
}

export async function harnessMain(argv: readonly string[]): Promise<void> {
  const [verdictFile, guard, timeoutRaw] = argv;
  if (verdictFile === undefined || guard === undefined || timeoutRaw === undefined) { process.stderr.write(`${USAGE}\n`); process.exitCode = 2; return; }
  const counts: Counts = { tests: 0, pass: 0, fail: 0, skipped: 0, todo: 0, cancelled: 0, fileFailed: false };
  for await (const e of run({ files: [guard], concurrency: 1, timeout: Number(timeoutRaw) })) tally(counts, e, guard);
  writeFileSync(verdictFile, `${JSON.stringify({ schema: 'siso.scar-guard-verdict/1', ...counts })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await harnessMain(process.argv.slice(2));
