// The rules of the replant check, with git and the judge answered for: no process starts here. replant-runs.test.ts holds the same rules to
// real guards. Each way a plant can be unusable must be told apart, because "green" from a guard that guards nothing is how an old bug comes back.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { field, parseJson } from '../contract/contract.api.ts';
import { ON_ASSERTION } from '../truth/index.ts';
import { here } from '../../test-support/here.ts';
import { scarGuardsMain } from './bin/siso-scar-guards.ts';
import { askedFor, readLedgers, readPlants, replantScars, touchedSince, unplantedNews } from './replant.ts';
import type { Programs } from './replant.ts';
import { SCAR_GUARD_ENV } from './repo-vaccines.ts';

// These tests put bugs back in repos of their own, so they still may when they run as somebody's guard.
delete process.env[SCAR_GUARD_ENV];

const PAY = 'export function charge(paid: boolean): number {\n  if (paid) return 0;\n  return 100;\n}\n';
const BUG = { file: 'src/pay.ts', search: '  if (paid) return 0;\n', replace: '' };
const row = (id: string, machineGuard = 'src/pay.test.ts', plant?: unknown): Record<string, unknown> =>
  ({ id, title: `old bug ${id}`, machineGuard, ...(plant === undefined ? {} : { plant }) });
const ledger = (scars: readonly unknown[], retired?: Readonly<Record<string, string>>): string =>
  JSON.stringify({ schema: 'siso.scars/1', scars, ...(retired ? { retired } : {}) });
const LIST = ['SCARS.json'];

const repoWith = (scars: readonly unknown[], files: Readonly<Record<string, string>> = {}): string => {
  const repo = mkdtempSync(join(tmpdir(), 'siso-replant-rules-'));
  test.after(() => { rmSync(repo, { recursive: true, force: true }); });
  const all = { 'src/pay.ts': PAY, 'src/pay.test.ts': "import './pay.ts';\n", 'src/hollow.test.ts': '', 'SCARS.json': ledger(scars), ...files };
  for (const [name, body] of Object.entries(all)) { mkdirSync(dirname(join(repo, name)), { recursive: true }); writeFileSync(join(repo, name), body); }
  return repo;
};

type Verdict = readonly [status: string, reason: string];
/** A judge that gives each row the verdict it is told, and git as it looks when `before` stood at the base and `changed` differs since. */
const programs = (verdicts: Readonly<Record<string, Verdict>>, before = '', changed: readonly string[] = [], inOne: Programs['inOne'] = () => []) => {
  const asked: string[][] = [], after = (args: readonly string[], flag: string): string => args[args.indexOf(flag) + 1] ?? '';
  const by: Programs = {
    inOne,
    git: (_repo, [verb = '', ...rest]) => {
      if (verb === 'rev-parse') return rest.includes('base^{commit}') ? 'abc' : null;
      if (verb === 'show') return rest[0] === 'base:./SCARS.json' ? before : null;
      return verb === 'diff' ? changed.join('\0') : '';
    },
    judge: (_repo, args) => {
      const list = field(parseJson(readFileSync(after(args, '--mutants'), 'utf8')), 'mutants');
      assert.ok(Array.isArray(list));
      const ids = list.map((m) => String(field(m, 'id')));
      asked.push([after(args, '--mode'), ...ids]);
      writeFileSync(after(args, '--out'), JSON.stringify({ mutants: ids.map((id) => ({ id, status: verdicts[id]?.[0], reason: verdicts[id]?.[1] })),
        clean: { runs: [{ test: 'node --test src/hollow.test.ts', harnessOk: true, tests: 3 },
          { test: 'node --test src/pay.test.ts', harnessOk: false, tests: 9 }] } }));
      return '';
    },
  };
  return { by, asked };
};
const CAUGHT: Verdict = ['KILLED', ON_ASSERTION], MISSED: Verdict = ['SURVIVED', 'green'];

test('only a guard that failed on an assertion has caught its bug, and one that stayed green makes the whole red', () => {
  const repo = repoWith([row('REAL', undefined, BUG), row('HOLLOW', 'src/hollow.test.ts', BUG), row('CRASH', undefined, BUG), row('BARE')]);
  const { by, asked } = programs({ REAL: CAUGHT, HOLLOW: MISSED, CRASH: ['KILLED', 'a test crashed; no assertion failed'] }), rows = readLedgers(repo, LIST);
  const r = replantScars(repo, rows, undefined, { by }), some = replantScars(repo, rows.slice(0, 2), rows, { by });
  assert.deepEqual(r.rows.map((x) => [x.scar, x.status]), [['REAL', 'caught'], ['HOLLOW', 'missed'], ['CRASH', 'broken']]);
  assert.deepEqual([r.ok, r.scars, r.planted, r.ran, r.caught, r.unplanted], [false, 4, 3, 3, 1, ['BARE']]);
  assert.deepEqual([some.ok, some.scars, some.ran], [false, 4, 2], 'one missed is red, also when none is broken');
  assert.equal(replantScars(repo, rows.slice(0, 1), rows, { by }).ok, true);
  assert.deepEqual(asked[0], ['clone', 'REAL', 'HOLLOW', 'CRASH'], 'in a copy, never in the repo itself');
  assert.equal(readFileSync(join(repo, 'src/pay.ts'), 'utf8'), PAY);
});

test('what the one process noticed is not asked again, the rest goes to the runner, and a guard is called green only by who ran it', async () => {
  const both = [row('SEEN', undefined, BUG), row('UNSEEN', undefined, BUG), row('HOLLOW', 'src/hollow.test.ts', BUG)];
  const repo = repoWith(both), rows = readLedgers(repo, LIST), green = { tests: 2, pass: 2, fail: 0, skipped: 0, todo: 0, cancelled: 0, fileFailed: false };
  const inOne = (first: number): Programs['inOne'] => (_repo, asks) => asks.map(({ id, guard, plant }) => (plant === undefined
    ? { id, counts: guard === 'src/pay.test.ts' ? { ...green, pass: first, skipped: 2 - first } : null, red: null }
    : { id, counts: null, red: id === 'SEEN' ? 'the case' : null }));
  const { by, asked } = programs({ SEEN: CAUGHT, UNSEEN: CAUGHT, HOLLOW: MISSED }, '', [], inOne(2));
  const r = replantScars(repo, rows, undefined, { by });
  assert.deepEqual([asked, r.caught, r.ok], [[['clone', 'UNSEEN', 'HOLLOW']], 2, false]);
  assert.deepEqual(r.clean, { 'src/pay.test.ts': green, 'src/hollow.test.ts': { ...green, tests: 3, pass: 3 } }, 'the second by the runner');
  const doubted = programs({ SEEN: MISSED, UNSEEN: MISSED, HOLLOW: MISSED }, '', [], inOne(1));
  const caught = replantScars(repo, rows, undefined, { by: doubted.by }).caught;
  assert.deepEqual([caught, doubted.asked[0]?.length], [0, 4], 'a guard that skips a test settles nothing');
  // `--guards` judges those same clean runs, and starts only what has none: here nothing, so an empty file passes as the runner said it did.
  const seen = programs({ SEEN: CAUGHT, UNSEEN: CAUGHT, HOLLOW: CAUGHT }, '', [], inOne(2)).by;
  const said = await here(() => scarGuardsMain(['--replant', '--guards', '--repo', repo], seen));
  assert.equal(said.status, 0, said.stdout);
  assert.match(said.stdout, /PASS old bugs put back: 3 of 3[^]*PASS src\/hollow\.test\.ts \(HOLLOW\): pass 3 of 3\nPASS scar guards: 2\/2 executed/);
  // A list the guards' own reader refuses is red, though every bug was caught.
  writeFileSync(join(repo, 'SCARS.json'), JSON.stringify({ scars: both }));
  const refused = await here(() => scarGuardsMain(['--replant', '--guards', '--repo', repo], seen));
  assert.match(`${String(refused.status)} ${refused.stdout}`, /^1 [^]*PASS old bugs put back: 3 of 3[^]*FAIL scar guards: 0\/1 executed/);
});

test('a plant that cannot be tried is broken and is not run', () => {
  const plants: Readonly<Record<string, readonly [guard: string | undefined, plant: unknown, why: RegExp]>> = {
    'GONE': [undefined, { ...BUG, search: 'no such line' }, /is in src\/pay\.ts 0 times, not once/], 'NOT-A-TEST': ['src/pay.ts', BUG, /is not a test/],
    'EDITS-TEST': [undefined, { ...BUG, file: 'src/hollow.test.ts' }, /plant edits a test/], 'SHAPE': [undefined, { file: 'src/pay.ts' }, /needs file, search/],
    'SHELL': ['src/$(x).test.ts', BUG, /plain path/], 'NOWHERE': ['src/none.test.ts', BUG, /is not a file in this repo/],
  };
  const repo = repoWith([...Object.entries(plants).map(([id, [guard, plant]]) => row(id, guard, plant)), row('GONE', undefined, BUG)]);
  const { by, asked } = programs({}), r = replantScars(repo, readLedgers(repo, LIST), undefined, { by });
  assert.deepEqual(r.rows.map((x) => x.status), Array.from({ length: 7 }, () => 'broken'));
  for (const [i, [, , why]] of Object.values(plants).entries()) assert.match(r.rows[i]?.detail ?? '', why);
  assert.match(r.rows[6]?.detail ?? '', /the id GONE is used twice in SCARS\.json/);
  assert.deepEqual([r.ok, r.caught, asked], [false, 0, []]);
});

test('putting old bugs back from inside a guard is refused, so none can start itself for ever', () => {
  const repo = repoWith([row('REAL', undefined, BUG)]), rows = readLedgers(repo, LIST), { by } = programs({ REAL: CAUGHT });
  process.env[SCAR_GUARD_ENV] = '1';
  try { assert.throws(() => replantScars(repo, rows, rows, { by }), /a guard started this/); } finally { delete process.env[SCAR_GUARD_ENV]; }
});

test('against a base: a new row needs its bug, no row may lose it or go without a reason, and an old bare row is left alone', () => {
  const old = [row('OLD'), row('KEPT', undefined, BUG)], { by } = programs({}, ledger(old));
  const news = (scars: readonly unknown[], retired?: Readonly<Record<string, string>>): readonly string[] =>
    unplantedNews(repoWith(scars, { 'SCARS.json': ledger(scars, retired) }), 'base', LIST, by).map((x) => x.split('. Fix')[0] ?? '');
  assert.deepEqual(news(old), []);
  assert.deepEqual(news([row('OLD'), row('KEPT'), row('NEW')]), ['KEPT lost its plant', 'NEW: new, with no plant']);
  assert.deepEqual(news([...old, row('NEW', undefined, BUG)]), []);
  assert.deepEqual([news([row('OLD')]), news([row('OLD')], { KEPT: 'done' })], [['KEPT is gone'], ['KEPT is gone']], 'a word is no reason');
  assert.deepEqual(news([row('OLD')], { KEPT: 'the relay seals every paid room itself now' }), []);
  assert.deepEqual(news([...old, row('OLD', 'src/hollow.test.ts')]), ['OLD: the id OLD is used twice in SCARS.json']);
  assert.throws(() => unplantedNews(repoWith(old), 'no-such-ref', LIST, by), /is not a commit/);
});

test('against a base, only a changed row, planted file or file the guard loads is tried', () => {
  const scars = [row('A', undefined, BUG), row('B', 'src/hollow.test.ts', { ...BUG, file: 'src/other.ts' })];
  const repo = repoWith(scars, {
    'src/other.ts': PAY, 'src/pay.test.ts': "import './helper.ts';\n", 'src/helper.ts': "import './deep.ts';\n", 'src/deep.ts': '',
  });
  const near = (changed: readonly string[], direct = false, before = ledger(scars)): readonly string[] =>
    touchedSince(repo, 'base', readLedgers(repo, LIST), LIST, direct, programs({}, before, changed).by).map((s) => s.key);
  assert.deepEqual([near([]), near(['src/pay.ts']), near(['src/hollow.test.ts'])], [[], ['A'], ['B']]);
  assert.deepEqual([near(['src/deep.ts']), near(['src/deep.ts'], true)], [['A'], []], 'a file its guard loads through another; direct leaves that out');
  assert.deepEqual(near([], false, ledger(scars.slice(0, 1))), ['B'], 'a row that is new');
  writeFileSync(join(repo, 'src/hollow.test.ts'), "import './built.js';\n");
  assert.deepEqual(near([]), ['B'], 'what cannot be followed may be what changed');
});

test('the command: 0 when every bug is caught, 1 on a hollow guard or a debt, 2 on what it cannot use', async () => {
  const real = row('REAL', undefined, BUG), before = ledger([real]);
  const run = async (scars: readonly unknown[], verdict: Verdict, ...args: readonly string[]) =>
    here((argv) => scarGuardsMain(argv, programs({ REAL: verdict }, before).by), '--replant', '--repo', repoWith(scars), ...args);
  const green = await run([real], CAUGHT), hollow = await run([real], MISSED), owed = await run([real, row('NEW')], CAUGHT, '--base', 'base');
  assert.deepEqual([green.status, hollow.status, owed.status], [0, 1, 1], green.stderr + hollow.stderr + owed.stderr);
  assert.match(green.stdout, /\nPASS old bugs put back: 1 of 1 caught by their guard; 1 of 1 rows carry their bug\n$/);
  assert.match(hollow.stdout, /^MISSED REAL \(src\/pay\.test\.ts\): stayed green with its own bug back/);
  assert.match(owed.stdout, /OWED {3}NEW: new, with no plant[^]*\nFAIL old bugs put back: 1 of 1/);
  for (const args of [['--touched'], ['--jobs', '0'], ['--only', 'NOPE'], ['--base', 'nope']]) {
    assert.equal((await run([real], CAUGHT, ...args)).status, 2, args.join(' '));
  }
});

test('several ledgers keep apart rows that share an id, and one with no title uses its symptom', () => {
  const [plain] = readPlants(ledger([row('SCAR-1', 'a.test.ts')]));
  const [other] = readPlants(ledger([{ id: 'SCAR-1', symptom: 'video stopped', machineGuard: 'b.test.ts', plant: BUG }]), 'memory/SCARS.json');
  assert.deepEqual([plain?.key, other?.key, other?.title, other?.plant], ['SCAR-1', 'memory/SCARS.json#SCAR-1', 'video stopped', BUG]);
  assert.throws(() => readPlants('{}'), /no scars array/);
});

test('an old bug can be asked for by its id alone, whichever list it is in, and an id in two lists means both', () => {
  const rows = [...readPlants(ledger([row('A', 'a.test.ts', BUG), row('BOTH', 'a.test.ts', BUG)])),
    ...readPlants(ledger([row('BOTH', 'b.test.ts', BUG), row('THERE', 'b.test.ts', BUG)]), 'more.json')];
  const got = (...names: readonly string[]) => askedFor(rows, names).map((r) => r.key);
  assert.deepEqual(got('THERE'), ['more.json#THERE']);
  assert.deepEqual(got('BOTH'), ['BOTH', 'more.json#BOTH']);
  assert.deepEqual(got('more.json#BOTH', 'A'), ['A', 'more.json#BOTH'], 'the full name still means one row');
  assert.throws(() => got('A', 'HERE'), /--only HERE: no such row/, 'part of an id is no name');
});
