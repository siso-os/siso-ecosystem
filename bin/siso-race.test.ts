// `siso race` answers with its exit code: 0 a winner, 1 none, 2 the race could not be run.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { splitCents } from '../packages/contract/money.ts';
import { field, parseJson } from '../packages/contract/contract.api.ts';
import { SeededRng } from '../packages/dst/index.ts';
import { makeTmp, put, runTs } from '../test-support/support.ts';
import type { Race } from '../packages/dst/race/index.ts';

const race = (...args: string[]): ReturnType<typeof runTs> => runTs('bin/siso-race.ts', args);
// Enough work that the rival wins by ten times: a close race may go either way on a busy machine.
const FILES = {
  'today.ts': `export function sundays(days: number): number {
  let seen = 0;
  for (let day = 0; day <= days; day++) for (let hour = 0; hour < 40; hour++) seen += day % 7 === 0 ? 1 : 0;
  return seen / 40;
}
`,
  'rival.mjs': `import { readFileSync } from 'node:fs';
for (const l of readFileSync(0, 'utf8').split('\\n').filter(Boolean)) console.log(Math.floor(JSON.parse(l)[0] / 7) + Number(process.argv[2]));
`,
  'race.ts': `const rival = (more: string) => ({ run: ['node', 'rival.mjs', more] });
export const race = {
  name: 'sundays', today: { file: 'today.ts', fn: 'sundays' }, rivals: { right: rival('1'), wrong: rival('2') },
  cases: [[0], [6], [7], [13]], make: (r: { int(a: number, b: number): number }) => [r.int(0, 400)], made: 5, hidden: 20, edits: 8,
};
`,
};

test('a winner is exit 0, and --seed and --json do what they say', (t) => {
  const dir = makeTmp(t);
  put(dir, FILES);
  const r = runTs('bin/siso.ts', ['race', dir, '--seed', '4', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const said = parseJson(r.stdout);
  assert.deepEqual([field(field(said, 'verdict'), 'winner'), field(field(said, 'judge'), 'seed')], ['right', 4]);
  assert.match(r.stderr, /^29 cases \(20 hidden, seed 4\), 2 rivals$/m);
});

test('no winner is exit 1, and it says why', (t) => {
  const dir = makeTmp(t);
  put(dir, { ...FILES, 'race.ts': FILES['race.ts'].replace("right: rival('1'), ", '') });
  const r = race(dir), timed = race(dir, '--rounds', '2', '--json');
  assert.deepEqual([r.status, timed.status], [1, 1], r.stderr);
  assert.match(r.stdout, /^wrong cannot win: wrong \d+ of \d+ times\nno winner: nobody was right and clearly cheaper$/m);
  const rivals = field(parseJson(timed.stdout), 'rivals');
  assert.deepEqual(Array.isArray(rivals) ? rivals.map((x) => (field(x, 'clock') as unknown[]).length) : [], [2], '--rounds is the number of rounds');
});

test('a race that cannot be run is exit 2, and it says what is missing', (t) => {
  const dir = makeTmp(t), empty = makeTmp(t);
  put(dir, { ...FILES, 'race.ts': 'export const race = { name: \'half\' };\n' });
  const none = race(), no = race(empty), half = race(dir);
  put(dir, FILES);
  const rounds = race(dir, '--rounds', '0');
  assert.deepEqual([none, no, half, rounds].map((r) => r.status), [2, 2, 2, 2]);
  assert.match(none.stderr, /^usage: siso race <folder>/);
  assert.match(no.stderr, /siso race: no .*race\.ts/);
  assert.match(half.stderr, /exports no `race` with a name, today and rivals/);
  assert.match(rounds.stderr, /siso race: race: rounds is a whole number, 1 or more/);
});

test('--help is exit 0 and races nothing, and the race it shows is a real one', async (t) => {
  const dir = makeTmp(t);
  put(dir, FILES);
  const help = race(dir, '--help');
  assert.deepEqual([help.status, help.stdout], [0, '']);
  assert.match(help.stderr, /The folder holds a race\.ts that exports `race`/);
  assert.match(help.stderr, /A program races as .*`follows: true` and `edit: \[files\]`/);
  assert.match(help.stderr, /Exit 0: a winner\. 1: none.* 2: /);
  const shown = /^ {2}export const race[^]*?^ {2}\};$/m.exec(help.stderr)?.[0] ?? '', file = join(dir, 'shown.ts');
  writeFileSync(file, shown.replace(': Race', ''));
  const { race: spec } = await import(pathToFileURL(file).href) as { race: Race };
  assert.deepEqual([spec.name, spec.tree, spec.today], ['split cents', '../..', { file: 'packages/contract/money.ts', fn: 'splitCents' }]);
  assert.deepEqual(Object.values(spec.rivals).map((r) => 'run' in r && r.build?.length), [1]);
  const [total, weights] = spec.cases?.[0] ?? [], holds = spec.laws?.['no cent is lost'];
  assert.ok(holds?.([total, weights], splitCents(total as Parameters<typeof splitCents>[0], weights as number[])));
  assert.equal(spec.make?.(new SeededRng(1)).length, 2);
});
