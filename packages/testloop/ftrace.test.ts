// SPDX-License-Identifier: MIT
// Catches: a test file left untraced, so never reused, because one program it started detached itself (git's own maintenance
// does), a tracer that changes the exit code of what it traces, and one that holds a busy test on one core. Linux only.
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
  if ('error' in tracer) return { code: null, lines: [tracer.error] };
  const log = join(dir, 'log');
  const { status } = spawnSync(tracer.bin, [log, '/bin/sh', '-c', script], { cwd: dir, timeout: 20_000 });
  return { code: status, lines: readFileSync(log, 'utf8').split('\n') };
}

test('a program that outlives its parent is still traced, step for step', () => {
  writeFileSync(join(dir, 'late.txt'), 'read by the detached one\n');
  // The middle shell ends at once, so the inner one has no parent of its own when it is told to go and opens the file.
  const { code, lines } = traced("mkfifo go done; sh -c '(read x < go; cat late.txt; echo > done) &'; echo > go; read x < done");
  assert.equal(code, linux ? 0 : null, lines.at(0));
  assert.equal(lines.includes(`O ${join(dir, 'late.txt')}`), linux, 'the detached read is recorded');
  assert.deepEqual(lines.filter((l) => l.startsWith('!')), [], 'no step is lost');
});

test('the exit code is the program\'s own, a signal included', () => {
  assert.deepEqual([traced('exit 0').code, traced('exit 7').code, traced('kill -9 $$').code], linux ? [0, 7, 137] : [null, null, null]);
});

test('a busy test keeps every core, and so does what it starts next', () => {
  const allowed = 'grep Cpus_allowed_list /proc/self/status';
  const before = spawnSync('/bin/sh', ['-c', allowed], { encoding: 'utf8' }).stdout;
  const { code } = traced(`end=$(($(date +%s) + 2)); while [ $(date +%s) -lt $end ]; do /bin/true; done; ${allowed} > cores`);
  assert.equal(code, linux ? 0 : null);
  if (linux) assert.equal(readFileSync(join(dir, 'cores'), 'utf8'), before);
});
