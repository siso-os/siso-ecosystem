import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { failTail, runCmd, tail } from '../lib/run.ts';
import { harnessVerdict, pinTap } from '../lib/harness.ts';
import { treeSha } from '../lib/tree.ts';
import { call as callOf } from './ach-call.ts';
import type { Ran } from './ach-call.ts';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '../bin/siso-ach-mutate.ts');
const call = (env: Record<string, string>, args: readonly string[]): Promise<Ran> => callOf(CLI, env, args);
const tmp = mkdtempSync(join(tmpdir(), 'siso-achtest-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const SRC = 'export const add = (a: number, b: number): number => a + b;\nexport const isPos = (n: number): boolean => n > 0;\n';
const REAL = 'node --test src/m.test.ts';
const repo = join(tmp, 'repo');
const put = (p: string, s: string): void => { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), s); };
put('src/m.ts', SRC);
put('src/other.ts', 'export const one = 1;\n');
put('src/m.test.ts', "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add, isPos } from './m.ts';\ntest('add', () => assert.equal(add(2, 3), 5));\ntest('pos', () => assert.equal(isPos(5), true));\n");
// Starting Node twice per verdict is most of what a run costs, and most of these tests ask what the runner does with an answer,
// not whether Node gives it. So here a script called `node` answers as Node 24 does for these two tests, from what is in
// src/m.ts. Real Node still runs where it is what is asked about: a kill, its own environment, and code patched in memory.
put('bin/node', `#!/bin/sh
sum() { printf '1..2\\n# tests 2\\n# suites 0\\n# pass %s\\n# fail %s\\n# cancelled 0\\n# skipped %s\\n' "$1" "$2" "$3"
  printf '# todo 0\\n# duration_ms 1\\n# files ended 1 of 1\\n'; }
case "$*" in *=dot*) echo ..; exit 0 ;; esac
echo 'TAP version 13'
if grep -q 'a + b' src/m.ts; then echo 'ok 1 - add'
  case "$*" in *skip.test*) echo 'ok 2 - later # SKIP'; sum 1 0 1 ;; *) echo 'ok 2 - pos'; sum 2 0 0 ;; esac; exit 0; fi
printf "not ok 1 - add\\n  ---\\n  error: 'Expected values to be strictly equal'\\n  code: 'ERR_ASSERTION'\\n  name: 'AssertionError'\\n  ...\\nok 2 - pos\\n"
sum 1 1 0; exit 1
`);
chmodSync(join(repo, 'bin/node'), 0o755);
const T = 'bin/node --test src/m.test.ts';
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
  mut('A7', { test: 'bin/node --test src/skip.test.ts' }),
  mut('A8', { test: 'bin/node --test --test-reporter=dot src/m.test.ts' }),
  mut('A9', { invariant: 'm.nope' }),
  mut('A10', { equivalent: true, equivalenceTest: T, targetHash: sha }), // said to change nothing, and its own test objects
  mut('A11', { file: 'src/other.ts', search: 'one = 1', replace: 'one = 2' }),
  mut('R1', { test: REAL }),
] }));
const FILES = ['--repo', repo, '--invariants', join(repo, 'INVARIANTS.json'), '--mutants', join(repo, 'mutants.json'), '--out', '-', '--json', '--no-cache'];
const run = (env: Record<string, string>, ...a: string[]): Promise<Ran> => call(env, [...FILES, ...a]);
const ledger = (r: { stdout: string }) => JSON.parse(r.stdout) as { K: string[]; fakeKilled: string[]; only: string[] | null; tree: string | null; mutants: { id: string; status: string; reason: string }[] } & Record<string, unknown>;
// An isolated TMPDIR per run: parallel test files also run siso-ach-mutate, so a global /tmp snapshot would race.
const isoTmp = join(tmp, 'iso-tmp');
mkdirSync(isoTmp);

describe('siso-ach-mutate (TS port): guards kept, --only added, no rates', () => {
  it('classifies every row and lists K as events, with no kill rate or threshold', async () => {
    const r = await run({ TMPDIR: isoTmp }, '--tree', 'T1');
    assert.equal(r.status, 1, r.stderr);
    const l = ledger(r);
    const status = Object.fromEntries(l.mutants.map((m) => [m.id, m.status]));
    assert.deepEqual(status, { A1: 'KILLED', A2: 'SURVIVED', A3: 'KILLED', A4: 'REJECTED', A5: 'EQUIVALENT', A6: 'STALE', A7: 'ERROR', A8: 'ERROR', A9: 'REJECTED', A10: 'STALE', A11: 'SURVIVED', R1: 'KILLED' });
    assert.deepEqual(l.K, ['A1', 'R1'], 'a fake-tier kill is not in K');
    assert.deepEqual(l.fakeKilled, ['A3']);
    assert.equal(l.tree, 'T1');
    assert.match(l.mutants.find((m) => m.id === 'A7')?.reason ?? '', /1 skipped/);
    assert.match(l.mutants.find((m) => m.id === 'A8')?.reason ?? '', /no complete summary/);
    assert.match(l.mutants.find((m) => m.id === 'A6')?.reason ?? '', /target file changed/);
    for (const k of ['killRate', 'minKillRate', 'score', 'grade', 'ok']) assert.equal(k in l, false, `ledger still carries ${k}`);
    assert.deepEqual(readdirSync(isoTmp), [], 'a temp copy was left behind');
    assert.equal(readFileSync(join(repo, 'src/m.ts'), 'utf8'), SRC, 'the live tree was written');
  });
  it('a test that leaves a locked folder behind costs no verdict and no copy', async () => {
    put('bin/locks', '#!/bin/sh\nmkdir -p "$TMPDIR/locked/a/inner"; chmod 0 "$TMPDIR/locked/a/inner" "$TMPDIR/locked/a"; exec bin/node "$@"\n');
    chmodSync(join(repo, 'bin/locks'), 0o755);
    put('lock-mutants.json', JSON.stringify({ mutants: [mut('L1', { test: 'bin/locks --test src/m.test.ts' })] }));
    const r = await run({ TMPDIR: isoTmp }, '--mutants', join(repo, 'lock-mutants.json'), '--mode', 'clone');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(ledger(r).K, ['L1']);
    assert.deepEqual(readdirSync(isoTmp), [], 'a temp copy was left behind');
  });
  it('called in this process it leaves the process as it was: its listeners, its console and its exit code', async () => {
    const listeners = (): unknown[] => (['SIGINT', 'SIGTERM'] as const).flatMap((name) => process.listeners(name));
    const own = (): void => undefined;
    const world = (): unknown[] => [Reflect.get(console, 'log'), Reflect.get(console, 'error'), Reflect.get(process, 'exit'), process.argv];
    const before = world();
    process.on('SIGINT', own);
    const heard = listeners(), code = process.exitCode;
    process.exitCode = 3;
    try {
      assert.equal((await run({ TMPDIR: isoTmp }, '--only', 'A1')).status, 0, 'its own exit code, not the one that stood here');
      assert.deepEqual([listeners(), process.exitCode], [heard, 3]);
      assert.ok(world().every((x, i) => x === before[i]));
    } finally { process.exitCode = code; process.removeListener('SIGINT', own); }
  });
  it('--only runs just the named mutant: exit 0 iff it is in K', async () => {
    const k = await run({}, '--only', 'A1');
    assert.equal(k.status, 0);
    assert.deepEqual(ledger(k).mutants.map((m) => m.id), ['A1']);
    assert.deepEqual(ledger(k).only, ['A1']);
    assert.equal((await run({}, '--only', 'A2')).status, 1);
    assert.equal((await run({}, '--only', 'A3')).status, 1, 'a fake-tier kill does not pass --only');
    assert.equal((await run({}, '--only', 'ZZ')).status, 2);
    const both = ledger(await run({}, '--only', 'A1,A11', '--mode', 'clone', '--jobs', '1'));
    assert.deepEqual(both.mutants.map((m) => m.status), ['KILLED', 'SURVIVED'], 'one copy serves both: the first break is out of it before the second goes in');
  });
  it('NODE_TEST_CONTEXT never leaks into the nested node --test (no vacuous GREEN)', async () => {
    const r = spawnSync(process.execPath, [CLI, ...FILES, '--only', 'R1'], { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: 'child-v8' } });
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
  it('a bad harm or a missing statement is a usage error', async () => {
    put('bad-inv.json', JSON.stringify({ invariants: [{ id: 'x.y', statement: 's', harm: 5 }] }));
    assert.equal((await run({}, '--invariants', join(repo, 'bad-inv.json'))).status, 2);
    put('bad-inv.json', JSON.stringify({ invariants: [{ id: 'x.y', rule: 'kit template shape' }] }));
    assert.equal((await run({}, '--invariants', join(repo, 'bad-inv.json'))).status, 2);
    assert.equal((await run({}, '--only', 'A1', '--mode', 'bogus')).status, 2);
  });
  it('supports --mode=clone and --mode=schemata, skips .out/, and falls back to clone for fs-reading tests', async () => {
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
    for (const [mode, id] of [['auto', 'A1'], ['clone', 'A1'], ['schemata', 'R1']] as const) {
      const r = await run({}, '--only', id, '--mode', mode);
      assert.equal(r.status, 0, `mode=${mode}: ${r.stdout}${r.stderr}`);
      assert.deepEqual(ledger(r).K, [id]);
    }
    const fsRun = await run({}, '--mutants', join(repo, 'fs-mutants.json'), '--mode', 'auto');
    assert.equal(fsRun.status, 0, fsRun.stdout + fsRun.stderr);
    assert.deepEqual(ledger(fsRun).K, ['FS1']);
    assert.equal(readFileSync(join(repo, 'src/m.ts'), 'utf8'), SRC, 'live tree remains untouched');
  });
});

describe('its clean runs, for a prover that counts them', () => {
  type Clean = { clean: { tree: string | null; node: string; runs: { test: string; exit: number | null; harnessOk: boolean; tests: number | null }[] } };
  const kept = FILES.filter((a) => a !== '--no-cache');
  const cleanOf = async (cache: string, only: string, ...more: string[]): Promise<Clean['clean']> =>
    (JSON.parse((await call({}, [...kept, '--cache-dir', join(tmp, cache), '--only', only, '--mode', 'clone', ...more])).stdout) as Clean).clean;
  it('says what each command answered with nothing planted, on which tree and node; a skipped test is not a green run', async () => {
    const c = await cleanOf('clean-1', 'A1,A7');
    assert.deepEqual([c.tree, c.node], [treeSha(repo), process.version]);
    const got = c.runs.map((r) => [r.test.replace('--test-reporter=tap ', ''), r.exit, r.harnessOk, r.tests])
      .toSorted((a, b) => String(a[0]).localeCompare(String(b[0])));
    assert.deepEqual(got, [['bin/node --test src/m.test.ts', 0, true, 2], ['bin/node --test src/skip.test.ts', 0, false, 2]]);
  });
  it('a stored verdict made no clean run, so none is claimed', async () => {
    await cleanOf('clean-2', 'A1');
    assert.deepEqual((await cleanOf('clean-2', 'A1')).runs, []);
  });
  it('--also-clean runs a command no mistake needs, beside a stored verdict too, and says a red one is red', async () => {
    const green = "bin/node --test --test-name-pattern='.' src/m.test.ts", red = 'exit 3';
    const c = await cleanOf('clean-2', 'A1', '--also-clean', green, '--also-clean', red);
    assert.deepEqual(c.runs.map((r) => [r.test, r.exit, r.harnessOk]).toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
      [[pinTap(green), 0, true], [red, 3, false]]);
    assert.equal((await call({}, [...kept, '--also-clean', green])).status, 2, 'without --only nobody reads what it answered');
  });
  it('names no tree when the repo changed during the run', async () => {
    const list = join(tmp, 'writes.json'), left = join(repo, 'left-behind.txt');
    writeFileSync(list, JSON.stringify({ mutants: [mut('W1', { test: `${T} && touch ${left}` })] }));
    const args = kept.map((a) => (a.endsWith('mutants.json') ? list : a));
    const r = await call({}, [...args, '--cache-dir', join(tmp, 'clean-3'), '--only', 'W1', '--mode', 'clone']);
    rmSync(left);
    assert.equal((JSON.parse(r.stdout) as Clean).clean.tree, null);
    assert.deepEqual(readdirSync(join(tmp, 'clean-3')).filter((f) => f !== 'node-compile-cache'), [], 'nor does it keep the verdict');
  });
  it('--cache-read-only rejects --no-cache, replays 0o555 caches, skips missing dirs, and keeps NODE_COMPILE_CACHE out of cacheDir', async () => {
    const combo = await call({}, [...kept, '--cache-dir', join(tmp, 'ro-bad'), '--cache-read-only', '--no-cache']);
    assert.equal(combo.status, 2);
    assert.match(combo.stderr, /--cache-read-only cannot be combined with --no-cache/);

    const roCache = join(tmp, 'ro-warm');
    const warm = await call({}, [...kept, '--cache-dir', roCache, '--only', 'A1', '--mode', 'clone']);
    assert.equal(warm.status, 0, warm.stderr);
    rmSync(join(roCache, 'node-compile-cache'), { recursive: true, force: true });
    const before = readdirSync(roCache).toSorted();
    assert.ok(before.includes('killers.json'), `expected killers.json in ${before.join(',')}`);
    chmodSync(roCache, 0o555);
    try {
      const hit = JSON.parse((await call({}, [...kept, '--cache-dir', roCache, '--cache-read-only', '--only', 'A1', '--mode', 'clone'])).stdout) as Clean;
      assert.deepEqual(hit.clean.runs, [], 'replayed cached verdict without running baseline');
      assert.deepEqual(readdirSync(roCache).toSorted(), before, 'zero files created inside read-only cacheDir');
      assert.equal(existsSync(join(roCache, 'node-compile-cache')), false);

      // Force a miss against the 0o555 cacheDir with NODE_COMPILE_CACHE unset and verify child NODE_COMPILE_CACHE is outside cacheDir.
      const envTest = join(tmp, 'env-mutants.json');
      const seenCompileCache = join(tmp, 'seen-compile-cache.txt');
      put('src/env.test.ts', [
        "import { test } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { writeFileSync } from 'node:fs';",
        "import { add } from './m.ts';",
        `test('checks compile cache', () => {
          writeFileSync(${JSON.stringify(seenCompileCache)}, process.env['NODE_COMPILE_CACHE'] ?? '');
          assert.equal(add(2, 3), 5);
        });`,
        '',
      ].join('\n'));
      writeFileSync(envTest, JSON.stringify({ mutants: [mut('E1', { test: 'node --test src/env.test.ts' })] }));
      const envArgs = kept.map((a) => (a.endsWith('mutants.json') ? envTest : a));
      const priorCompileCache = process.env['NODE_COMPILE_CACHE'];
      delete process.env['NODE_COMPILE_CACHE'];
      try {
        const missRes = await call({}, [...envArgs, '--cache-dir', roCache, '--cache-read-only', '--only', 'E1', '--mode', 'clone']);
        assert.equal(missRes.status, 0, missRes.stderr + missRes.stdout);
        const parsed = JSON.parse(missRes.stdout) as Clean;
        assert.equal(parsed.clean.tree, treeSha(repo), 'sameTree stays accurate in --cache-read-only mode');
        assert.equal(parsed.clean.runs.length, 1);
      } finally {
        if (priorCompileCache !== undefined) process.env['NODE_COMPILE_CACHE'] = priorCompileCache;
      }
      const childCompileCache = readFileSync(seenCompileCache, 'utf8');
      assert.ok(childCompileCache !== '' && !childCompileCache.startsWith(roCache), `NODE_COMPILE_CACHE leaked into cacheDir: ${childCompileCache}`);
      assert.deepEqual(readdirSync(roCache).toSorted(), before, 'miss wrote nothing to 0o555 cacheDir');

      // Non-existent cacheDir with --cache-read-only runs as a miss and never creates cacheDir.
      const missingCache = join(tmp, 'ro-does-not-exist');
      const missRes = await call({}, [...kept, '--cache-dir', missingCache, '--cache-read-only', '--only', 'A1', '--mode', 'clone']);
      assert.equal(missRes.status, 0, missRes.stderr + missRes.stdout);
      assert.equal(existsSync(missingCache), false, 'non-existent cacheDir was never created');
    } finally {
      chmodSync(roCache, 0o755);
    }
  });
});
