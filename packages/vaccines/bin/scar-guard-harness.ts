#!/usr/bin/env node
// scar-guard-harness: the trusted child runScarGuardTests spawns for one guard. It runs the guard through node:test's
// programmatic run() (the guard in its own process) and counts the runner's own test events, never the guard's stdout,
// so a guard that prints "# tests 1 / # pass 1" registers 0 tests. The verdict goes to the file named in argv, not stdout.
//   scar-guard-harness.ts <verdict.json> <guard file> <timeout ms>
import { writeFileSync } from 'node:fs';
import { run } from 'node:test';

const [verdictFile, guard, timeoutRaw] = process.argv.slice(2);
if (verdictFile === undefined || guard === undefined || timeoutRaw === undefined) {
  process.stderr.write('usage: scar-guard-harness.ts <verdict.json> <guard file> <timeout ms>\n');
  process.exit(2);
}
const counts = { tests: 0, pass: 0, fail: 0, skipped: 0, todo: 0, cancelled: 0, fileFailed: false };
for await (const e of run({ files: [guard], concurrency: 1, timeout: Number(timeoutRaw) })) {
  if (e.type !== 'test:pass' && e.type !== 'test:fail') continue;
  const d = e.data;
  if (d.details.type === 'suite') continue;
  // node reports a file that registered no test (or crashed before one) as a single test named by the file's path.
  if (d.nesting === 0 && d.name === guard) {
    if (e.type === 'test:fail') counts.fileFailed = true;
    continue;
  }
  counts.tests++;
  if (d.skip !== undefined && d.skip !== false) counts.skipped++;
  else if (d.todo !== undefined && d.todo !== false) counts.todo++;
  else if (e.type === 'test:pass') counts.pass++;
  else if (e.type === 'test:fail' && d.details.error.failureType === 'cancelledByParent') counts.cancelled++;
  else counts.fail++;
}
writeFileSync(verdictFile, `${JSON.stringify({ schema: 'siso.scar-guard-verdict/1', ...counts })}\n`);
