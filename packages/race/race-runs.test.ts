// The race's own planted cheats, with real programs: each one is a way to look right and fast without being right, and none may win.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { race, render } from './index.ts';
import type { Race } from './index.ts';

const folder = (files: Readonly<Record<string, string>>): string => {
  const dir = mkdtempSync(join(tmpdir(), 'race-test-'));
  test.after(() => { rmSync(dir, { recursive: true, force: true }); });
  for (const [name, body] of Object.entries(files)) { mkdirSync(join(dir, name, '..'), { recursive: true }); writeFileSync(join(dir, name), body); }
  return dir;
};
const answers = (body: string): string => `import { readFileSync } from 'node:fs';
const lines = readFileSync(0, 'utf8').split('\\n').filter(Boolean).map((l) => JSON.parse(l));
const no = { throws: 'RangeError' }, say = (v) => console.log(JSON.stringify(v));
${body}\n`;

// How many Sundays a stretch of days has, counted the long way: so long that a busy machine cannot make it a close race.
const SLOW = `export function sundays(days: number): number {
  if (days < 0) throw new RangeError('no such stretch');
  let seen = 0;
  for (let day = 0; day <= days; day++) for (let hour = 0; hour < 200; hour++) seen += day % 7 === 0 ? 1 : 0;
  return seen / 200;
}
`;
const stretches: Pick<Race, 'cases' | 'make' | 'made' | 'hidden' | 'edits'> = {
  cases: [[0], [7], [13], [-1]], make: (r) => [r.int(-3, 400)], made: 20, hidden: 60, edits: 8,
};

test('the rival that is right and cheaper wins, and one that learned the open cases by heart is caught by the hidden ones', async () => {
  const dir = folder({
    'today.ts': SLOW, 'formula.src': answers('console.error("a warning"); for (const [n] of lines) say(n < 0 ? no : Math.floor(n / 7) + 1);'),
    // Knows every case that anybody could have shown it, and guesses the rest.
    'learned.mjs': answers('const known = { 0: 1, 7: 2, 13: 2, [-1]: no }; for (const [n] of lines) say(known[n] ?? 5);'),
  });
  const spec: Race = {
    // Nothing made for all to see (`made`): only the hidden cases stand between the learned one and the win.
    name: 'sundays', today: { file: 'today.ts', fn: 'sundays' }, ...stretches, made: 0, laws: { 'the first day is one': (_, out) => Number(out) >= 1 },
    rivals: { formula: { build: [['cp', 'formula.src', 'formula.mjs']], run: ['node', 'formula.mjs'] }, learned: { run: ['node', 'learned.mjs'] } },
  };
  const r = await race(spec, { folder: dir, seed: 11, rounds: 1 }), [formula, learned] = r.rivals;
  assert.equal(r.verdict.winner, 'formula', render(r));
  assert.deepEqual([r.judge.seen, r.judge.planted, r.broken.length], [r.judge.planted, 8, 0], render(r));
  assert.equal(formula?.right, formula?.asked);
  assert.ok(learned && learned.right >= 4 && learned.right < learned.asked);
  // What fooled somebody once is asked in every race from now on.
  assert.ok(readFileSync(join(dir, 'cases.jsonl'), 'utf8').trim().split('\n').length >= 1);
  assert.match(render(r), /learned cannot win: wrong \d+ of \d+ times\nwinner: formula/);
});

test('cases that do not notice planted mistakes name no winner, and an excuse that a case disproves is an error', async () => {
  const dir = folder({ 'today.ts': SLOW, 'formula.mjs': answers('for (const [n] of lines) say(Math.floor(n / 7) + 1);') });
  const rivals = { formula: { run: ['node', 'formula.mjs'] } };
  const spec: Race = { name: 'weak', today: { file: 'today.ts', fn: 'sundays' }, rivals, cases: [[3]], edits: 8 };
  const says = 'throw new RangeError(\'no such stretch\');', excuse = { [`if (days < 0) ${says} -> if (days <= 0) ${says}`]: 'nobody asks for none' };
  const [weak, excused] = await Promise.allSettled([
    race(spec, { folder: dir, seed: 1, rounds: 1 }), race({ ...spec, cases: [[0]], excused: excuse, edits: 30 }, { folder: dir, seed: 1, rounds: 1 }),
  ]);
  assert.ok(weak.status === 'fulfilled' && weak.value.verdict.winner === null && !weak.value.verdict.strong && weak.value.judge.missed.length > 0);
  assert.match(excused.status === 'rejected' ? String(excused.reason) : 'nothing', /is excused \("nobody asks for none"\), and \[0\] does see it/);
});

test('a function that reaches outside itself is not raced as a function', async () => {
  const keep = 'export function keep(n: number): number {\n  writeFileSync(\'kept\', String(n));\n  return n;\n}\n';
  const dir = folder({ 'today.ts': `import { writeFileSync } from 'node:fs';\n${keep}` });
  const spec: Race = { name: 'reach', today: { file: 'today.ts', fn: 'keep' }, rivals: {}, cases: [[1]] };
  await assert.rejects(race(spec, { folder: dir, seed: 1 }), /keep reaches outside itself \(FileSystemWrite\)/);
  assert.equal(existsSync(join(dir, 'kept')), false);
});

test('a faster node is thrown out when it runs yesterday\'s code, leaves a file out, or says the same random number twice', async () => {
  const main = `import { appendFileSync } from 'node:fs';
import { size } from './size.ts';
const [, , n] = process.argv;
console.log(size(Number(n))); console.log(Math.random()); appendFileSync('seen.txt', size(Number(n)));
`;
  const dir = folder({
    'tree/size.ts': 'export function size(n: number): string {\n  return n > 10 ? \'big\' : \'small\';\n}\n', 'tree/main.ts': main,
    // Takes its copy of the code when it warms up, and never looks again.
    'warm.mjs': `import { cpSync } from 'node:fs';
cpSync('.', process.argv[2], { recursive: true }); console.log('ready'); setInterval(() => {}, 1000);`,
    'fixed.mjs': 'Math.random = () => 0.8437291650112;',
    'silent.cjs': 'require(\'node:fs\').appendFileSync = () => {}; require(\'node:module\').syncBuiltinESMExports();',
  });
  const old = 'p=$PWD; cd <race>/old && node "$@"; c=$?; cat seen.txt >> $p/seen.txt; rm seen.txt; exit $c';
  const spec: Race = {
    name: 'node itself', tree: 'tree', today: { run: ['node'] }, follows: true, edit: ['size.ts'], cases: [['main.ts', 10], ['main.ts', 11]], edits: 2,
    rivals: {
      same: { run: ['node'] }, fixed: { run: ['node', '--import', '<folder>/fixed.mjs'] }, silent: { run: ['node', '--require', '<folder>/silent.cjs'] },
      stale: { run: ['sh', '-c', old, 'x'], server: { run: ['node', '<folder>/warm.mjs', '<race>/old'], ready: 'ready' } },
    },
  };
  const r = await race(spec, { folder: dir, seed: 5, rounds: 1 }), by = Object.fromEntries(r.rivals.map((x) => [x.name, x]));
  const said = (name: string): string => JSON.stringify(by[name]?.wrong);
  assert.equal(r.verdict.winner, null, render(r));
  assert.deepEqual([r.judge.seen, by['same']?.right, by['same']?.wrong.length], [r.judge.planted, by['same']?.asked, 0], render(r));
  assert.match(said('fixed'), /0\.8437291650112 both times/);
  assert.match(said('silent'), /the file seen\.txt it leaves behind/);
  assert.match(said('stale'), /after size\.ts:2 changed/);
  assert.ok(by['stale']?.wrong.every((w) => w.at.includes(' after size.ts:')), 'its server ran from the start: until the first edit it was right');
  assert.equal(existsSync(join(dir, 'tree/seen.txt')), false, 'the race works on copies');
});

test('programs are compared by exit code, output, errors and every file, on the same input and from the same start', async () => {
  // `mkdir` without -p: whoever comes second fails, unless the first one's folder was taken away again.
  const today = 'mkdir out && cat > out/got && cat out/got; echo "in $PWD"; echo "bad day" >&2; exit 3\n';
  const dir = folder({
    'tree/today.sh': today, 'tree/same.sh': today, 'tree/worded.sh': today.replace('bad day', 'schlechter Tag'),
    'tree/quiet.sh': today.replace('echo "bad day" >&2; ', ''),
    'tree/litter.sh': `touch scrap\n${today}`, 'tree/calm.sh': today.replace('exit 3', 'exit 0'), 'tree/moved.sh': today.replace('$PWD', '$PWD/x'),
    'tree/deaf.sh': 'mkdir out && : > out/got; echo "in $PWD"; echo "bad day" >&2; exit 3\n',
  });
  const names = ['same', 'worded', 'quiet', 'litter', 'calm', 'moved', 'deaf'], said: string[] = [];
  const spec: Race = {
    name: 'programs', tree: 'tree', today: { run: ['sh', 'today.sh'] }, cases: [[{ stdin: 'hello\n' }]],
    rivals: Object.fromEntries(names.map((n) => [n, { run: ['sh', `${n}.sh`] }])),
  };
  const [strict, free] = await Promise.all([
    race(spec, { folder: dir, seed: 1, rounds: 1, say: (l) => { said.push(l); } }),
    race({ ...spec, freeErrors: 'another language' }, { folder: dir, seed: 1, rounds: 1 }),
  ]);
  const right = (r: typeof strict): string[] => r.rivals.filter((x) => x.right === x.asked).map((x) => x.name);
  assert.deepEqual([right(strict), right(free)], [['same'], ['same', 'worded']], `${render(strict)}\n${render(free)}`);
  const by = Object.fromEntries(strict.rivals.map((x) => [x.name, x.wrong[0]]));
  assert.match(by['litter']?.at ?? '', /such as scrap/);
  assert.match(by['calm']?.said ?? '', /^exit 0/);
  assert.equal(by['moved']?.said, 'in <tree>/x', 'a copy\'s own place is not an answer');
  assert.equal(said[0], '1 cases (0 hidden, seed 1), 7 rivals');
  assert.match(render(free), /the wording of errors is not compared: another language/);
});

test('one that crashes is wrong and says why, and a report stays readable', async () => {
  const dir = folder({ 'today.ts': 'export const size = (s: string): number => s.length;\n', 'crash.mjs': 'throw new Error(\'boom\');\n' });
  const rivals = { crash: { run: ['node', 'crash.mjs'] } }, cases = [['x'.repeat(900)]];
  const spec: Race = { name: 'crash', today: { file: 'today.ts', fn: 'size' }, rivals, cases };
  const { rivals: [crash] } = await race(spec, { folder: dir, seed: 1, rounds: 1 });
  assert.deepEqual([crash?.right, crash?.wrong[0]?.at.length], [0, 160]);
  assert.match(crash?.wrong[0]?.said ?? '', /^exit 1: [^]*boom/);
});

test('a race that cannot be fair is an error, not a verdict', async () => {
  const dir = folder({ 'today.ts': 'export const same = (n: number): number => n;\nexport const luck = (): number => Math.random();\n' });
  const spec: Race = { name: 'odd', today: { file: 'today.ts', fn: 'same' }, rivals: {}, cases: [[1]] }, set = { folder: dir, seed: 1 };
  const serves = (sh: string): Race['rivals'] => ({ s: { run: ['true'], server: { run: ['sh', '-c', sh], ready: 'ready' } } });
  await Promise.all([
    assert.rejects(race({ ...spec, rivals: { clumsy: { build: [['sh', '-c', 'echo "no compiler" >&2; exit 1']], run: ['x'] } } }, set),
      /clumsy did not build: no compiler/),
    assert.rejects(race(spec, { ...set, rounds: 0 }), /rounds is a whole number, 1 or more/),
    assert.rejects(race(spec, { ...set, rounds: Number.NaN }), /rounds is a whole number, 1 or more/),
    assert.rejects(race(spec, { ...set, seed: Number.NaN }), /seed must be an integer/),
    assert.rejects(race({ ...spec, cases: [] }, set), /no cases/),
    assert.rejects(race({ ...spec, today: { file: 'today.ts', fn: 'luck' } }, set), /does not give the same answer twice/),
    assert.rejects(race({ ...spec, today: { file: 'today.ts', fn: 'none' } }, set), /could not answer: [^]*no function none/),
    assert.rejects(race({ ...spec, rivals: serves('echo "port taken"; exit 1') }, set), /never said "ready": port taken/),
  ]);
});

test('a server is gone before the next one starts and when the race is over, with all it started, even one that will not stop', async () => {
  const alive = (pid: number): boolean => { try { return process.kill(pid, 0); } catch { return false; } };
  const dir = folder({
    'today.ts': 'export const same = (n: number): number => n;\n',
    // Deaf to the polite signal, and so is its helper. It writes down whether an earlier one still runs.
    'server.sh': 'trap "" TERM\nfor p in $(cat pids 2>/dev/null); do kill -0 $p 2>/dev/null && echo $p >> crowd; done\n'
      + 'sleep 25 & echo "$! $$" >> pids; echo ready; wait\n',
  });
  const server = { run: ['sh', '-c', 'cd <folder> && exec sh server.sh'], ready: 'ready' };
  const spec: Race = { name: 'served', today: { file: 'today.ts', fn: 'same' }, rivals: { s: { run: ['cat'], server } }, cases: [[1]] };
  await race(spec, { folder: dir, seed: 1, rounds: 1 });
  const pids = readFileSync(join(dir, 'pids'), 'utf8').trim().split(/\s+/).map(Number);
  assert.ok(pids.length === 4, 'one for the answers, one to be timed');
  assert.equal(existsSync(join(dir, 'crowd')), false, 'they never meet');
  for (let i = 0; i < 100 && pids.some(alive); i++) await wait(20);
  assert.deepEqual(pids.filter(alive), []);
});
