// siso-ach-mutate fast paths keep the slow path's verdicts: a warm run replays every verdict and runs no test, a killed
// mutant's killer test is remembered, pooled clones never outnumber --jobs, children run with TZ=UTC, and the schemata
// gate splits spawn-capable closures (never in RAM) from fs-only ones (in RAM only on request).
import { describe, it } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canUseSchemata, testClosure } from '../lib/schemata-hook.ts';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '../bin/siso-ach-mutate.ts');
const SRC = 'export const add = (a: number, b: number): number => a + b;\nexport const isPos = (n: number): boolean => n > 0;\n';
// Every run of the test file logs "<mutant id or base> <cwd>" (an fs closure, so --mode auto runs it on disk in a clone).
const TEST = [
  "import { test } from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { appendFileSync } from 'node:fs';",
  "import { add, isPos } from './m.ts';",
  "appendFileSync(process.env['RUN_LOG'] ?? '/dev/null', `${process.env['SISO_ACH_MUTANT_ID'] ?? 'base'} ${process.cwd()}\\n`);",
  "test('utc', () => assert.equal(process.env['TZ'], 'UTC'));",
  "test('add', () => assert.equal(add(2, 3), 5));",
  "test('pos', () => { assert.equal(isPos(5), true); assert.equal(isPos(0), false); });",
].join('\n');

function tmp(t: TestContext, label: string): string {
  const d = mkdtempSync(join(tmpdir(), `siso-achperf-${label}-`));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}
function put(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
}
function fixture(t: TestContext): { repo: string; log: string } {
  const repo = tmp(t, 'repo');
  const mut = (id: string, search: string, replace: string) => (
    { id, invariant: 'm.inv', file: 'src/m.ts', search, replace, test: 'node --test src/m.test.ts', tier: 'unit' }
  );
  put(repo, {
    'src/m.ts': SRC, 'src/m.test.ts': `${TEST}\n`,
    'INVARIANTS.json': JSON.stringify({ invariants: [{ id: 'm.inv', module: 'm', statement: 'add sums and zero is not positive', harm: 2 }] }),
    'mutants.json': JSON.stringify({ mutants: [mut('P1', 'a + b', 'a - b'), mut('P2', 'n > 0', 'n >= 0'), mut('P3', 'a + b;', 'a * b;')] }),
  });
  const log = join(tmp(t, 'log'), 'runs.log');
  writeFileSync(log, '');
  return { repo, log };
}
type Ledger = { renamed?: { id: string; by: string }[]; K: string[]; mutants: { id: string; status: string; reason: string }[] };
function run(repo: string, log: string, iso: string, ...extra: string[]): { status: number | null; ledger: Ledger; runs: string[]; stderr: string } {
  writeFileSync(log, '');
  const r = spawnSync(process.execPath, [CLI, '--repo', repo, '--invariants', join(repo, 'INVARIANTS.json'), '--mutants', join(repo, 'mutants.json'),
    '--out', '-', '--json', ...extra], { encoding: 'utf8', env: { ...process.env, TZ: 'America/New_York', RUN_LOG: log, TMPDIR: iso } });
  return { status: r.status, ledger: JSON.parse(r.stdout) as Ledger, runs: readFileSync(log, 'utf8').split('\n').filter(Boolean), stderr: r.stderr };
}
const statuses = (l: Ledger): Record<string, string> => Object.fromEntries(l.mutants.map((m) => [m.id, m.status]));

describe('siso-ach-mutate: verdict cache, killer hints, pooled clones', () => {
  it('cold runs every mutant in at most --jobs clones under TZ=UTC; warm replays every verdict and runs no test', (t) => {
    const { repo, log } = fixture(t);
    const iso = tmp(t, 'iso');
    const cold = run(repo, log, iso, '--jobs', '2');
    assert.equal(cold.status, 0, cold.stderr);
    assert.deepEqual(statuses(cold.ledger), { P1: 'KILLED', P2: 'KILLED', P3: 'KILLED' }, 'the baseline was green under TZ=UTC');
    const mutantCwds = new Set(cold.runs.filter((l) => !l.startsWith('base ')).map((l) => l.split(' ')[1]));
    assert.ok(mutantCwds.size >= 1 && mutantCwds.size <= 2, `at most --jobs pooled clones: ${[...mutantCwds].join(', ')}`);
    assert.equal(readFileSync(join(repo, 'src/m.ts'), 'utf8'), SRC, 'the live tree is untouched');
    const killers = JSON.parse(readFileSync(join(repo, '.out', 'ach-cache', 'killers.json'), 'utf8')) as Record<string, string>;
    assert.deepEqual([killers['P1'], killers['P2']], ['add', 'pos'], 'each kill remembers its first failing test');
    const warm = run(repo, log, iso, '--jobs', '2');
    assert.equal(warm.status, 0, warm.stderr);
    assert.deepEqual(statuses(warm.ledger), statuses(cold.ledger));
    assert.deepEqual(warm.runs, [], 'no baseline and no mutant ran');
    const again = run(repo, log, iso, '--jobs', '2', '--no-cache');
    assert.deepEqual(statuses(again.ledger), statuses(cold.ledger));
    assert.ok(again.runs.some((l) => l.startsWith('P1 ')), '--no-cache runs the mutants again');
    assert.ok(!existsSync(join(iso, 'node-compile-cache')), 'nothing is left in the caller TMPDIR');
  });

  it('an edited target misses the cache and re-runs (killer hints first) to the same verdicts', (t) => {
    const { repo, log } = fixture(t);
    const iso = tmp(t, 'iso');
    assert.equal(run(repo, log, iso, '--jobs', '1').status, 0);
    put(repo, { 'src/m.ts': `${SRC}export const unused = 1;\n` });
    const edited = run(repo, log, iso, '--jobs', '1');
    assert.equal(edited.status, 0, edited.stderr);
    assert.deepEqual(statuses(edited.ledger), { P1: 'KILLED', P2: 'KILLED', P3: 'KILLED' });
    assert.ok(edited.runs.some((l) => l.startsWith('P1 ')), 'the edited file re-ran its mutants');
    assert.equal(new Set(edited.runs.map((l) => l.split(' ')[1])).size, 1, '--jobs 1 reuses one pooled clone');
  });

  /** How often each mutant's test file ran: once when the named test caught it, twice when the whole command had to. */
  const times = (runs: readonly string[], id: string): number => runs.filter((l) => l.startsWith(`${id} `)).length;
  it('a fresh machine starts with the named test, and a wrong name costs a run, never a verdict', (t) => {
    const { repo, log } = fixture(t), iso = tmp(t, 'iso');
    put(repo, { 'mutants.killers.json': JSON.stringify([{ id: 'P1', by: 'add' }, { id: 'P2', by: 'add' }, { id: 'P3', by: 'no such test' }]) });
    const r = run(repo, log, iso, '--jobs', '1', '--no-cache');
    assert.deepEqual(statuses(r.ledger), { P1: 'KILLED', P2: 'KILLED', P3: 'KILLED' }, r.stderr);
    assert.deepEqual(['P1', 'P2', 'P3'].map((id) => times(r.runs, id)), [1, 2, 2]);
    const asked = run(repo, log, iso, '--jobs', '1', '--no-cache', '--only', 'P1,P2,P3', '--name-killers');
    assert.deepEqual(asked.ledger.renamed, [{ id: 'P2', by: 'pos' }, { id: 'P3', by: 'add' }], 'it says which names did not hold, and the new ones');
    assert.deepEqual(run(repo, log, iso, '--jobs', '1', '--no-cache', '--only', 'P1,P2,P3').ledger.renamed, [], 'written once, they hold');
    put(repo, { 'mutants.killers.json': 'not JSON' });
    const none = run(repo, log, iso, '--jobs', '1', '--no-cache');
    assert.deepEqual([statuses(none.ledger), times(none.runs, 'P1')], [statuses(r.ledger), 1]);
  });
  it('RED: a named test that fails by itself with nothing planted catches nothing', (t) => {
    const { repo, log } = fixture(t), iso = tmp(t, 'iso');
    const list = JSON.parse(readFileSync(join(repo, 'mutants.json'), 'utf8')) as { mutants: { id: string; search: string; replace: string }[] };
    const lives = { mutants: list.mutants.filter((m) => m.id === 'P1').map((m) => ({ ...m, replace: 'b + a' })) };
    put(repo, {
      'src/m.test.ts': `${TEST}\nlet first = 0;\ntest('goes before', () => { first = 1; });\ntest('leans on it', () => assert.equal(first, 1));\n`,
      'mutants.json': JSON.stringify(lives), 'mutants.killers.json': JSON.stringify([{ id: 'P1', by: 'leans on it' }]),
    });
    assert.deepEqual(statuses(run(repo, log, iso, '--jobs', '1').ledger), { P1: 'SURVIVED' });
  });
  it('--check-names: what a commit changed is judged by the whole command as well, and the rest by its named test', (t) => {
    const { repo, log } = fixture(t), iso = tmp(t, 'iso');
    const git = (...args: string[]): void => {
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', ...args], { cwd: repo, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    };
    const names = (p2: string): void => put(repo, { 'mutants.killers.json': JSON.stringify([{ id: 'P1', by: 'add' }, { id: 'P2', by: p2 }]) });
    const rows = (edit: (s: string) => string): void => put(repo, { 'mutants.json': edit(readFileSync(join(repo, 'mutants.json'), 'utf8')) });
    const only = 'P1,P2';
    const checked = (from: string, ...more: string[]): string[] => {
      const r = run(repo, log, iso, '--jobs', '1', '--only', only, '--check-names', from, ...more);
      assert.deepEqual(statuses(r.ledger), { P1: 'KILLED', P2: 'KILLED' }, r.stderr);
      return ['P1', 'P2'].filter((id) => times(r.runs, id) === 2);
    };
    assert.deepEqual(checked('HEAD', '--no-cache'), [], 'no name yet: each runs its whole command once');
    names('pos');
    assert.deepEqual(checked('HEAD', '--no-cache'), only.split(','), 'no repository to ask: all');
    git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'one');
    assert.deepEqual([checked('HEAD', '--no-cache'), checked('nowhere', '--no-cache'), checked('all', '--no-cache')], [[], ['P1', 'P2'], ['P1', 'P2']]);
    checked('HEAD');
    assert.deepEqual(checked('all'), ['P1', 'P2'], 'a verdict kept from a named run does not answer for the whole command');
    names('po');
    assert.deepEqual(checked('HEAD', '--no-cache'), ['P2'], 'its name');
    names('pos'); rows((s) => s.replace('a - b', 'b - a'));
    assert.deepEqual(checked('HEAD', '--no-cache'), ['P1'], 'its row');
    rows((s) => s.replace('b - a', 'a - b'));
    for (const f of ['src/m.ts', 'src/m.test.ts']) {
      const was = readFileSync(join(repo, f), 'utf8');
      put(repo, { [f]: `${was}// edited\n` });
      assert.deepEqual(checked('HEAD', '--no-cache'), ['P1', 'P2'], f);
      put(repo, { [f]: was });
    }
  });
  it('RED: the whole command judges a mutant whose name is checked, whatever the named test says', (t) => {
    const { repo, log } = fixture(t), iso = tmp(t, 'iso');
    // The named test catches P1 by itself only: another test of the file mends what P1 broke first.
    put(repo, {
      'src/m.test.ts': `${TEST.split('\n').slice(0, 5).join('\n')}\nlet mended = 0;\ntest('mends', () => { mended = 1; });\n`
        + "test('add', () => assert.equal(mended || add(2, 3) === 5 ? 5 : 0, 5));\n",
      'mutants.killers.json': JSON.stringify([{ id: 'P1', by: 'add' }]),
    });
    const judged = (...more: string[]): Record<string, string> => statuses(run(repo, log, iso, '--jobs', '1', '--no-cache', '--only', 'P1', ...more).ledger);
    assert.deepEqual([judged(), judged('--check-names', 'all')], [{ P1: 'KILLED' }, { P1: 'SURVIVED' }]);
  });
  it('a right name that catches its mutant only after the tests before it asks for no new name', (t) => {
    const { repo, log } = fixture(t), iso = tmp(t, 'iso');
    put(repo, {
      'src/m.test.ts': `${TEST.split('\n').slice(0, 5).join('\n')}\nlet begun = 0;\ntest('begins', () => { begun = 1; });\n`
        + "test('add', () => assert.equal(begun === 0 ? 5 : add(2, 3), 5));\n",
      'mutants.killers.json': JSON.stringify([{ id: 'P1', by: 'add' }]),
    });
    const r = run(repo, log, iso, '--jobs', '1', '--no-cache', '--only', 'P1');
    assert.deepEqual([statuses(r.ledger), times(r.runs, 'P1'), r.ledger.renamed], [{ P1: 'KILLED' }, 2, []]);
  });
  it('a run by itself finds itself where the last one was: each command and each mistake has a folder named by what it is', (t) => {
    const { repo, log } = fixture(t), iso = tmp(t, 'iso');
    put(repo, {
      'src/m.test.ts': `${TEST.replace('${process.cwd()}', "${process.env['TMPDIR'] ?? ''}")}\n`,
      'mutants.killers.json': JSON.stringify([{ id: 'P1', by: 'add' }, { id: 'P2', by: 'pos' }]),
    });
    const folders = (): string[] => run(repo, log, iso, '--jobs', '1', '--no-cache', '--only', 'P1,P2').runs
      .map((l) => l.split('/siso-ach-').at(-1) ?? '').toSorted();
    const first = folders();
    assert.deepEqual(first.map((f) => f.replace(/[0-9a-f]{16}$/, '#')), ['b', 'g', 'g', 't', 't'].map((k) => `000000/${k}-#`), first.join(' '));
    assert.equal(new Set(first).size, 5, 'no two share one');
    assert.deepEqual(folders(), first);
  });
  it('--name-killers writes the list: a line for each mistake that is still there', (t) => {
    const { repo, log } = fixture(t), iso = tmp(t, 'iso'), file = join(repo, 'mutants.killers.json');
    run(repo, log, iso);
    assert.equal(existsSync(file), false, 'only when asked');
    put(repo, { 'mutants.killers.json': JSON.stringify([{ id: 'gone', by: 'add' }, { id: 'P2', by: 'add' }, 'no row']) });
    const list = JSON.parse(readFileSync(join(repo, 'mutants.json'), 'utf8')) as { mutants: Record<string, string>[] };
    list.mutants.push({ ...list.mutants[0], id: 'P4', replace: 'b + a' });
    put(repo, { 'mutants.json': JSON.stringify(list) });
    assert.equal(statuses(run(repo, log, iso, '--name-killers', '--no-cache').ledger)['P4'], 'SURVIVED', 'and what nothing caught gets no line');
    assert.equal(readFileSync(file, 'utf8'), '[\n  {"id":"P1","by":"add"},\n  {"id":"P2","by":"pos"},\n  {"id":"P3","by":"add"}\n]\n');
  });
});

describe('schemata gate: spawn vs fs closures', () => {
  it('a pure closure is in RAM; an fs-only one only with allowFs; a spawn-capable one never', (t) => {
    const repo = tmp(t, 'sch');
    put(repo, {
      'src/m.ts': SRC,
      'src/pure.test.ts': "import { test } from 'node:test';\nimport { add } from './m.ts';\ntest('a', () => { add(1, 2); });\n",
      'src/fs.test.ts': [
        "import { test } from 'node:test';",
        "import { readFileSync } from 'node:fs';",
        "import { add } from './m.ts';",
        "test('a', () => { add(1, 2); readFileSync('src/m.ts'); });",
        '',
      ].join('\n'),
      'src/spawn.test.ts': [
        "import { test } from 'node:test';",
        "import { readFileSync } from 'node:fs';",
        "import { spawnSync } from 'node:child_process';",
        "import { add } from './m.ts';",
        "test('a', () => { add(1, 2); spawnSync('true'); readFileSync('x'); });",
        '',
      ].join('\n'),
    });
    const can = (file: string, allowFs: boolean): boolean => canUseSchemata(repo, 'src/m.ts', `node --test ${file}`, { allowFs });
    assert.deepEqual([can('src/pure.test.ts', false), can('src/pure.test.ts', true)], [true, true]);
    assert.deepEqual([can('src/fs.test.ts', false), can('src/fs.test.ts', true)], [false, true]);
    assert.deepEqual([can('src/spawn.test.ts', false), can('src/spawn.test.ts', true)], [false, false]);
    assert.deepEqual(testClosure(repo, 'node --test src/fs.test.ts'), { files: ['src/fs.test.ts', 'src/m.ts'], kind: 'fs' });
    assert.equal(testClosure(repo, 'node --test src/spawn.test.ts'), null);
    assert.equal(testClosure(repo, 'npm test'), null, 'not a plain node --test command');
  });
});
