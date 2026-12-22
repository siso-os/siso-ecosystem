// SPDX-License-Identifier: MIT
// Catches: a test file left untraced, so never reused, because one program it started detached itself (git's own maintenance
// does), and a tracer that changes the exit code of what it traces. Linux only, as the tracer is.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { prepareTracer } from './trace.ts';

const dir = mkdtempSync(join(tmpdir(), 'ftrace-'));
after(() => { rmSync(dir, { recursive: true, force: true }); });
const tracer = prepareTracer(join(import.meta.dirname, '..', 'deploy', 'ftrace.c'), dir, dir);
const linux = process.platform === 'linux';

/** `script` under the tracer, in `dir`: its exit code, and the lines the tracer wrote. */
function traced(script: string): { readonly code: number | null; readonly lines: readonly string[] } {
  assert.ok('bin' in tracer, JSON.stringify(tracer));
  const log = join(dir, 'log');
  const { status } = spawnSync(tracer.bin, [log, '/bin/sh', '-c', script], { cwd: dir, timeout: 20_000 });
  return { code: status, lines: readFileSync(log, 'utf8').split('\n') };
}

test('a program that outlives its parent is still traced, step for step', () => {
  if (!linux) return assert.ok('error' in tracer);
  writeFileSync(join(dir, 'late.txt'), 'read by the detached one\n');
  // The middle shell ends at once, so the inner one has no parent of its own when it is told to go and opens the file.
  const { code, lines } = traced("mkfifo go done; sh -c '(read x < go; cat late.txt; echo > done) &'; echo > go; read x < done");
  assert.equal(code, 0);
  assert.ok(lines.includes(`O ${join(dir, 'late.txt')}`), 'the detached read is recorded');
  assert.deepEqual(lines.filter((l) => l.startsWith('!')), [], 'no step is lost');
});

test('the exit code is the program\'s own, a signal included', () => {
  if (!linux) return assert.ok('error' in tracer);
  assert.deepEqual([traced('exit 0').code, traced('exit 7').code, traced('kill -9 $$').code], [0, 7, 137]);
});
