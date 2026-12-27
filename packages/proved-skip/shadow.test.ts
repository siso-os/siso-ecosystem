// SPDX-License-Identifier: MIT
// Catches: a skip for a run that would now be red (an input changed, the clock or chance decided it, or a file changed while it ran), a
// shadow that hides the exit code of what it runs, and one that never finds anything to skip. The recorder is Linux only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { exitOf, few, notACage, provedHere, provedSays, recorderIn, shadow } from './index.ts';
import type { Shadow } from './index.ts';
import { certify } from './worlds.ts';
import { WORLDS } from './worlds.core.ts';

const dir = mkdtempSync(join(tmpdir(), 'proved-skip-test-'));
after(() => { rmSync(dir, { recursive: true, force: true }); });
const recorder = recorderIn(join(dir, 'store')), linux = process.platform === 'linux', env = { PATH: process.env['PATH'], HOME: dir };
const run = (...command: string[]): Shadow | null => recorder === null ? null : shadow(join(dir, 'store'), recorder, command, env);
/** `stands`: nothing has changed for the kept pass, but it was not shown to be green where the clock is sped up, so it is no skip. */
const says = (s: Shadow | null): string => s === null ? 'no recorder'
  : `${s.why[0] === 'not shown to be green where the clock is sped up' ? 'stands' : s.would} ${String(s.exit)}`
    + `${s.wrong ? ' wrong' : ''}${s.lost.length === 0 ? ' kept' : ''}`;
const expect = (got: (Shadow | null)[], want: string[]): void => {
  const here = (w: string): string => !linux ? 'no recorder' : provedHere() === null ? w.replace(/skip|stands/, 'run') : w;
  assert.deepEqual(got.map(says), want.map(here), JSON.stringify(got));
};

test('a pass is kept, stands while its file stays the same, and not when it changes', () => {
  const f = join(dir, 'word'), ask = ['sh', '-c', `[ "$(cat ${f})" = good ]`];
  writeFileSync(f, 'good');
  const first = run(...ask), again = run(...ask);
  if (first !== null) {
    assert.ok((first.kinds['V'] ?? 0) >= 2 && (first.kinds['O'] ?? 0) >= 1, JSON.stringify(first.kinds));
    assert.ok(Array.isArray(first.numbers));
  }
  writeFileSync(f, 'evil');
  expect([first, again, run(...ask)], ['run 0 kept', 'skip 0 kept', 'run 1']);
});

test('a pass that another recorder kept is no skip, though nothing else changed', () => {
  const other = join(dir, 'ftrace'), by = (rec: string): Shadow | null => recorder === null ? null : shadow(join(dir, 'store'), rec, ['echo'], env);
  if (recorder !== null) { copyFileSync(recorder, other); appendFileSync(other, '\0'); }
  const got = [by(recorder ?? ''), by(recorder ?? ''), by(other), by(other)];
  expect(got, ['run 0 kept', 'skip 0 kept', 'run 0 kept', 'skip 0 kept']);
  if (provedHere() !== null) assert.deepEqual(got[2]?.why, ['kept by another rule or toolchain']);
});

test('the proved program answers here, and what it does not say, or says against the plain code, is no skip', () => {
  const program = provedHere(), row = (state: number): Uint8Array => Uint8Array.from({ length: 65 }, (_, i) => i > 32 ? state : 1);
  const asked = [[1, 1], [1, 2], [0, 0]] as const, want = [true, false, false];
  assert.deepEqual(program === null ? want : asked.map(([kept, now]) => provedSays(program, row(kept), row(now))), want);
  const liar = join(dir, 'liar'), dead = join(dir, 'dead');
  writeFileSync(liar, '#!/bin/sh\ncat > /dev/null\necho 0\n', { mode: 0o755 }); writeFileSync(dead, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const by = (p: string | null): Shadow | null => recorder === null ? null : shadow(join(dir, 'store'), recorder, ['true'], env, p);
  const got = [by(program), by(program), by(liar), by(dead), by(join(dir, 'none')), by(null)];
  expect(got, ['run 0 kept', 'skip 0 kept', 'run 0', 'run 0 kept', 'run 0 kept', 'run 0 kept']);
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

// The fixed world. What cannot be asked again in the real one is an input there, so a pass is kept, and the next run sees the very same.
const inWorld = (world: string, ...command: string[]): Shadow | null =>
  recorder === null ? null : shadow(join(dir, 'store'), recorder, command, env, provedHere(), world);
const script = (name: string, code: string): string[] => { const f = join(dir, name); writeFileSync(f, code); return [process.execPath, f]; };

test('in a fixed world the clock and random bytes are the same each time, and other ones in another world', () => {
  const out = join(dir, 'drawn');
  // Each writes what it saw. That file is the run's own change, and bash asks for its process number at every start: only those are let through.
  const saw: readonly (readonly [string, string])[] = [
    ['sh', 'date -u +%Y-%m-%dT%H'], ['bash', 'echo $EPOCHSECONDS | cut -c1-8'],
    ['python3', 'import os, random; print(os.urandom(8).hex(), random.random(), hash("a"))'],
    ['sh', 'head -c 300000 /dev/urandom | sha256sum; head -c 8 /dev/random | od -An -tx1'],
    ['sh', `cd ${dir}; { date -u -r drawn +%F; touch new; stat -c %y new | cut -c1-10; touch -d 2001-02-03 old; date -r old +%F; rm new old; }`],
    ['node', `(() => { const f = '${dir}/new', s = require('fs'), at = Date.now(); s.writeFileSync(f, ''); const age = s.statSync(f).mtimeMs - at;
      s.rmSync(f); return age > -20 && age < 5000 ? new Date(at).getFullYear() : 'a date of another clock'; })()`],
    ['node', "new Date().toISOString().slice(0, 13)"], ['node', "Math.random()"], ['node', "require('crypto').randomBytes(8).toString('hex')"],
    ['node', "require('crypto').randomUUID()"], ['node', "require('child_process').execFileSync(process.execPath, ['-p', 'Math.random()']).toString()"],
    ['node', "[1, 2].map(() => require('child_process').execFileSync('python3', ['-c', 'import os; print(os.urandom(4).hex())']).toString()).join()"],
    ['node', "Math.round(performance.timeOrigin / 1e5)"],
  ];
  const wrong = saw.flatMap(([by, code]) => {
    const command = by === 'node' ? [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(out)}, String(${code}))`]
      : by === 'python3' ? ['sh', '-c', `python3 -B -c '${code}' > ${out}`] : [by, '-c', `${code} > ${out}`];
    const look = (world: string): string => {
      rmSync(out, { force: true });
      const got = inWorld(world, ...command), text = got === null ? 'none' : readFileSync(out, 'utf8');
      const lost = (got?.lost ?? []).filter((l) =>
        l !== `changed while it ran: ${out}` && l !== `changed while it ran: ${dir}` && l !== 'reads the process number in bash');
      return `${text} ${lost.join('; ')}`;
    };
    const one = look('1700000000-a'), again = look('1700000000-a'), other = look('1500000000-b');
    const halves = by === 'node' && code.startsWith('[1, 2]') && one.split(/[\s,]+/)[0] === one.split(/[\s,]+/)[1];
    return !linux || (one === again && one !== other && one.endsWith(' ') && !halves) ? [] : [JSON.stringify([code, one, again, other])];
  });
  assert.deepEqual(wrong, []);
});

test('a fixed clock runs on: a wait ends, a duration is not 0, and it does not go back', () => {
  const code = `const t = Date.now(); let last = t; while (Date.now() < t + 30) { const n = Date.now(); if (n < last) process.exit(3); last = n; }
setTimeout(() => process.exit(Date.now() - t >= 49 && Date.now() - t < 5000 ? 0 : 4), 20);`;
  expect([inWorld('1700000000-a', ...script('wait.cjs', code)), inWorld('1700000000-a', 'sh', '-c', 'timeout 1 sleep 9; [ $? = 124 ]')],
    ['run 0 kept', 'run 0 kept']);
});

test('one planted fault for each fixed input: each is caught, by the kept pass that no longer stands or by the run in the real world', () => {
  // Red on a real date, a real draw: green in the fixed world and skipped there, which is why one run a day has to be a real one.
  const late = script('late.cjs', 'process.exit(new Date().getFullYear() > 2023 ? 1 : 0)');
  expect([inWorld('1700000000-a', ...late), inWorld('1700000000-a', ...late), inWorld('1800000000-a', ...late), run(...late)],
    ['run 0 kept', 'stands 0 kept', 'run 1', 'run 1']);
  const drew = script('drew.cjs', "process.exit(Number(require('crypto').randomBytes(8).readBigUInt64LE() % 1000003n) === WANT ? 0 : 1)");
  const [, file = ''] = drew, text = readFileSync(file, 'utf8');
  writeFileSync(file, "require('fs').writeSync(1, ''); process.exit(0)");
  expect([inWorld('1700000000-a', ...drew)], ['run 0 kept']);
  writeFileSync(file, text.replace('WANT', '-1'));
  expect([inWorld('1700000000-a', ...drew)], ['run 1']); // the code that draws changed: the kept pass does not stand
  // A pass of one world says nothing in another, nor in the real one, nor the other way round.
  const ok = script('ok.cjs', 'process.exit(0)');
  expect([run(...ok), inWorld('1700000000-a', ...ok), inWorld('1700000000-b', ...ok), inWorld('1700000000-a', ...ok), run(...ok)],
    ['run 0 kept', 'run 0 kept', 'run 0 kept', 'stands 0 kept', 'skip 0 kept']);
});

/** A stand-in for the recorder, which sees nothing and ends as it is told, and one for the proved program, which always says skip. */
function standIns(): { ends: (code: number) => void; blind: string; yes: string } {
  const code = join(dir, 'code'), blind = join(dir, 'blind'), yes = join(dir, 'yes'), ends = (n: number): void => { writeFileSync(code, String(n)); };
  writeFileSync(blind, `#!/bin/sh\n: > "$1"\nexit "$(cat '${code}')"\n`, { mode: 0o755 });
  writeFileSync(yes, '#!/bin/sh\ncat > /dev/null\necho 1\n', { mode: 0o755 });
  ends(0);
  return { ends, blind, yes };
}

test('PLANTED: a red shadow retires a real-world hit, and a stand-in can never apply one', () => {
  const { ends, blind, yes } = standIns(), store = join(dir, 'store');
  const ask = (program: string | null): Shadow => shadow(store, blind, ['blind'], env, program, '', '', 'apply');
  assert.equal(ask(yes).would, 'run');
  ends(7);
  const red = ask(yes);
  assert.deepEqual([red.would, red.skipped, red.exit, red.wrong], ['skip', false, 7, true]);
  ends(0);
  assert.deepEqual(ask(provedHere()).why, ['no pass is kept']);
  ends(8);
  const missing = ask(null);
  assert.deepEqual([missing.skipped, missing.exit, missing.why], [false, 8, ['the proved program gave no answer']]);
});

test('what a command takes over from whoever starts it is part of what its pass is kept for', () => {
  const { blind, yes } = standIns(), own = process.umask();
  const ask = (): string => says(shadow(join(dir, 'store'), blind, ['taken over'], env, yes));
  try {
    assert.deepEqual([ask(), ask()], ['run 0 kept', 'skip 0 kept']);
    process.umask(own ^ 0o070);
    assert.deepEqual([ask(), ask()], ['run 0 kept', 'skip 0 kept'], 'under another umask the first pass answers nothing');
  } finally { process.umask(own); }
  assert.equal(ask(), 'skip 0 kept');
  // With the recorder, and a limit that the shell sets: the check looks at it, and no file or call shows that.
  const bin = join(import.meta.dirname, 'bin', 'siso-proved-skip.ts'), at = join(dir, 'limited'), small = join(dir, 'small.sh');
  writeFileSync(small, '[ "$(ulimit -Sf)" = unlimited ]\n');
  const under = (limit: string): string => spawnSync('sh', ['-c', `${limit}; exec "$@"`, '_', process.execPath, bin, at, '--', 'sh', small],
    { cwd: dir, encoding: 'utf8' }).stderr.split(';')[0] ?? '';
  if (linux) assert.deepEqual([under(':'), under(':'), under('ulimit -Sf 100000')],
    ['proved-skip: would run (no pass is kept)', 'proved-skip: would skip', 'proved-skip: would run (no pass is kept)']);
});

test('in a fixed world a pass is a skip only once it was green in all four worlds, and one wrong skip takes that back', () => {
  const { ends, blind, yes } = standIns(), store = join(dir, 'store');
  const ask = (world = '1700000000-a'): Shadow => shadow(store, blind, ['four'], env, yes, world), said = (...all: Shadow[]): string[] => all.map(says);
  assert.deepEqual(said(ask(), ask(), ask()), ['run 0 kept', 'stands 0 kept', 'stands 0 kept']);
  assert.deepEqual(certify(store, (w) => ({ ...ask(), exit: w === WORLDS[2] ? 1 : 0 })).cacheable, false);
  assert.deepEqual(said(ask()), ['stands 0 kept'], 'red where elapsed time is sped up');
  assert.deepEqual(certify(store, () => ask()), { cacheable: true, why: [], exit: 0 });
  assert.deepEqual(said(ask(), ask()), ['skip 0 kept', 'skip 0 kept']);
  ends(1);
  assert.deepEqual(said(ask()), ['skip 1 wrong']);
  ends(0);
  assert.deepEqual(said(ask()), ['stands 0 kept'], 'what was admitted has been wrong once');
  // In the real world a run that looks at a clock is never kept, so there is nothing to show.
  assert.deepEqual(said(ask(''), ask('')), ['run 0 kept', 'skip 0 kept']);
});

test('what a fixed world cannot fix still keeps a run from being kept', () => {
  const cases: readonly (readonly [string[], string])[] = [
    [['openssl', 'rand', '-hex', '4'], 'reads the process number in openssl'], // it stirs that in, so its bytes may differ all the same
    [script('key.cjs', "require('crypto').generateKeyPairSync('ec', { namedCurve: 'P-256' })"), 'reads the random in node (crypto)'],
    [script('up.cjs', "require('os').uptime()"), 'reads the clock in node (of the machine)'],
    [script('pid.cjs', 'process.pid'), 'reads the process number in node'],
    [script('now.cjs', 'performance.now()'), 'reads the elapsed-time in node'],
  ];
  const wrong = cases.flatMap(([command, reason]) => {
    const got = inWorld('1700000000-a', ...command);
    return got === null || got.lost.includes(reason) ? [] : [`${command.join(' ')}: want "${reason}", got ${JSON.stringify(got.lost)}`];
  });
  assert.deepEqual(wrong, []);
  if (recorder !== null) assert.throws(() => inWorld('today', 'true'), /a world is <second>-<seed>, not today/);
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

test('what is only left out in a cage is not left out where there is none', () => {
  const openReasons = notACage();
  assert.notDeepEqual(openReasons, []);
  const pid1 = linux ? readFileSync('/proc/1/comm', 'utf8').trim() : '';
  assert.equal(openReasons.includes('the first process is not bwrap'), pid1 !== 'bwrap');
  if (linux) {
    assert.ok(openReasons.some((r) => r.startsWith('network: ')), JSON.stringify(openReasons));
    assert.ok(openReasons.some((r) => r.endsWith(' is not its own') || r.endsWith(' was there before')), JSON.stringify(openReasons));
  }
  const inCage = (cage: string, world = '1700000000-a'): unknown => recorder === null ? null
    : shadow(join(dir, 'store'), recorder, ['true'], env, provedHere(), world, cage);
  if (recorder !== null) {
    assert.throws(() => inCage('1000-1-1'), /this is no cage: /);
    assert.throws(() => inCage('1000-1-1', ''), /in a world/);
    assert.throws(() => inCage('one'), /not one/);
  }
});

test('nothing comes in on standard input', () => {
  expect([run('sh', '-c', '[ -z "$(cat)" ]')], ['run 0 kept']);
});

test('a second tracer inside is named, not only failed', () => {
  const got = run(recorder ?? '', join(dir, 'inner'), 'true');
  assert.equal(got?.lost.some((l) => l.startsWith('a tracer of its own')) ?? false, linux, JSON.stringify(got));
});

test('a trace that cannot be flushed cannot certify a green command', () => {
  if (recorder === null) { assert.equal(linux, false); return; }
  const done = spawnSync(recorder, ['/dev/full', 'true'], { encoding: 'utf8' });
  assert.deepEqual([done.status, done.stderr], [125, 'ftrace: incomplete trace\n']);
});
