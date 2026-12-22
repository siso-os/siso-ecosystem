import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { failTail, runCmd, tail } from '../lib/run.ts';
import { harnessVerdict } from '../lib/harness.ts';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '../bin/siso-ach-mutate.ts');
const tmp = mkdtempSync(join(tmpdir(), 'siso-achtest-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const SRC = 'export const add = (a: number, b: number): number => a + b;\nexport const isPos = (n: number): boolean => n > 0;\n';
const T = 'node --test src/m.test.ts';
const repo = join(tmp, 'repo');
const put = (p: string, s: string): void => { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), s); };
put('src/m.ts', SRC);
put('src/m.test.ts', "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add, isPos } from './m.ts';\ntest('add', () => assert.equal(add(2, 3), 5));\ntest('pos', () => assert.equal(isPos(5), true));\n");
put('src/skip.test.ts', "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './m.ts';\ntest('add', () => assert.equal(add(2, 3), 5));\ntest.skip('later', () => {});\n");
put('INVARIANTS.json', JSON.stringify({ invariants: [{ id: 'm.add', module: 'm', statement: 'add sums', harm: 2 }, { id: 'm.pos', module: 'm', statement: 'zero is not positive', harm: 1 }] }));
const sha = createHash('sha256').update(SRC).digest('hex');
const mut = (id: string, over: Record<string, unknown>) => ({ id, invariant: 'm.add', file: 'src/m.ts', search: 'a + b', replace: 'a - b', test: T, tier: 'unit', ...over });
put('mutants.json', JSON.stringify({ mutants: [
  mut('A1', {}),
  mut('A2', { invariant: 'm.pos', search: 'n > 0', replace: 'n >= 0' }),
  mut('A3', { replace: 'a * b + 1', tier: 'fake' }),
  mut('A4', { search: '=> a + b;', replace: '=> a + b; // sum' }),
  mut('A5', { invariant: 'm.pos', search: 'n > 0', replace: '0 < n', equivalent: true, equivalenceTest: T, targetHash: sha }),
  mut('A6', { invariant: 'm.pos', search: 'n > 0', replace: '0 < n', equivalent: true, equivalenceTest: T, targetHash: 'f'.repeat(64) }),
  mut('A7', { test: 'node --test src/skip.test.ts' }),
  mut('A8', { test: 'node --test --test-reporter=dot src/m.test.ts' }),
  mut('A9', { invariant: 'm.nope' }),
] }));
const run = (env: NodeJS.ProcessEnv, ...a: string[]) => spawnSync(process.execPath, [CLI, '--repo', repo, '--invariants', join(repo, 'INVARIANTS.json'), '--mutants', join(repo, 'mutants.json'), '--out', '-', '--json', '--no-cache', ...a], { encoding: 'utf8', env });
const ledger = (r: { stdout: string }) => JSON.parse(r.stdout) as { K: string[]; fakeKilled: string[]; only: string[] | null; tree: string | null; mutants: { id: string; status: string; reason: string }[] } & Record<string, unknown>;
// An isolated TMPDIR per run: parallel test files also run siso-ach-mutate, so a global /tmp snapshot would race.
const isoTmp = join(tmp, 'iso-tmp');
mkdirSync(isoTmp);

describe('siso-ach-mutate (TS port): guards kept, --only added, no rates', () => {
  it('classifies every row and lists K as events, with no kill rate or threshold', () => {
    const r = run({ ...process.env, TMPDIR: isoTmp }, '--tree', 'T1');
    assert.equal(r.status, 1, r.stderr);
    const l = ledger(r);
    const status = Object.fromEntries(l.mutants.map((m) => [m.id, m.status]));
    assert.deepEqual(status, { A1: 'KILLED', A2: 'SURVIVED', A3: 'KILLED', A4: 'REJECTED', A5: 'EQUIVALENT', A6: 'STALE', A7: 'ERROR', A8: 'ERROR', A9: 'REJECTED' });
    assert.deepEqual(l.K, ['A1'], 'a fake-tier kill is not in K');
    assert.deepEqual(l.fakeKilled, ['A3']);
    assert.equal(l.tree, 'T1');
    assert.match(l.mutants.find((m) => m.id === 'A7')?.reason ?? '', /1 skipped/);
    assert.match(l.mutants.find((m) => m.id === 'A8')?.reason ?? '', /no complete summary/);
    assert.match(l.mutants.find((m) => m.id === 'A6')?.reason ?? '', /target file changed/);
    for (const k of ['killRate', 'minKillRate', 'score', 'grade', 'ok']) assert.equal(k in l, false, `ledger still carries ${k}`);
    assert.deepEqual(readdirSync(isoTmp), [], 'a temp copy was left behind');
    assert.equal(readFileSync(join(repo, 'src/m.ts'), 'utf8'), SRC, 'the live tree was written');
  });
  it('a test that leaves a locked folder behind costs no verdict and no copy', () => {
    put('src/lock.test.ts', [
      "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { chmodSync, mkdirSync, mkdtempSync } from 'node:fs';",
      "import { tmpdir } from 'node:os'; import { join } from 'node:path'; import { add } from './m.ts';",
      "const dir = mkdtempSync(join(tmpdir(), 'locked-')), a = join(dir, 'a'); mkdirSync(join(a, 'inner'), { recursive: true });",
      "chmodSync(join(a, 'inner'), 0); chmodSync(a, 0);",
      "test('add', () => assert.equal(add(2, 3), 5));", ''].join('\n'));
    put('lock-mutants.json', JSON.stringify({ mutants: [mut('L1', { test: 'node --test src/lock.test.ts' })] }));
    const files = ['--repo', repo, '--invariants', join(repo, 'INVARIANTS.json'), '--mutants', join(repo, 'lock-mutants.json')];
    const env = { ...process.env, TMPDIR: isoTmp };
    const r = spawnSync(process.execPath, [CLI, ...files, '--mode', 'clone', '--out', '-', '--json', '--no-cache'], { encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(ledger(r).K, ['L1']);
    assert.deepEqual(readdirSync(isoTmp), [], 'a temp copy was left behind');
  });
  it('--only runs just the named mutant: exit 0 iff it is in K', () => {
    const k = run(process.env, '--only', 'A1');
    assert.equal(k.status, 0);
    assert.deepEqual(ledger(k).mutants.map((m) => m.id), ['A1']);
    assert.deepEqual(ledger(k).only, ['A1']);
    assert.equal(run(process.env, '--only', 'A2').status, 1);
    assert.equal(run(process.env, '--only', 'A3').status, 1, 'a fake-tier kill does not pass --only');
    assert.equal(run(process.env, '--only', 'ZZ').status, 2);
  });
  it('NODE_TEST_CONTEXT never leaks into the nested node --test (no vacuous GREEN)', async () => {
    const r = run({ ...process.env, NODE_TEST_CONTEXT: 'child-v8' }, '--only', 'A1');
    assert.equal(r.status, 0, r.stdout);
    const c = await runCmd(`"${process.execPath}" -e "console.log(process.env.NODE_TEST_CONTEXT ?? 'unset')"`, { env: { ...process.env, NODE_TEST_CONTEXT: 'child-v8' } });
    assert.equal(c.out.trim(), 'unset');
  });
  it('a red baseline names its first failing test and message, not only the counts', () => {
    const tap = ['TAP version 13', 'ok 1 - add', 'not ok 2 - real workerd: the copy arrives', '  ---', '  duration_ms: 3.1', "  location: '/x.test.ts:9:1'",
      "  failureType: 'testCodeFailure'", '  error: |-', '    wrangler dev exited 1: EADDRINUSE', '  code: ERR_ASSERTION', '  stack: |-', '    at x', '  ...',
      '1..2', '# tests 2', '# pass 1', '# fail 1'].join('\n');
    const got = failTail(tap);
    assert.match(got, /^not ok 2 - real workerd: the copy arrives\nerror: \|-\nwrangler dev exited 1: EADDRINUSE\n/);
    assert.ok(got.endsWith(tail(tap)), 'the summary tail still closes it');
    assert.doesNotMatch(got.slice(0, -tail(tap).length), /ERR_ASSERTION|at x/, 'the lead keeps the message, not code or stack');
    assert.equal(failTail('# tests 1\n# pass 1'), tail('# tests 1\n# pass 1'), 'no failing test: the tail alone');
  });
  it('harness verdict: skips, todos, zero tests and missing summaries are not GREEN', () => {
    const sum = (o: Record<string, number>) => Object.entries({ tests: 2, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0, ...o }).map(([k, v]) => `# ${k} ${v}`).join('\n');
    assert.equal(harnessVerdict(T, sum({})).ok, true);
    assert.equal(harnessVerdict(T, sum({ skipped: 1, pass: 1 })).ok, false);
    assert.equal(harnessVerdict(T, sum({ todo: 1 })).ok, false);
    assert.equal(harnessVerdict(T, sum({ tests: 0, pass: 0 })).ok, false);
    assert.equal(harnessVerdict(T, '# tests 2\n# pass 2\n').ok, false, 'a truncated summary is not a pass');
    assert.equal(harnessVerdict('make lint', 'fine').ok, true);
  });
  it('a bad harm or a missing statement is a usage error', () => {
    put('bad-inv.json', JSON.stringify({ invariants: [{ id: 'x.y', statement: 's', harm: 5 }] }));
    assert.equal(spawnSync(process.execPath, [CLI, '--repo', repo, '--invariants', join(repo, 'bad-inv.json'), '--mutants', join(repo, 'mutants.json'), '--out', '-'], { encoding: 'utf8' }).status, 2);
    put('bad-inv.json', JSON.stringify({ invariants: [{ id: 'x.y', rule: 'kit template shape' }] }));
    assert.equal(spawnSync(process.execPath, [CLI, '--repo', repo, '--invariants', join(repo, 'bad-inv.json'), '--mutants', join(repo, 'mutants.json'), '--out', '-'], { encoding: 'utf8' }).status, 2);
    assert.equal(run(process.env, '--only', 'A1', '--mode', 'bogus').status, 2);
  });
  it('supports --mode=clone and --mode=schemata, skips .out/, and falls back to clone for fs-reading tests', () => {
    put('.out/heavy.bin', 'x'.repeat(1024));
    const fsTest = [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { existsSync, readFileSync } from 'node:fs';",
      "test('reads source and sees no .out copy', () => {",
      "  assert.equal(existsSync('.out/heavy.bin'), false);",
      "  assert.ok(readFileSync('src/m.ts', 'utf8').includes('a + b'));",
      '});',
    ].join('\n');
    put('src/fs.test.ts', `${fsTest}\n`);
    put('fs-mutants.json', JSON.stringify({ mutants: [mut('FS1', { test: 'node --test src/fs.test.ts' })] }));
    for (const mode of ['auto', 'clone', 'schemata']) {
      const r = run(process.env, '--only', 'A1', '--mode', mode);
      assert.equal(r.status, 0, `mode=${mode}: ${r.stdout}${r.stderr}`);
      assert.deepEqual(ledger(r).K, ['A1']);
    }
    const fsArgs = [
      CLI, '--repo', repo, '--invariants', join(repo, 'INVARIANTS.json'), '--mutants', join(repo, 'fs-mutants.json'),
      '--mode', 'auto', '--out', '-', '--json', '--no-cache',
    ];
    const fsRun = spawnSync(process.execPath, fsArgs, { encoding: 'utf8' });
    assert.equal(fsRun.status, 0, fsRun.stdout + fsRun.stderr);
    assert.deepEqual(ledger(fsRun).K, ['FS1']);
    assert.equal(readFileSync(join(repo, 'src/m.ts'), 'utf8'), SRC, 'live tree remains untouched');
  });
});
