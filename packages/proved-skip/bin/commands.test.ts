// SPDX-License-Identifier: MIT
// Catches: a command that hides the exit code of what it runs or says the wrong thing about it, and a race that finds no difference.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { provedHere } from '../index.ts';

const dir = mkdtempSync(join(tmpdir(), 'proved-skip-bin-')), linux = process.platform === 'linux';
after(() => { rmSync(dir, { recursive: true, force: true }); });
const node = (file: string, ...args: string[]): { status: number | null; out: string; err: string } => {
  const r = spawnSync(process.execPath, [join(import.meta.dirname, file), ...args], { encoding: 'utf8', cwd: dir });
  return { status: r.status, out: r.stdout, err: r.stderr };
};
const skip = (...args: string[]): { status: number | null; out: string; err: string } => node('./siso-proved-skip.ts', ...args);

test('siso-proved-skip: the exit code is the command\'s, and it says what a skip would have done', () => {
  for (const bad of [[], ['store'], ['store', '--'], ['store', 'true', 'x'], ['store', '--world=today', '--', 'true'],
    ['store', '--cage=1000-1-1', '--', 'true']]) {
    const r = skip(...bad);
    assert.deepEqual([r.status, r.err], [2, 'siso-proved-skip <store> [--world=<second>-<seed>] -- <command...>\n']);
  }
  const f = join(dir, 'word'), ask = ['store', '--', 'sh', '-c', `echo out; [ "$(cat ${f})" = good ]`];
  writeFileSync(f, 'good');
  const first = skip(...ask), again = skip(...ask);
  writeFileSync(f, 'evil');
  const red = skip(...ask), many = skip('store', '--', 'sh', '-c', `date > /dev/null; echo $$ > ${f}; cat /dev/urandom | head -c 1 > /dev/null`);
  if (!linux) assert.deepEqual([first.status, first.err], [2, 'siso-proved-skip: the recorder needs Linux and gcc\n']);
  else {
    assert.deepEqual([first.status, first.out, first.err], [0, 'out\n', 'proved-skip: would run (no pass is kept); this pass is kept\n']);
    const would = provedHere() === null ? 'run (the proved program gave no answer)' : 'skip';
    assert.deepEqual([again.status, again.err], [0, `proved-skip: would ${would}; this pass is kept\n`]);
    assert.deepEqual([red.status, red.err], [1, `proved-skip: would run (O ${f}); not kept (it ended with 1)\n`]);
    const date = skip('store', '--world=1000000000-a', '--', 'date', '-u', '+%Y-%m-%d');
    assert.deepEqual([date.out, date.err], ['2001-09-09\n', 'proved-skip: would run (no pass is kept); this pass is kept\n']);
    assert.match(many.err, /^proved-skip: would run \(no pass is kept\); not kept \([^;]+; [^;]+; [^;]+ and \d+ more\)\n$/);
    const noCage = skip('store', '--world=1000000000-a', '--cage=1000-1-1', '--', 'true');
    assert.notEqual(noCage.status, 0);
    assert.match(noCage.err, /this is no cage/);
  }
});

test('race-holds: the proved program and the plain code agree, and a program that always says skip is found out', () => {
  const liar = join(dir, 'liar'), dead = join(dir, 'dead');
  writeFileSync(liar, `#!${process.execPath}\nprocess.stdin.resume().on('end', () => console.log('1'.repeat(100000)));\n`, { mode: 0o755 });
  writeFileSync(dead, '#!/bin/sh\ncat > /dev/null\n', { mode: 0o755 });
  const caught = node('./race-holds.ts', liar), said = JSON.parse(caught.out) as Record<string, unknown>;
  assert.deepEqual([caught.status, said['status'], said['asked'], said['answered'], said['skip']], [1, 0, 100_000, 100_000, 100_000]);
  assert.equal(said['apart'], 70_756);
  assert.equal(said['first512'], 'f'.repeat(128));
  assert.equal(node('./race-holds.ts', dead).status, 1);
  const program = provedHere();
  if (program !== null) {
    const right = node('./race-holds.ts', program);
    assert.deepEqual([right.status, JSON.parse(right.out).apart, JSON.parse(right.out).skip], [0, 0, 29_244]);
  }
});
