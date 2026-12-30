// siso-ach-mutate fast paths keep the slow path's verdicts: a warm run replays every verdict and runs no test, a killed
// mutant's killer test is remembered, pooled clones never outnumber --jobs, children run with TZ=UTC, and the schemata
// gate splits spawn-capable closures (never in RAM) from fs-only ones (in RAM only on request).
import { describe, it } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canUseSchemata, testClosure } from '../lib/schemata-hook.ts';
import { call } from './ach-call.ts';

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
type Ran = { status: number | null; ledger: Ledger; runs: string[]; stderr: string };
/** The tool in this process, and the real node for each run of the toy's tests. */
async function run(repo: string, log: string, iso: string, ...extra: string[]): Promise<Ran> {
  writeFileSync(log, '');
  const r = await call(CLI, { TZ: 'America/New_York', RUN_LOG: log, TMPDIR: iso }, ['--repo', repo, '--invariants', join(repo, 'INVARIANTS.json'),
    '--mutants', join(repo, 'mutants.json'), '--out', '-', '--json', ...extra]);
  return { status: r.status, ledger: JSON.parse(r.stdout) as Ledger, runs: readFileSync(log, 'utf8').split('\n').filter(Boolean), stderr: r.stderr };
}
/** What node says of the toy's tests, told from what is in src/m.ts: enough where the question is which runs the tool asks for. */
const TOLD = `#!/bin/sh
echo "\${SISO_ACH_MUTANT_ID:-base} $PWD" >> "$RUN_LOG"
only=; for a in "$@"; do case "$a" in --test-name-pattern=*) only=\${a#*=} ;; esac; done
n=0; bad=0; echo 'TAP version 13'
say() { echo "$2" | grep -Eq "$only" || return 0; n=$((n + 1))
  if [ "$1" = 0 ]; then echo "ok $n - $2"; return; fi
  bad=$((bad + 1)); printf "not ok %s - %s\\n  ---\\n  code: 'ERR_ASSERTION'\\n  name: 'AssertionError'\\n  ...\\n" $n "$2"; }
say 0 utc; grep -Eq 'a [+] b|b [+] a' src/m.ts; say $? add; grep -q 'n > 0' src/m.ts; say $? pos
printf '1..%s\\n# tests %s\\n# suites 0\\n# pass %s\\n# fail %s\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n' $n $n $((n - bad)) $bad
printf '# duration_ms 1\\n# files ended 1 of 1\\n'
[ $bad = 0 ]
`;
/** The same with a told node, for a repo whose tests are TEST as written. */
async function told(repo: string, log: string, iso: string, ...extra: string[]): Promise<Ran> {
  const node = join(iso, '../', `${iso.split('/').at(-1) ?? ''}-node`), real = process.execPath;
  writeFileSync(node, TOLD);
  chmodSync(node, 0o755);
  process.execPath = node;
  try { return await run(repo, log, iso, ...extra); } finally { process.execPath = real; rmSync(node); }
}
const statuses = (l: Ledger): Record<string, string> => Object.fromEntries(l.mutants.map((m) => [m.id, m.status]));

describe('siso-ach-mutate: verdict cache, killer hints, pooled clones', () => {
  it('clones share one compile cache, and a clone never runs the code kept for another clone\'s mutated file', async (t) => {
    const { repo, log } = fixture(t), iso = tmp(t, 'iso'), kept = join(tmp(t, 'v8'), 'kept');
    // P1 and P3 break the same file by different text of one length: a cache that went by the path alone would give one the other's code.
    process.env['NODE_COMPILE_CACHE'] = kept;
    t.after(() => { delete process.env['NODE_COMPILE_CACHE']; });
    /** Finished ones: a run that is ended while it writes leaves `<name>.<six letters>` behind. */
    const entries = (): number => readdirSync(kept, { recursive: true }).filter((f) => /\/[0-9a-f]+$/.test(String(f))).length;
    const one = await run(repo, log, iso, '--no-cache', '--jobs', '1');
    const byOne = entries();
    assert.ok(byOne > 0, 'the clones keep their code in the folder the caller names');
    const many = await run(repo, log, iso, '--no-cache', '--jobs', '4');
    assert.ok(new Set(many.runs.map((l) => l.split(' ')[1])).size > 1, 'more than one clone ran');
    assert.equal(entries(), byOne, 'a second clone finds what the first kept, and keeps nothing of its own');
    for (const r of [one, many]) assert.deepEqual([r.status, statuses(r.ledger)], [0, { P1: 'KILLED', P2: 'KILLED', P3: 'KILLED' }], r.stderr);
  });
  it('cold runs every mutant in at most --jobs clones under TZ=UTC; warm replays every verdict and runs no test', async (t) => {
    const { repo, log } = fixture(t);
    const iso = tmp(t, 'iso');
    const cold = await run(repo, log, iso, '--jobs', '2');
    assert.equal(cold.status, 0, cold.stderr);
    assert.deepEqual(statuses(cold.ledger), { P1: 'KILLED', P2: 'KILLED', P3: 'KILLED' }, 'the baseline was green under TZ=UTC');
    const mutantCwds = new Set(cold.runs.filter((l) => !l.startsWith('base ')).map((l) => l.split(' ')[1]));
    assert.ok(mutantCwds.size >= 1 && mutantCwds.size <= 2, `at most --jobs pooled clones: ${[...mutantCwds].join(', ')}`);
    assert.equal(readFileSync(join(repo, 'src/m.ts'), 'utf8'), SRC, 'the live tree is untouched');
    const killers = JSON.parse(readFileSync(join(repo, '.out', 'ach-cache', 'killers.json'), 'utf8')) as Record<string, string>;
    assert.deepEqual([killers['P1'], killers['P2']], ['add', 'pos'], 'each kill remembers its first failing test');
    const warm = await run(repo, log, iso, '--jobs', '2');
    assert.equal(warm.status, 0, warm.stderr);
    assert.deepEqual(statuses(warm.ledger), statuses(cold.ledger));
    assert.deepEqual(warm.runs, [], 'no baseline and no mutant ran');
    const again = await run(repo, log, iso, '--jobs', '2', '--no-cache');
    assert.deepEqual(statuses(again.ledger), statuses(cold.ledger));
    assert.ok(again.runs.some((l) => l.startsWith('P1 ')), '--no-cache runs the mutants again');
    assert.ok(!existsSync(join(iso, 'node-compile-cache')), 'nothing is left in the caller TMPDIR');
  });

  it('an edited target misses the cache and re-runs (killer hints first) to the same verdicts', async (t) => {
    const { repo, log } = fixture(t);
    const iso = tmp(t, 'iso');
    assert.equal((await run(repo, log, iso, '--jobs', '1')).status, 0);
    put(repo, { 'src/m.ts': `${SRC}export const unused = 1;\n` });
    const edited = await run(repo, log, iso, '--jobs', '1');
    assert.equal(edited.status, 0, edited.stderr);
    assert.deepEqual(statuses(edited.ledger), { P1: 'KILLED', P2: 'KILLED', P3: 'KILLED' });
    assert.ok(edited.runs.some((l) => l.startsWith('P1 ')), 'the edited file re-ran its mutants');
    assert.equal(new Set(edited.runs.map((l) => l.split(' ')[1])).size, 1, '--jobs 1 reuses one pooled clone');
  });

  /** How often each mutant's test file ran: once when the named test caught it, twice when the whole command had to. */
  const times = (runs: readonly string[], id: string): number => runs.filter((l) => l.startsWith(`${id} `)).length;
  it('a fresh machine starts with the named test, and a wrong name costs a run, never a verdict', async (t) => {
    const { repo, log } = fixture(t), iso = tmp(t, 'iso');
    put(repo, { 'mutants.killers.json': JSON.stringify([{ id: 'P1', by: 'add' }, { id: 'P2', by: 'add' }, { id: 'P3', by: 'no such test' }]) });
    const r = await told(repo, log, iso, '--jobs', '1', '--no-cache');
    assert.deepEqual(statuses(r.ledger), { P1: 'KILLED', P2: 'KILLED', P3: 'KILLED' }, r.stderr);
    assert.deepEqual(['P1', 'P2', 'P3'].map((id) => times(r.runs, id)), [1, 2, 2]);
    const asked = await told(repo, log, iso, '--jobs', '1', '--no-cache', '--only', 'P1,P2,P3', '--name-killers');
    assert.deepEqual(asked.ledger.renamed, [{ id: 'P2', by: 'pos' }, { id: 'P3', by: 'add' }], 'it says which names did not hold, and the new ones');
    assert.deepEqual((await told(repo, log, iso, '--jobs', '1', '--no-cache', '--only', 'P1,P2,P3')).ledger.renamed, [], 'written once, they hold');
    put(repo, { 'mutants.killers.json': 'not JSON' });
    const none = await told(repo, log, iso, '--jobs', '1', '--no-cache');
    assert.deepEqual([statuses(none.ledger), times(none.runs, 'P1')], [statuses(r.ledger), 1]);
  });
  it('RED: a named test that fails by itself with nothing planted catches nothing', async (t) => {
    const { repo, log } = fixture(t), iso = tmp(t, 'iso');
    const list = JSON.parse(readFileSync(join(repo, 'mutants.json'), 'utf8')) as { mutants: { id: string; search: string; replace: string }[] };
    const lives = { mutants: list.mutants.filter((m) => m.id === 'P1').map((m) => ({ ...m, replace: 'b + a' })) };
    put(repo, {
      'src/m.test.ts': `${TEST}\nlet first = 0;\ntest('goes before', () => { first = 1; });\ntest('leans on it', () => assert.equal(first, 1));\n`,
      'mutants.json': JSON.stringify(lives), 'mutants.killers.json': JSON.stringify([{ id: 'P1', by: 'leans on it' }]),
    });
    assert.deepEqual(statuses((await run(repo, log, iso, '--jobs', '1')).ledger), { P1: 'SURVIVED' });
  });
  it('--check-names: what a commit changed is judged by the whole command as well, and the rest by its named test', async (t) => {
    const { repo, log } = fixture(t), iso = tmp(t, 'iso');
    const git = (...args: string[]): void => {
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', ...args], { cwd: repo, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    };
    const names = (p2: string): void => put(repo, { 'mutants.killers.json': JSON.stringify([{ id: 'P1', by: 'add' }, { id: 'P2', by: p2 }]) });
    const rows = (edit: (s: string) => string): void => put(repo, { 'mutants.json': edit(readFileSync(join(repo, 'mutants.json'), 'utf8')) });
    const only = 'P1,P2';
    const checked = async (from: string, ...more: string[]): Promise<string[]> => {
      const r = await told(repo, log, iso, '--jobs', '1', '--only', only, '--check-names', from, ...more);
      assert.deepEqual(statuses(r.ledger), { P1: 'KILLED', P2: 'KILLED' }, r.stderr);
      return ['P1', 'P2'].filter((id) => times(r.runs, id) === 2);
    };
    assert.deepEqual(await checked('HEAD', '--no-cache'), [], 'no name yet: each runs its whole command once');
    names('pos');
    assert.deepEqual(await checked('HEAD', '--no-cache'), only.split(','), 'no repository to ask: all');
    git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'one');
    assert.deepEqual(await checked('HEAD', '--no-cache'), []);
    assert.deepEqual([await checked('nowhere', '--no-cache'), await checked('all', '--no-cache')], [['P1', 'P2'], ['P1', 'P2']]);
    await checked('HEAD');
    assert.deepEqual(await checked('all'), ['P1', 'P2'], 'a verdict kept from a named run does not answer for the whole command');
    names('po');
    assert.deepEqual(await checked('HEAD', '--no-cache'), ['P2'], 'its name');
    names('pos'); rows((s) => s.replace('a - b', 'b - a'));
    assert.deepEqual(await checked('HEAD', '--no-cache'), ['P1'], 'its row');
    rows((s) => s.replace('b - a', 'a - b'));
    for (const f of ['src/m.ts', 'src/m.test.ts']) {
      const was = readFileSync(join(repo, f), 'utf8');
      put(repo, { [f]: `${was}// edited\n` });
      assert.deepEqual(await checked('HEAD', '--no-cache'), ['P1', 'P2'], f);
      put(repo, { [f]: was });
    }
  });
  it('--since: only what a commit does not have runs, whole; a row nobody catches and one whose test cannot run are red', async (t) => {
    const { repo, log } = fixture(t), iso = tmp(t, 'iso');
    const git = (...args: string[]): void => {
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', ...args], { cwd: repo, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    };
    put(repo, { 'mutants.killers.json': JSON.stringify([{ id: 'P1', by: 'add' }]), 'src/other.ts': '1\n' });
    git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'one');
    const since = (...more: string[]) => call(CLI, { RUN_LOG: log, TMPDIR: iso }, ['--repo', repo, '--invariants', join(repo, 'INVARIANTS.json'),
      '--mutants', join(repo, 'mutants.json'), '--out', '-', '--no-cache', '--jobs', '1', '--since', 'HEAD', ...more]);
    const said = async (...more: string[]): Promise<[number | null, string[]]> => {
      const r = await since(...more);
      return [r.status, r.stdout.split('\n').flatMap((l) => /^[A-Z]+ +\S+ \[/.exec(l)?.[0].split(/ +/).slice(0, 2).join(' ') ?? [])];
    };
    put(repo, { 'src/other.ts': '2\n' });
    const none = await since();
    assert.deepEqual([none.status, none.stdout.trim()], [0, '']); assert.match(none.stderr, /: 0 of 3 mutants changed since HEAD, 0 to run here$/);
    const row = (id: string, more: Record<string, string>): void => {
      const all = JSON.parse(readFileSync(join(repo, 'mutants.json'), 'utf8')) as { mutants: Record<string, string>[] };
      const was = all.mutants.filter((m) => m['id'] !== id);
      const now = { id, invariant: 'm.inv', file: 'src/m.ts', test: 'node --test src/m.test.ts', tier: 'unit', ...more };
      put(repo, { 'mutants.json': JSON.stringify({ mutants: [...was, now] }) });
    };
    row('NEW', { search: 'a + b', replace: 'a - b' });
    assert.deepEqual(await said(), [0, ['KILLED NEW']]);
    row('NEW', { search: 'a + b', replace: 'b + a' });
    assert.deepEqual(await said(), [1, ['SURVIVED NEW']], 'nobody catches it');
    // Its mistake starts a program that is not there, and the test puts that into its assertion.
    put(repo, { 'src/gone.test.ts': "import { spawnSync } from 'node:child_process';\nimport assert from 'node:assert/strict';\nimport { add } from './m.ts';\n"
      + "const r = spawnSync(add(1, 1) === 2 ? process.execPath : 'no-such-program', ['-v']);\nassert.equal(r.status, 0, String(r.error));\n" });
    row('NEW', { search: 'a + b', replace: 'a - b', test: 'node --test src/gone.test.ts' });
    assert.deepEqual(await said(), [1, ['ERROR NEW']], 'it could not run');
    git('add', '-A'); git('commit', '-qm', 'two');
    put(repo, { 'src/m.test.ts': `${TEST}\n// edited\n` });
    assert.deepEqual(await said(), [0, ['KILLED P1', 'KILLED P2', 'KILLED P3']], 'the rows of the test that changed, and no other');
    const shares = [await said('--shard', '1/2'), await said('--shard', '2/2')];
    assert.deepEqual(shares.toSorted((a, b) => a[1].length - b[1].length), [[0, []], [0, ['KILLED P1', 'KILLED P2', 'KILLED P3']]], 'one command, one share');
    for (const bad of [['--since', 'HEAD', '--only', 'P1'], ['--since', '--all']]) assert.equal((await since(...bad)).status, 2, bad.join(' '));
  });
  it('RED: the whole command judges a mutant whose name is checked, whatever the named test says', async (t) => {
    const { repo, log } = fixture(t), iso = tmp(t, 'iso');
    // The named test catches P1 by itself only: another test of the file mends what P1 broke first.
    put(repo, {
      'src/m.test.ts': `${TEST.split('\n').slice(0, 5).join('\n')}\nlet mended = 0;\ntest('mends', () => { mended = 1; });\n`
        + "test('add', () => assert.equal(mended || add(2, 3) === 5 ? 5 : 0, 5));\n",
      'mutants.killers.json': JSON.stringify([{ id: 'P1', by: 'add' }]),
    });
    const judged = async (...more: string[]): Promise<Record<string, string>> =>
      statuses((await run(repo, log, iso, '--jobs', '1', '--no-cache', '--only', 'P1', ...more)).ledger);
    assert.deepEqual([await judged(), await judged('--check-names', 'all')], [{ P1: 'KILLED' }, { P1: 'SURVIVED' }]);
  });
  it('a right name that catches its mutant only after the tests before it asks for no new name', async (t) => {
    const { repo, log } = fixture(t), iso = tmp(t, 'iso');
    put(repo, {
      'src/m.test.ts': `${TEST.split('\n').slice(0, 5).join('\n')}\nlet begun = 0;\ntest('begins', () => { begun = 1; });\n`
        + "test('add', () => assert.equal(begun === 0 ? 5 : add(2, 3), 5));\n",
      'mutants.killers.json': JSON.stringify([{ id: 'P1', by: 'add' }]),
    });
    const r = await run(repo, log, iso, '--jobs', '1', '--no-cache', '--only', 'P1');
    assert.deepEqual([statuses(r.ledger), times(r.runs, 'P1'), r.ledger.renamed], [{ P1: 'KILLED' }, 2, []]);
  });
  it('a run by itself finds itself where the last one was: each command and each mistake has a folder named by what it is', async (t) => {
    const { repo, log } = fixture(t), iso = tmp(t, 'iso');
    put(repo, {
      'src/m.test.ts': `${TEST.replace('${process.cwd()}', "${process.env['TMPDIR'] ?? ''}")}\n`,
      'mutants.killers.json': JSON.stringify([{ id: 'P1', by: 'add' }, { id: 'P2', by: 'pos' }]),
    });
    const folders = async (): Promise<string[]> => (await run(repo, log, iso, '--jobs', '1', '--no-cache', '--only', 'P1,P2')).runs
      .map((l) => l.split('/siso-ach-').at(-1) ?? '').toSorted();
    const first = await folders();
    assert.deepEqual(first.map((f) => f.replace(/[0-9a-f]{16}$/, '#')), ['b', 'g', 'g', 't', 't'].map((k) => `000000/${k}-#`), first.join(' '));
    assert.equal(new Set(first).size, 5, 'no two share one');
    assert.deepEqual(await folders(), first);
  });
  it('--name-killers writes the list: a line for each mistake that is still there', async (t) => {
    const { repo, log } = fixture(t), iso = tmp(t, 'iso'), file = join(repo, 'mutants.killers.json');
    await told(repo, log, iso);
    assert.equal(existsSync(file), false, 'only when asked');
    put(repo, { 'mutants.killers.json': JSON.stringify([{ id: 'gone', by: 'add' }, { id: 'P2', by: 'add' }, 'no row']) });
    const list = JSON.parse(readFileSync(join(repo, 'mutants.json'), 'utf8')) as { mutants: Record<string, string>[] };
    list.mutants.push({ ...list.mutants[0], id: 'P4', replace: 'b + a' });
    put(repo, { 'mutants.json': JSON.stringify(list) });
    assert.equal(statuses((await told(repo, log, iso, '--name-killers', '--no-cache')).ledger)['P4'], 'SURVIVED', 'and what nothing caught gets no line');
    assert.equal(readFileSync(file, 'utf8'), '[\n  {"id":"P1","by":"add"},\n  {"id":"P2","by":"pos"},\n  {"id":"P3","by":"add"}\n]\n');
  });
});

describe('siso-ach-mutate: a stored verdict answers while what its test can read is as it was', () => {
  const PURE = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add, isPos } from './m.ts';\n"
    + "import { two } from './two.ts';\nimport data from './data.json' with { type: 'json' };\nimport type { Shape } from './shape.ts';\n"
    + "test('add', () => assert.equal(add(two, 3) + data.none, 5));\ntest('pos', () => { const s: Shape = false; assert.equal(isPos(0), s); });\n";
  /** A repo whose test is `body`, judged once; `ran` says which mutants run again after an edit. */
  async function judged(t: TestContext, body: string, over: Record<string, string> = {}, more: Record<string, string> = {}) {
    const { repo, log } = fixture(t), iso = tmp(t, 'iso');
    const list = JSON.parse(readFileSync(join(repo, 'mutants.json'), 'utf8')) as { mutants: Record<string, string>[] };
    put(repo, {
      'package.json': '{"name":"toy","type":"module","exports":{"./*":"./src/*"}}', 'tsconfig.json': '{}', 'README.md': '# toy\n', 'run.sh': 'true\n',
      'src/two.ts': 'export const two = 2;\n', 'src/data.json': '{"none":0}', 'src/shape.ts': 'export type Shape = boolean;\n', 'src/m.test.ts': body,
      ...more, 'mutants.json': JSON.stringify({ mutants: list.mutants.slice(0, 2).map((m) => ({ ...m, ...over })) }),
    });
    const { NODE_OPTIONS: was } = process.env;
    process.env['NODE_OPTIONS'] = ''; // a preload of the suite's own runner is one more file a test reads
    t.after(() => { if (was === undefined) delete process.env['NODE_OPTIONS']; else process.env['NODE_OPTIONS'] = was; });
    const again = async (edit: Record<string, string>): Promise<string[]> => {
      put(repo, edit);
      const r = await told(repo, log, iso, '--jobs', '1', '--mode', 'clone');
      assert.deepEqual(r.ledger.mutants.filter((m) => m.status !== 'KILLED'), [], r.stderr);
      return [...new Set(r.runs.map((l) => l.split(' ')[0] ?? ''))].filter((id) => id !== 'base').toSorted();
    };
    assert.deepEqual(await again({}), ['P1', 'P2']);
    assert.deepEqual(await again({}), [], 'nothing changed');
    return { again, repo };
  }
  it('an edit its test cannot read keeps every verdict; an edit to anything it loads runs them again', async (t) => {
    const { again, repo } = await judged(t, PURE);
    for (const [file, text] of Object.entries({
      'README.md': '# other\n', 'docs/new.md': 'new\n', 'run.sh': 'false\n', 'db/q.sql': 'select 1;\n', 'core/k.rs': 'fn k() {}\n',
      'src/unread.json': '{"none":1}', 'src/unread.ts': 'export {};\n', 'src/shape.ts': 'export type Shape = false;\n', 'other/package.json': '{}',
    })) assert.deepEqual(await again({ [file]: text }), [], file);
    for (const [file, text] of Object.entries({
      'src/two.ts': 'export const two = 1 + 1;\n', 'src/data.json': '{"none":0,"x":1}', 'src/m.test.ts': `${PURE}// more\n`, 'src/m.ts': `${SRC}// more\n`,
      'package.json': '{"name":"toy","type":"module"}', 'src/package.json': '{"type":"module"}', 'tsconfig.json': '{"compilerOptions":{}}',
    })) assert.deepEqual([await again({ [file]: text }), await again({})], [['P1', 'P2'], []], file);
    const rows = readFileSync(join(repo, 'mutants.json'), 'utf8');
    assert.deepEqual(await again({ 'mutants.json': rows.replace('n >= 0', 'n > -1') }), ['P2'], 'the row that changed, and no other');
  });
  // Each of these reads src/read.* in a way testClosure takes for no read at all, but for the first.
  const IMPORTS = PURE.split('\n').slice(0, 5).join('\n');
  const hidden: Record<string, [body: string, file: string, test?: string]> = {
    'node:fs': [`${IMPORTS}\nimport { readFileSync } from 'node:fs';\nreadFileSync('src/read.txt');\n`, 'src/read.txt'],
    'a builtin asked for by name': [`${IMPORTS}\nprocess.getBuiltinModule('fs').readFileSync('src/read.txt');\n`, 'src/read.txt'],
    'an import of fs over two lines': [`${IMPORTS}\nimport { readFileSync } from\n  'node:fs';\nreadFileSync('src/read.txt');\n`, 'src/read.txt'],
    'a snapshot': [`${IMPORTS}\ntest('s', (t) => t.assert.snapshot(two));\n`, 'src/m.test.ts.snapshot'],
    'its own package by name': [`${IMPORTS}\nimport { v } from 'toy/read.ts';\n`, 'src/read.ts'],
    'an import after a string that looks like a comment': [`${IMPORTS}\nconst a = 'src/*'; import { v } from './read.ts';\nconst b = '*/';\n`, 'src/read.ts'],
    'a computed import that starts with a string': [`${IMPORTS}\nawait import('./re' + 'ad.ts');\n`, 'src/read.ts'],
    'run of node:test': [`${IMPORTS}\nimport { run } from 'node:test';\nrun({ files: ['src/read.ts'] });\n`, 'src/read.ts'],
    'a flag that loads a file': [PURE, 'src/read.ts', 'node --test --import=./src/read.ts src/m.test.ts'],
  };
  for (const [how, [body, file, test]] of Object.entries(hidden)) {
    it(`RED: ${how}: the file it reads changed, so the verdict is not replayed`, async (t) => {
      const { again } = await judged(t, body, test === undefined ? {} : { test }, { [file]: 'export const v = 1;\n' });
      assert.deepEqual(await again({ [file]: 'export const v = 2;\n' }), ['P1', 'P2']);
    });
  }
  it('RED: a mistake that itself imports another file is keyed on that file', async (t) => {
    const { again } = await judged(t, PURE, { search: 'a + b;', replace: "a - b;\nimport { v } from './read.ts';\nvoid v;" },
      { 'src/read.ts': 'export const v = 1;\n' });
    assert.deepEqual(await again({ 'src/read.ts': 'export const v = 2;\n' }), ['P1', 'P2']);
  });
  it('an installed package keys its test on every file that is not TypeScript; one that is a link into the repo, on the whole tree', async (t) => {
    const { again, repo } = await judged(t, `${PURE}import 'dep';\n`, {}, { 'node_modules/dep/index.js': '', 'packages/ws/index.ts': '1;\n' });
    assert.deepEqual([await again({ 'src/unread.ts': '1;\n' }), await again({ 'README.md': 'x' })], [[], ['P1', 'P2']]);
    symlinkSync('../packages/ws', join(repo, 'node_modules/ws'), 'dir');
    assert.deepEqual(await again({ 'src/m.test.ts': `${PURE}import 'ws';\n` }), ['P1', 'P2']);
    assert.deepEqual(await again({ 'packages/ws/index.ts': '2;\n' }), ['P1', 'P2']);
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
    const direct = 'node --test-timeout=120000 --test-reporter=tap --test-reporter-destination=stdout src/pure.test.ts';
    assert.deepEqual(testClosure(repo, direct), { files: ['src/m.ts', 'src/pure.test.ts'], kind: 'pure' });
    assert.equal(canUseSchemata(repo, 'src/m.ts', direct), true);
    assert.equal(testClosure(repo, 'node --test-reporter=tap --import=./src/m.ts src/pure.test.ts'), null, 'non-test flag rejected');
    assert.equal(testClosure(repo, 'node --test-reporter=tap -e 1 src/pure.test.ts'), null, 'eval flag rejected');
  });

  it('deduplicates clean baselines in-batch & same-tree, invalidates on env/edit, and fails fast on planted red baseline', async (t) => {
    const repo = tmp(t, 'bdedup');
    const iso = tmp(t, 'iso');
    const cache = tmp(t, 'cache');
    const log = join(tmp(t, 'log'), 'runs.log');
    writeFileSync(log, '');
    const src = 'export const add = (a: number, b: number): number => a + b;\nexport const sub = (a: number, b: number): number => a - b;\n';
    const testBody = [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { appendFileSync } from 'node:fs';",
      "import { add, sub } from './m.ts';",
      "appendFileSync(process.env['RUN_LOG'] ?? '/dev/null', `${process.env['SISO_ACH_MUTANT_ID'] ?? 'base'}\\n`);",
      "test('math', () => { assert.equal(add(2, 3), 5); assert.equal(sub(5, 2), 3); });",
      "test('extra', () => { assert.equal(add(0, 0), 0); });",
      '',
    ].join('\n');
    put(repo, {
      'src/m.ts': src,
      'src/m.test.ts': testBody,
      'INVARIANTS.json': JSON.stringify({ invariants: [{ id: 'm.math', module: 'm', statement: 'add and sub', harm: 2 }] }),
      'mutants.killers.json': JSON.stringify([{ id: 'D1', by: 'math' }, { id: 'D2', by: 'math' }]),
      'mutants.json': JSON.stringify({
        mutants: [
          { id: 'D1', invariant: 'm.math', file: 'src/m.ts', search: 'a + b', replace: 'a - b', test: 'node --test src/m.test.ts', tier: 'unit' },
          { id: 'D2', invariant: 'm.math', file: 'src/m.ts', search: 'a - b', replace: 'a + b', test: 'node  --test   src/m.test.ts', tier: 'unit' },
        ],
      }),
    });
    const baseEnv = { RUN_LOG: log, TMPDIR: iso };
    const runHere = async (extraEnv: Record<string, string>, ...extra: string[]) => {
      writeFileSync(log, '');
      const r = await call(CLI, { ...baseEnv, ...extraEnv }, [
        '--repo', repo, '--invariants', join(repo, 'INVARIANTS.json'), '--mutants', join(repo, 'mutants.json'), '--out', '-', '--json', ...extra,
      ]);
      const parsed = JSON.parse(r.stdout) as Ledger & {
        readonly error: readonly string[];
        readonly clean?: { readonly runs: readonly { readonly test: string }[] };
      };
      return { status: r.status, ledger: parsed, lines: readFileSync(log, 'utf8').split('\n').filter(Boolean), stderr: r.stderr };
    };

    const inBatch = await runHere({}, '--no-cache', '--jobs', '1');
    assert.equal(inBatch.status, 0, inBatch.stderr);
    assert.deepEqual(inBatch.ledger.K, ['D1', 'D2']);
    // 1 full baseline + 1 patternGreen baseline for 'math' (deduped across D1 & D2).
    assert.equal(inBatch.lines.filter((l) => l === 'base').length, 2, 'whitespace-equivalent commands & shared patternGreen dedupe in-batch');

    const run1 = await runHere({}, '--cache-dir', cache, '--only', 'D1', '--jobs', '1');
    assert.equal(run1.status, 0, run1.stderr);
    assert.equal(run1.lines.filter((l) => l === 'base').length, 2, 'cold run runs full baseline + patternGreen once');

    const run2 = await runHere({}, '--cache-dir', cache, '--only', 'D2', '--jobs', '1');
    assert.equal(run2.status, 0, run2.stderr);
    assert.deepEqual(run2.ledger.K, ['D2']);
    assert.equal(run2.lines.filter((l) => l === 'base').length, 0, 'same-tree baseline and patternGreen replay without re-running');
    assert.deepEqual(run2.ledger.clean?.runs ?? [], [], 'replayed baseline never claims a fresh clean run');

    const runEnv = await runHere({ SISO_ENV_PROBE: 'changed' }, '--cache-dir', cache, '--only', 'D2', '--jobs', '1');
    assert.equal(runEnv.status, 0, runEnv.stderr);
    assert.equal(runEnv.lines.filter((l) => l === 'base').length, 2, 'env change forces fresh baseline and patternGreen');

    const runKp = await runHere({}, '--cache-dir', cache, '--only', 'D2', '--jobs', '1', '--kill-pattern', 'ERR_ASSERTION');
    assert.equal(runKp.status, 0, runKp.stderr);
    assert.equal(runKp.lines.filter((l) => l === 'base').length, 2, '--kill-pattern change forces fresh baseline');

    const broken = 'export const add = (a: number, b: number): number => a + b + 99;\nexport const sub = (a: number, b: number): number => a - b;\n';
    put(repo, { 'src/m.ts': broken });
    const red = await runHere({}, '--cache-dir', cache, '--jobs', '1');
    assert.equal(red.status, 1);
    assert.deepEqual(red.ledger.error, ['D1', 'D2']);
    assert.deepEqual(red.lines, ['base'], 'planted clean-baseline failure breaks immediately and skips mutant runs');
  });

  it('0 false greens: self-consistency stays on disk, read-only-fs runs in RAM with killer hints & fail-closed disk confirmation', async (t) => {
    const repo = tmp(t, 'false-green');
    const iso = tmp(t, 'iso');
    put(repo, {
      'src/m.ts': 'export const VAL = 42;\nexport const dbl = (n: number): number => n * 2;\nexport const trp = (n: number): number => n * 3;\n',
      'src/fixture.json': '{"expected": 84}\n',
      'src/ro-fs.test.ts': [
        "import { test } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { readFileSync } from 'node:fs';",
        "import { dbl, trp } from './m.ts';",
        "const fx = JSON.parse(readFileSync(new URL('./fixture.json', import.meta.url), 'utf8')) as { expected: number };",
        "test('ro-dbl', () => assert.equal(dbl(42), fx.expected));",
        "test('ro-trp', () => assert.equal(trp(10), 30));",
        '',
      ].join('\n'),
      'src/ro-disk-confirm.test.ts': [
        "import { test } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { readFileSync } from 'node:fs';",
        "import { dbl } from './m.ts';",
        // Computed filename bypasses static target-name check -> RAM sees unmutated disk (status 0), then --mode auto confirms on mutated clone (KILLED).
        "test('disk-confirm', () => {",
        '  assert.equal(dbl(2), 4);',
        "  assert.ok(readFileSync(new URL('./' + 'm' + '.ts', import.meta.url), 'utf8').includes('VAL = 42'));",
        '});',
        '',
      ].join('\n'),
      'src/self-consistency.test.ts': [
        "import { test } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { readFileSync } from 'node:fs';",
        "import { VAL } from './m.ts';",
        "test('runtime matches disk literal', () => {",
        "  const disk = Number(/VAL = (\\d+)/.exec(readFileSync(new URL('./m.ts', import.meta.url), 'utf8'))?.[1]);",
        "  assert.equal(VAL, disk);",
        '});',
        '',
      ].join('\n'),
      'INVARIANTS.json': JSON.stringify({ invariants: [{ id: 'm.inv', module: 'm', statement: 'dbl, trp and val', harm: 2 }] }),
      'mutants.killers.json': JSON.stringify([{ id: 'RO-KILL', by: 'ro-dbl' }, { id: 'RO-RENAME', by: 'ro-dbl' }]),
      'mutants.json': JSON.stringify({
        mutants: [
          { id: 'RO-KILL', invariant: 'm.inv', file: 'src/m.ts', search: 'n * 2', replace: 'n * 4', test: 'node --test src/ro-fs.test.ts', tier: 'unit' },
          { id: 'RO-RENAME', invariant: 'm.inv', file: 'src/m.ts', search: 'n * 3', replace: 'n * 5', test: 'node --test src/ro-fs.test.ts', tier: 'unit' },
          { id: 'RO-SURV', invariant: 'm.inv', file: 'src/m.ts', search: 'VAL = 42', replace: 'VAL = 43', test: 'node --test src/ro-fs.test.ts', tier: 'unit' },
          {
            id: 'RO-DISK-CONFIRM', invariant: 'm.inv', file: 'src/m.ts',
            search: 'VAL = 42', replace: 'VAL = 43', test: 'node --test src/ro-disk-confirm.test.ts', tier: 'unit',
          },
          {
            id: 'TRAP-NO-FALSE-KILL', invariant: 'm.inv', file: 'src/m.ts',
            search: 'VAL = 42', replace: 'VAL = 43', test: 'node --test src/self-consistency.test.ts', tier: 'unit',
          },
        ],
      }),
    });
    const r = await call(CLI, { TMPDIR: iso }, [
      '--repo', repo, '--invariants', join(repo, 'INVARIANTS.json'), '--mutants', join(repo, 'mutants.json'),
      '--out', '-', '--json', '--no-cache', '--jobs', '1', '--only', 'RO-KILL,RO-RENAME,RO-SURV,RO-DISK-CONFIRM,TRAP-NO-FALSE-KILL',
    ]);
    assert.equal(r.status, 1);
    const l = JSON.parse(r.stdout) as Ledger;
    assert.deepEqual(statuses(l), {
      'RO-KILL': 'KILLED', 'RO-RENAME': 'KILLED', 'RO-SURV': 'SURVIVED', 'RO-DISK-CONFIRM': 'KILLED', 'TRAP-NO-FALSE-KILL': 'SURVIVED',
    });
    assert.deepEqual(l.renamed, [{ id: 'RO-RENAME', by: 'ro-trp' }], 'in-RAM killer hint renames only the wrong hint');
  });
});
