// SPDX-License-Identifier: MIT
// Catches: a command that hides the exit code of what it runs or says the wrong thing about it, and a race that finds no difference.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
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
    ['store', '--cage=1000-1-1', '--', 'true'], ['store', '--apply', '--world=1000000000-a', '--', 'true']]) {
    const r = skip(...bad);
    assert.deepEqual([r.status, r.err], [2, 'siso-proved-skip <store> [--apply | --world=<second>-<seed>] -- <command...>\n']);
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

test('PLANTED: --apply skips only a verified hit and runs a red check after a same-size edit', () => {
  const input = join(dir, 'input'), command = ['--', 'sh', '-c', 'echo ran; [ "$(cat input)" = good ] || exit 7'];
  const apply = (): ReturnType<typeof skip> => skip('active', '--apply', ...command);
  writeFileSync(input, 'good');
  const first = apply(), hit = apply();
  assert.deepEqual([first.status, first.out], [0, 'ran\n']);
  if (provedHere() !== null) {
    assert.deepEqual([hit.status, hit.out, hit.err], [0, '', 'proved-skip: skipped (verified pass)\n']);
    const audit = skip('active', ...command);
    assert.deepEqual([audit.status, audit.out, audit.err], [0, 'ran\n', 'proved-skip: would skip; this pass is kept\n']);
    const log = readFileSync(join(dir, 'active', 'said.jsonl'), 'utf8').trim().split('\n').map((line) => parseJson(line)).filter(isRecord);
    assert.deepEqual(log.map((row) => row['skipped']), [false, true, false]);
    const pass = join(dir, 'active', `${String(log[0]?.['key'])}.json`);
    writeFileSync(pass, readFileSync(pass, 'utf8').replace(/"toolchain":"[a-f0-9]+"/, '"toolchain":""'));
    const unsigned = apply();
    assert.deepEqual([unsigned.status, unsigned.out], [0, 'ran\n']);
    assert.match(unsigned.err, /kept by another rule or toolchain/);
  } else assert.deepEqual([hit.status, hit.out], [0, 'ran\n']);
  writeFileSync(input, 'evil');
  const red = apply();
  assert.deepEqual([red.status, red.out], [7, 'ran\n']);
  if (linux) assert.match(red.err, /would run \(O .*input\); not kept \(it ended with 7\)/);
});

test('--apply runs the check uncached when gcc is missing', () => {
  const bin = join(import.meta.dirname, 'siso-proved-skip.ts');
  const r = spawnSync(process.execPath, [bin, 'uncached', '--apply', '--', '/bin/sh', '-c', 'echo ran; exit 9'],
    { encoding: 'utf8', cwd: dir, env: { ...process.env, PATH: dir } });
  assert.deepEqual([r.status, r.stdout, r.stderr], [9, 'ran\n', 'proved-skip: no recorder, running without a cache\n']);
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
