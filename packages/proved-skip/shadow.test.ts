// SPDX-License-Identifier: MIT
// Catches: a skip for a run that would now be red (an input changed, the clock or chance decided it, or a file changed while it ran), a
// shadow that hides the exit code of what it runs, and one that never finds anything to skip. The recorder is Linux only.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { exitOf, few, provedHere, provedSays, recorderIn, shadow } from './index.ts';
import type { Shadow } from './index.ts';

const dir = mkdtempSync(join(tmpdir(), 'proved-skip-test-'));
after(() => { rmSync(dir, { recursive: true, force: true }); });
const recorder = recorderIn(join(dir, 'store')), linux = process.platform === 'linux', env = { PATH: process.env['PATH'], HOME: dir };
const run = (...command: string[]): Shadow | null => recorder === null ? null : shadow(join(dir, 'store'), recorder, command, env);
const says = (s: Shadow | null): string =>
  s === null ? 'no recorder' : `${s.would} ${String(s.exit)}${s.wrong ? ' wrong' : ''}${s.lost.length === 0 ? ' kept' : ''}`;
const expect = (got: (Shadow | null)[], want: string[]): void => {
  const here = (w: string): string => !linux ? 'no recorder' : provedHere() === null ? w.replace('skip', 'run') : w;
  assert.deepEqual(got.map(says), want.map(here), JSON.stringify(got));
};

test('a pass is kept, stands while its file stays the same, and not when it changes', () => {
  const f = join(dir, 'word'), ask = ['sh', '-c', `[ "$(cat ${f})" = good ]`];
  writeFileSync(f, 'good');
  const first = run(...ask), again = run(...ask);
  writeFileSync(f, 'evil');
  expect([first, again, run(...ask)], ['run 0 kept', 'skip 0 kept', 'run 1']);
});

test('the proved program answers here, and what it does not say, or says against the plain code, is no skip', () => {
  const program = provedHere(), row = (state: number): Uint8Array => Uint8Array.from({ length: 65 }, (_, i) => i > 32 ? state : 1);
  const asked = [[1, 1], [1, 2], [0, 0]] as const, want = [true, false, false];
  assert.deepEqual(program === null ? want : asked.map(([kept, now]) => provedSays(program, row(kept), row(now))), want);
  const liar = join(dir, 'liar'), dead = join(dir, 'dead');
  writeFileSync(liar, '#!/bin/sh\ncat > /dev/null\necho 0\n', { mode: 0o755 }); writeFileSync(dead, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const by = (p: string | null): Shadow | null => recorder === null ? null : shadow(join(dir, 'store'), recorder, ['true'], env, p);
  const got = [by(program), by(program), by(liar), by(dead), by(join(dir, 'none')), by(null)];
  expect(got, ['run 0 kept', 'skip 0 kept', 'run 0 kept', 'run 0 kept', 'run 0 kept', 'run 0 kept']);
  // Only the liar is told apart, and only where there is a proved program to compare with or a stand-in for one.
  assert.deepEqual(got.map((s) => s?.apart ?? false), [false, false, linux, false, false, false]);
});

test('what no one can ask again keeps a run from being skipped, whoever looks at it', () => {
  // Each of these was skipped while it was red, until the recorder saw it. The command, and the reason it must give; none: it is kept.
  const js = (code: string): string[] => { const f = join(dir, `${String(++n)}.cjs`); writeFileSync(f, code); return [process.execPath, f]; };
  let n = 0;
  const testFile = join(dir, 'one.test.cjs');
  writeFileSync(testFile, "require('node:test').test('a', () => {});");
  writeFileSync(join(dir, 'number.sh'), '[ $PPID -gt 1 ]\n');
  const cases: readonly (readonly [string[], string])[] = [
    [js('Date.now()'), 'reads the clock in node'],
    [js("new (require('worker_threads').Worker)('Date.now()', { eval: true })"), 'reads the clock in node'],
    [js("require('child_process').execFileSync(process.execPath, ['-e', 'Date.now()'], { env: {} })"), 'reads the clock in node'],
    [js('performance.timeOrigin'), 'reads the clock in node (timeOrigin)'],
    [js("const fs = require('fs'); fs.fstatSync(fs.openSync(__filename)).mtimeMs"), 'reads the clock in node (times of an open file)'],
    [js("require('fs').promises.open(__filename).then(async (f) => { (await f.stat()).mtimeMs; await f.close(); })"),
      'reads the clock in node (times of an open file)'],
    [js("new (require('worker_threads').Worker)('Math.random()', { eval: true })"), 'reads the random in node (Math.random)'],
    [js("new (require('worker_threads').Worker)('Math.random()', { eval: true, env: {} })"), 'reads the random in node (a worker)'],
    [js("const vm = require('vm'); vm.runInContext('Math.random()', vm.createContext())"), 'reads the random in node (Math.random)'],
    [js("require('vm').runInNewContext('Math.random()')"), 'reads the random in node (another realm)'],
    [js("require('os').uptime()"), 'reads the clock in node (of the machine)'],
    [js("const vm = require('vm'); vm.runInContext('1', vm.createContext())"), ''],
    [[process.execPath, '--test', testFile], ''],
    [js('process.pid'), 'reads the process number in node'],
    [['sh', '-c', '[ $$ -gt 1 ]'], 'reads the process number in sh'],
    [['sh', join(dir, 'number.sh')], 'reads the process number in sh'],
    [['sh', '-c', '[ 1 -gt 0 ]'], ''],
    [js("process.emitWarning('a word')"), ''],
    [js('performance.now()'), 'reads the elapsed-time in node'],
    [js('process.hrtime.bigint()'), 'reads the elapsed-time in node'],
    [js('process.memoryUsage().rss'), 'reads the elapsed-time in node'],
    [js("require('fs').statfsSync('/').bfree"), 'reads the free-disk in node'],
    [['sh', '-c', 'df / > /dev/null'], 'reads the free-disk in df'],
    [['sh', '-c', `ls /usr > /dev/null; mkdir ${dir}/gone; rmdir ${dir}/gone`], ''],
    [['mkdir', join(dir, 'made')], `changed while it ran: ${join(dir, 'made')}`], // a second time it would be red
    [['sh', '-c', 'cat /proc/self/stat > /dev/null'], 'reads the process number in cat'],
    [js("require('fs').readFileSync('/proc/self/status')"), 'reads the process number in node'],
    [js('Math.random()'), 'reads the random in node (Math.random)'],
    [js("require('crypto').randomInt(3)"), 'reads the random in node (crypto)'],
    [js("require('crypto').getRandomValues(new Uint8Array(1))"), 'reads the random in node (crypto)'],
    [['sh', '-c', 'date > /dev/null'], 'reads the clock in date'],
    [['sh', '-c', 'head -c1 /dev/urandom > /dev/null'], 'reads random bytes from /dev'],
    [['sh', '-c', `cd ${dir}; rm -rf g; git init -q g; git -C g -c user.name=a -c user.email=a@a commit -q --allow-empty -m x`], 'reads the clock in git'],
    [js("const s = require('net').createServer().listen(0, '127.0.0.1', () => require('net').connect(9, '127.0.0.1').on('error', () => s.close()))"),
      'a server not its own: port 9'],
    [js("const s = require('net').createServer((c) => c.end()).listen(0, '127.0.0.1', () => " +
      "require('net').connect(s.address().port, '127.0.0.1').on('close', () => s.close()).resume())"), ''],
    [js("require('fs').statSync(__filename).size"), ''],
  ];
  const wrong = cases.flatMap(([command, reason]) => {
    const got = run(...command), right = reason === '' ? got?.lost.length === 0 : got?.lost.includes(reason) === true;
    if ((got?.exit ?? 0) === 0 && (right || !linux)) return [];
    return [`${command.join(' ')} ended with ${String(got?.exit)}, want "${reason}", got ${JSON.stringify(got?.lost)}`];
  });
  assert.deepEqual(wrong, []);
});

test('the times of a file count for one that looks at them, and a new variable for all', () => {
  const f = join(dir, 'aged'), code = join(dir, 'aged.cjs');
  writeFileSync(f, ''); writeFileSync(code, `require('fs').statSync(${JSON.stringify(f)}).mtimeMs`);
  const first = run(process.execPath, code), again = run(process.execPath, code);
  utimesSync(f, 1000, 1000);
  const aged = run(process.execPath, code);
  const more = recorder === null ? null : shadow(join(dir, 'store'), recorder, [process.execPath, code], { ...env, NEW: '1' });
  expect([first, again, aged, more], ['run 0 kept', 'skip 0 kept', 'run 0 kept', 'run 0 kept']);
});

test('a file that another program changes while the run goes on is not what it passed on', () => {
  const f = join(dir, 'during');
  writeFileSync(f, 'good');
  const got = run('sh', '-c', `read x < ${f}; echo evil > ${f}; [ "$x" = good ]`);
  expect([got], ['run 0']);
});

test('the exit code is the command\'s own, and a green one is red where the two programs differ', () => {
  const asked = [[0, false], [0, true], [3, false], [3, true]] as const;
  assert.deepEqual(asked.map(([exit, apart]) => exitOf({ exit, apart })), [0, 1, 3, 3]);
  assert.deepEqual([[], ['a'], ['a', 'b', 'c'], ['a', 'b', 'c', 'd', 'e']].map(few), ['', 'a', 'a; b; c', 'a; b; c and 2 more']);
});

test('nothing comes in on standard input', () => {
  expect([run('sh', '-c', '[ -z "$(cat)" ]')], ['run 0 kept']);
});

test('a second tracer inside is named, not only failed', () => {
  const got = run(recorder ?? '', join(dir, 'inner'), 'true');
  assert.equal(got?.lost.some((l) => l.startsWith('a tracer of its own')) ?? false, linux, JSON.stringify(got));
});
