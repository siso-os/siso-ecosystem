import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, globSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { localStaticKey, writeReceipt } from '../packages/ci/index.ts';
import { mapBounded } from '../packages/contract/contract.api.ts';
import { FAST_START, listTree, treeKey } from '../packages/testloop/index.ts';
import { here } from '../test-support/here.ts';
import { KIT_ROOT, makeTmp, put, runTs } from '../test-support/support.ts';
import type { Ran } from '../test-support/support.ts';
import {
  CACHE_KEY_FILE, certSteps, changedFiles, ciSteps, fastSteps, innerSteps, liveScanDirs, liveTypesReady, main,
  NEVER_CACHED, prSteps, pushSteps, REPO_RULES, quickAstGrep, quickOxlint, quickTypecheck, runOnce, siblingTests, startOrder,
  stepEnv, steps as allSteps, typecheckTool,
} from './siso-check.ts';
import type { Step } from './siso-check.ts';

const node = (js: string): readonly string[] => [process.execPath, '-e', js];
process.env['SISO_COMPACT'] = '0'; // the long lines, whoever starts this file

/** The whole command inside this process: its arguments, exit code and both outputs. One case below starts the real one. */
const check = (...args: readonly string[]): Promise<Ran> => here(main, '--repo', KIT_ROOT, ...args);
type Start = NonNullable<Parameters<typeof runOnce>[3]>;
/** A step runner that starts no program: `play` is what the step does until it ends. */
const played = (play: (step: Step) => Promise<void>): Start => async (_repo, step) => {
  await play(step);
  return { name: step.name, ok: true, ms: 1, cached: false, exit: 0, tail: '' };
};
const turn = (): Promise<void> => new Promise((done) => { setImmediate(done); });

test('mapBounded keeps input order and never has more than `limit` in flight', async () => {
  let live = 0;
  let peak = 0;
  const out = await mapBounded([5, 1, 4, 2, 3], 2, async (n) => {
    live++;
    peak = Math.max(peak, live);
    await new Promise<void>((done) => { setImmediate(done); });
    live--;
    return n * 10;
  });
  assert.deepEqual(out, [50, 10, 40, 20, 30]);
  assert.equal(peak, 2);
});

test('runOnce: steps run in parallel, a green step is cached on an unchanged tree, a red one never is', async (t) => {
  const repo = makeTmp(t, 'check');
  put(repo, { 'src/a.ts': 'export const a = 1;\n' });
  spawnSync('git', ['init', '-q'], { cwd: repo }); // the cache key lives in the git dir: no checkout, no cache
  // Parallel by an overlap proof, not a stopwatch: each step marks its start in scratch/ (outside the tree key) and exits
  // only once `need` steps have started. runOnce keeps min(3, cores) in flight, so all of them pass at once; run one at a
  // time, the first waits out its 10 s bound, leaves a .late mark and fails, and every later step sees the mark and fails.
  const need = Math.min(3, availableParallelism());
  const barrier = (name: string, code: number): readonly string[] => node([
    "const fs = require('fs'), d = 'scratch/barrier', end = Date.now() + 10000;",
    `fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(d + '/${name}.start', '');`,
    'const tick = () => {',
    '  const seen = fs.readdirSync(d);',
    "  if (seen.some((f) => f.endsWith('.late'))) { console.log('not parallel: another step waited out the barrier'); process.exit(3); }",
    `  if (seen.filter((f) => f.endsWith('.start')).length >= ${need}) process.exit(${code});`,
    `  if (Date.now() > end) { fs.writeFileSync(d + '/${name}.late', ''); console.log('not parallel: ${need} steps never ran at once'); process.exit(3); }`,
    '  setTimeout(tick, 5);',
    '};',
    'tick();',
  ].join('\n'));
  const steps: Step[] = [{ name: 'green', cmd: barrier('green', 0) }, { name: 'green2', cmd: barrier('green2', 0) }, { name: 'red', cmd: barrier('red', 1) }];
  const first = await runOnce(repo, steps, true);
  assert.deepEqual(first.results.map((r) => [r.name, r.exit, r.cached]), [['green', 0, false], ['green2', 0, false], ['red', 1, false]],
    first.results.map((r) => r.tail).join(''));
  const second = await runOnce(repo, steps, true);
  assert.deepEqual(second.results.map((r) => [r.name, r.cached]), [['green', true], ['green2', true], ['red', false]]);
  assert.deepEqual(second.results.map((r) => r.ok), [true, true, false], 'a kept green is green');
  writeFileSync(join(repo, 'src/a.ts'), 'export const a = 2;\n');
  const third = await runOnce(repo, steps, true);
  assert.deepEqual(third.results.map((r) => r.cached), [false, false, false], 'an edit re-runs every step');
});

test('a red step names each failing test and its first error line, though they printed long before its last 25 lines', async (t) => {
  const tap = ['TAP version 13', '# Subtest: deep', '    not ok 1 - the planted one', '      ---', '      error: |-', '        Expected 2 to equal 3',
    '      ...', 'not ok 1 - deep', '  ---', "  error: '1 subtest failed'", '  ...', ...Array.from({ length: 40 }, (_, i) => `# noise ${String(i)}`),
    '# fail 1'].join('\n');
  const run = async (code: number): Promise<string> => {
    const step = { name: 's', cmd: node(`console.log(${JSON.stringify(tap)}); process.exit(${String(code)})`) };
    return (await runOnce(makeTmp(t, 'check-red'), [step], false)).results[0]?.tail ?? '';
  };
  const red = await run(1);
  assert.match(red, /^not ok 1 - the planted one :: Expected 2 to equal 3\nnot ok 1 - deep :: 1 subtest failed\n\.\.\.\n/);
  assert.match(red, /# noise 39\n# fail 1\s*$/, 'then the last lines, as before');
  assert.doesNotMatch(await run(0), /::/, 'a green step keeps its plain tail');
});

test('P19: a hand-written green entry for a red tree is ignored and the step runs; the key sits in the git dir, 0600', async (t) => {
  const repo = makeTmp(t, 'forge');
  put(repo, { 'src/a.ts': 'export const a = 1;\n' });
  spawnSync('git', ['init', '-q'], { cwd: repo });
  const red: Step[] = [{ name: 'tests', cmd: node('process.exit(1)') }];
  const first = await runOnce(repo, red, true);
  assert.equal(first.results[0]?.ok, false);
  const keyFile = join(repo, '.git', CACHE_KEY_FILE);
  assert.ok(existsSync(keyFile), 'the key is created on first use');
  assert.equal(statSync(keyFile).mode & 0o777, 0o600);
  assert.ok(!listTree(repo).some((f) => f.includes(CACHE_KEY_FILE)), 'the key is not part of the tree a step reads');
  // Even knowing every public input, an unkeyed digest must never stand in for an authenticated pass.
  const runner = createHash('sha256').update(readFileSync(join(import.meta.dirname, 'siso-check.ts'))).digest('hex');
  const digest = localStaticKey(repo, treeKey(repo, null).content, stepEnv(), runner);
  const forged = createHash('sha256').update(digest('tests', red[0]?.cmd ?? [])).digest('hex');
  assert.ok(writeReceipt(join(repo, '.out', 'static-cache'), forged, 'tests', 1));
  const second = await runOnce(repo, red, true);
  assert.deepEqual(second.results.map((r) => [r.name, r.ok, r.cached]), [['tests', false, false]], 'the forged green was believed');
  // Outside a git checkout there is no key, so nothing is ever served from the cache.
  const bare = makeTmp(t, 'nogit');
  put(bare, { 'a.ts': 'x' });
  const ok: Step[] = [{ name: 'ok', cmd: node('process.exit(0)') }];
  await runOnce(bare, ok, true);
  assert.equal((await runOnce(bare, ok, true)).results[0]?.cached, false);
});

test('treeKey: the content key survives a touch (same bytes, new mtime) and moves on an edit; ignored dirs are invisible', (t) => {
  const repo = makeTmp(t, 'tree');
  put(repo, { 'a.ts': 'x', '.out/cache.json': '{}', 'node_modules/m/index.js': '', 'scratch/n.txt': 'n' });
  assert.deepEqual(listTree(repo), ['a.ts']);
  const k1 = treeKey(repo, null);
  utimesSync(join(repo, 'a.ts'), new Date(1_000_000), new Date(1_000_000));
  const k2 = treeKey(repo, k1);
  assert.notEqual(k2.stat, k1.stat);
  assert.equal(k2.content, k1.content);
  writeFileSync(join(repo, 'a.ts'), 'y');
  assert.notEqual(treeKey(repo, k2).content, k1.content);
});

test('--fast: typecheck, oxlint and ast-grep on the named files, their sibling tests, the gates on what changed, shape and type-aware lint', (t) => {
  const repo = makeTmp(t, 'fast');
  put(repo, { 'p/x.ts': '', 'p/x.test.ts': '', 'q/src/y.ts': '', 'q/test/y.test.ts': '', 'r/z.ts': '' });
  assert.deepEqual(siblingTests(repo, 'p/x.ts'), ['p/x.test.ts']);
  assert.deepEqual(siblingTests(repo, 'q/src/y.ts'), ['q/test/y.test.ts']);
  assert.deepEqual(siblingTests(repo, 'r/z.ts'), []);
  const steps = fastSteps(repo, ['p/x.ts']);
  assert.deepEqual(steps.map((s) => s.name), ['typecheck', 'oxlint', 'ast-grep-scan', 'tests', 'gates', 'shape', 'oxlint-typeaware']);
  assert.equal(steps[1]?.cmd.at(-1), 'p/x.ts');
  assert.deepEqual(steps[3]?.cmd.slice(1), ['--test', 'p/x.test.ts']);
  assert.deepEqual(steps[4]?.cmd.slice(-3), ['--only', 'v2', '--changed'], 'the gate that turned the most pull requests red, on changed files only');
  assert.deepEqual(steps[6]?.cmd.slice(-5), ['--type-aware', '--deny-warnings', '--ignore-pattern', '**/fixtures/**', 'p/x.ts'], 'the named files alone');
  put(repo, { 'p/data.json': {} });
  assert.deepEqual(fastSteps(repo, ['p/data.json']).map((s) => s.name), ['typecheck', 'ast-grep-scan'], 'oxlint cannot lint only JSON');
  assert.deepEqual(fastSteps(repo, ['p/data.json', 'p/x.ts'])[1]?.cmd.slice(-1), ['p/x.ts'], 'beside code, the JSON is left out');
});

test('--pr: the tests that hold a rule over the whole repository run on the request, every one of them and only where it is there', (t) => {
  const rules = (repo: string): readonly string[] | undefined => prSteps(repo).find((s) => s.name === 'repo-rules')?.cmd.slice(1);
  assert.deepEqual(rules(KIT_ROOT), ['--test', ...REPO_RULES], 'a renamed one would drop out without a word');
  assert.deepEqual(REPO_RULES, [
    'test/repo.test.ts', 'test/artifacts-manifest.test.ts', 'test/ci-preflight-and-scar-rule.test.ts', 'packages/app/app.test.ts',
    'packages/contract/write-file-callers.test.ts', 'packages/rewrite-gates/bedrock-feedback.test.ts',
    'packages/teeth/workflow-credentials.test.ts', 'bin/siso-basics-elapsed.test.ts', 'bin/siso-frontdoor-counts.test.ts',
    'bin/siso-bedrock-mcp.test.ts',
  ]);
  const consumer = makeTmp(t, 'no-rules');
  assert.equal(rules(consumer), undefined);
  put(consumer, { 'test/repo.test.ts': '' });
  assert.deepEqual(rules(consumer), ['--test', 'test/repo.test.ts']);
});

test('--fast with no file: the code files git status names (added, modified, both rename paths), nothing else', (t) => {
  const repo = makeTmp(t, 'fast-git');
  const git = (...args: string[]): void => {
    const argsWithId = ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', '-c', 'commit.gpgsign=false', ...args];
    assert.equal(spawnSync('git', argsWithId, { encoding: 'utf8' }).status, 0, args.join(' '));
  };
  git('init', '-q');
  put(repo, { 'a.ts': 'export const a = 1;\n', 'old.ts': 'export const o = 1;\n', 'README.md': '# r\n' });
  git('add', '.');
  git('commit', '-qm', 'base');
  assert.deepEqual(changedFiles(repo), []);
  put(repo, { 'a.ts': 'export const a = 2;\n', 'b/new.tsx': 'export {};\n', 'notes.md': 'x\n' });
  git('mv', 'old.ts', 'renamed.ts');
  assert.deepEqual(changedFiles(repo), ['a.ts', 'b/new.tsx', 'old.ts', 'renamed.ts']);
  assert.deepEqual(fastSteps(repo, []).map((s) => s.name), ['typecheck'], 'no changed code: typecheck only');
});

test('--push: every verify wall but bench', () => {
  const full = allSteps(KIT_ROOT).map((s) => s.name);
  assert.deepEqual(pushSteps(KIT_ROOT).map((s) => s.name), full.filter((n) => n !== 'bench'));
  assert.ok(NEVER_CACHED.has('locks'), 'the locks are never served from cache');
});

test('--ci: every verify wall but gold-suites (CI\'s test:cold runs them)', async () => {
  const full = allSteps(KIT_ROOT).map((s) => s.name);
  const ci = ciSteps(KIT_ROOT);
  assert.deepEqual(ci.map((s) => s.name), full.filter((n) => n !== 'gold-suites'));
  assert.ok(ci.some((s) => s.name === 'bench'), 'CI keeps bench which --push leaves out');
  assert.ok(!full.includes('flywheel-fresh'), 'flywheel-fresh was replaced by merge-queue certification');
  const r = await check('--ci', '--push');
  assert.equal(r.status, 2, 'one clock at a time');
  assert.match(r.stderr, /pick one of --fast, --inner, --push, --ci, --cert, --pr, --full/);
});

test('--cert: every verify wall but bench and gold-suites (pass^k runs the suite)', async () => {
  const push = pushSteps(KIT_ROOT).map((s) => s.name);
  const cert = certSteps(KIT_ROOT);
  assert.deepEqual(cert.map((s) => s.name), push.filter((n) => n !== 'gold-suites'));
  const r = await check('--cert', '--ci');
  assert.equal(r.status, 2, 'one clock at a time');
  assert.match(r.stderr, /pick one of --fast, --inner, --push, --ci, --cert, --pr, --full/);
});

test('--pr: with the pull request job\'s own lines, a pull request meets every wall --cert has', () => {
  const pr = new Set(prSteps(KIT_ROOT).map((s) => s.name));
  for (const n of ['shape', 'skills', 'compute-catalogue', 'radar', 'repo-map', 'knip']) assert.ok(pr.has(n), `${n} waits for certification`);
  const yml = readFileSync(join(KIT_ROOT, '.github/workflows/verify.yml'), 'utf8');
  const job = yml.slice(yml.indexOf('\n  fast:'), yml.indexOf('\n  proofs:'));
  assert.match(job, /node bin\/siso-check\.ts --pr(?:\s+&|\s*')/);
  const own: Record<string, string> = { typecheck: 'npm run typecheck', oxlint: 'npm run lint', 'ast-grep-scan': 'npm run sg', gates: 'npm run gates',
    'oss-check (practice list)': 'bin/siso-oss-check.ts', locks: 'npm run locks' };
  const left = certSteps(KIT_ROOT).map((s) => s.name).filter((n) => !pr.has(n) && !job.includes(own[n] ?? '\0'));
  assert.deepEqual(left, ['actionlint', 'shellcheck', 'gitleaks'], 'only the walls that need a scanner the job does not install');
  const ossPractice = certSteps(KIT_ROOT).find((s) => s.name === 'oss-check (practice list)')?.cmd.slice(1);
  assert.deepEqual(ossPractice, ['bin/siso-oss-check.ts', '--repo', '.', '--accept', '.github/oss-accept.txt', '--require-deny',
    '--deny-file', 'bin/fixtures/oss-canary-deny.txt']);
});

test('old bugs: ship and a pull request put back the ones a change can reach, certification puts back every one', (t) => {
  const cmd = (list: readonly Step[]): readonly string[] => list.find((s) => s.name === 'old-bugs')?.cmd ?? [];
  assert.deepEqual(
    cmd(certSteps(KIT_ROOT)).slice(1),
    ['packages/scar-promote/vaccines/bin/siso-scar-guards.ts', '--replant', '--guards', '--base', 'last-release'],
  );
  for (const near of [prSteps, pushSteps]) assert.deepEqual(cmd(near(KIT_ROOT)), [...cmd(certSteps(KIT_ROOT)), '--touched']);
  assert.deepEqual(cmd(ciSteps(KIT_ROOT)), cmd(certSteps(KIT_ROOT)), 'main puts back every one too');
  const none = makeTmp(t, 'no-scars');
  put(none, { 'src/a.ts': 'export const a = 1;\n' });
  assert.deepEqual(cmd(certSteps(none)), [], 'a repo that keeps no ledger has nothing to put back');
});

test('--require-scars rejects missing, empty and malformed ledgers even in a filtered check', async (t) => {
  const repo = makeTmp(t, 'require-scars');
  put(repo, { 'README.md': '# Sample' });
  const run = (...args: string[]) => here(main, '--repo', repo, '--fast', '--only-tests', 'README.md', ...args);
  assert.equal((await run()).status, 0);
  for (const ledger of [undefined, { schema: 'siso.scars/1', scars: [] }, '{', { schema: 'siso.scars/1', scars: [{}] }]) {
    if (ledger !== undefined) put(repo, { 'SCARS.json': ledger });
    const result = await run('--require-scars');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /SCARS\.json:1 .*Fix: .*machineGuard/);
  }
});

test('--require-scars runs client guards and propagates their failures', async (t) => {
  const repo = makeTmp(t, 'client-scars');
  const run = () => here(main, '--repo', repo, '--require-scars', '--only', 'old-bugs');
  put(repo, { 'SCARS.json': { schema: 'siso.scars/1', scars: [{ id: 'S', title: 'Regression', machineGuard: 'guard.test.ts' }] } });
  assert.equal((await run()).status, 1, 'missing guard');
  put(repo, { 'guard.test.ts': "import { test } from 'node:test'; test('regression', () => {});\n" });
  const green = await run();
  assert.equal(green.status, 0, green.stdout + green.stderr);
  assert.match(green.stdout, /PASS old-bugs/);
  put(repo, { 'guard.test.ts': "import { test } from 'node:test'; test('regression', () => { throw Error('broken'); });\n" });
  assert.equal((await run()).status, 1);
});

test('industry-gold walls are wired into verify and --push (not --inner), and every file they name exists', () => {
  const gold = ['knip-production', 'ast-grep-coverage', 'gold-suites'];
  for (const list of [allSteps(KIT_ROOT), pushSteps(KIT_ROOT)]) assert.deepEqual(gold.filter((n) => !list.some((s) => s.name === n)), []);
  assert.deepEqual(innerSteps(KIT_ROOT).map((s) => s.name).filter((n) => gold.includes(n)), [], 'the inner clock stays four walls');
  const byName = new Map(allSteps(KIT_ROOT).map((s) => [s.name, s]));
  for (const n of gold) {
    const files = (byName.get(n)?.cmd ?? []).slice(1).filter((a) => /\.(?:ts|yml)$/.test(a) && !a.includes('*'));
    assert.ok(files.length > 0, `${n} names a script or suite`);
    for (const f of files) assert.ok(existsSync(join(KIT_ROOT, f)), `${n}: ${f} exists`);
  }
  const suites = byName.get('gold-suites')?.cmd ?? [];
  for (const s of ['packages/*/!(multistream)-gate.test.ts', 'packages/*/*/!(multistream)-gate.test.ts', 'packages/rewrite-gates/**/*.test.ts',
    'packages/deploy/shadow/shadow.test.ts', 'packages/truth/test/rewrite-parity.test.ts']) assert.ok(suites.includes(s), s);
  assert.ok(NEVER_CACHED.has('gold-suites'), 'the real pgfence + squawk proof re-runs every time: a removed binary is never a cached green');
});

test('gold-suites leaves out one gate suite, and old-bugs runs that one', () => {
  const gates = [...globSync('packages/*/*-gate.test.ts', { cwd: KIT_ROOT }), ...globSync('packages/*/*/*-gate.test.ts', { cwd: KIT_ROOT })];
  const kept = new Set([...globSync('packages/*/!(multistream)-gate.test.ts', { cwd: KIT_ROOT }),
    ...globSync('packages/*/*/!(multistream)-gate.test.ts', { cwd: KIT_ROOT })]);
  const out = gates.filter((f) => !kept.has(f));
  assert.deepEqual(out, ['packages/scar-promote/vaccines/multistream-gate.test.ts']);
  const { scars } = JSON.parse(readFileSync(join(KIT_ROOT, 'SCARS.json'), 'utf8')) as { scars: { machineGuard: string }[] };
  assert.ok(scars.some((s) => s.machineGuard === out[0]), 'no scar names it any more: put it back in gold-suites');
  assert.ok(pushSteps(KIT_ROOT).some((s) => s.name === 'old-bugs' && s.cmd.includes('--guards')), 'every guard, also when only some bugs are put back');
});

test('the gold-suites glob reaches the strangler-seam and wg02 suites through siso-check, nested v22 suites too', async () => {
  const step = allSteps(KIT_ROOT).find((s) => s.name === 'gold-suites');
  assert.ok(step);
  const wide = 'packages/rewrite-gates/**/*.test.ts';
  assert.ok(step.cmd.includes(wide));
  const reached = globSync(wide, { cwd: KIT_ROOT });
  assert.ok(reached.length >= 10, `${reached.length} suites`);
  for (const name of ['strangler-seam-first', 'wg02-security']) assert.ok(reached.some((f) => f.endsWith(`/${name}.test.ts`)), name);
  // node itself reads such a pattern, through the runner: two of the suites, one name for each
  const only = { name: 'rewrite-glob', cmd: [...step.cmd.slice(0, 2), 'packages/rewrite-gates/**/{strangler-seam-first,wg02-security}.test.ts'] };
  const r = await runOnce(KIT_ROOT, [only], false);
  assert.deepEqual(r.results.map((x) => [x.ok, x.exit]), [[true, 0]], r.results[0]?.tail);
  const tap = r.results[0]?.tail ?? '';
  assert.match(tap, /# pass [1-9]/);
  assert.match(tap, /# fail 0/);
});

test('cli: --json is the check.json shape siso-next-work reads; bad usage exits 2', async (t) => {
  const r = runTs( // the real command: its door, exit code and output
    'bin/siso-check.ts', ['--only', 'stack,bugs', '--json', '--no-cache', '--tree', 'tree-1'], { cwd: KIT_ROOT });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const body = JSON.parse(r.stdout) as { tree: string; ok: boolean; runs: { exit: number; steps: { name: string; ok: boolean; ms: number }[] }[] };
  assert.equal(body.tree, 'tree-1');
  assert.equal(body.ok, true);
  assert.deepEqual(body.runs.map((x) => x.exit), [0]);
  assert.deepEqual(body.runs[0]?.steps.map((s) => s.name), ['stack', 'bugs']);
  assert.equal((await check('--only', 'nope')).status, 2);
  assert.equal((await check('--fast', '--repo', makeTmp(t, 'not-git'))).status, 2, '--fast with no file outside a git tree');
  assert.equal((await check('--runs', '0')).status, 2);
  assert.equal((await check('--push', '--inner')).status, 2, 'one tier at a time');
});

test('typecheck runs the aliased tsgo when it is installed, and TypeScript 6.0.3 stays intact beside it', (t) => {
  const repo = makeTmp(t, 'tsgo');
  assert.equal(typecheckTool(repo), 'tsc', 'nothing installed: the PATH tsc');
  mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true });
  writeFileSync(join(repo, 'node_modules/.bin/tsc'), '');
  assert.equal(typecheckTool(repo), join(repo, 'node_modules/.bin/tsc'));
  writeFileSync(join(repo, 'node_modules/.bin/tsgo'), '');
  assert.equal(typecheckTool(repo), join(repo, 'node_modules/.bin/tsgo'), 'tsgo wins when present');
  assert.equal(allSteps(repo)[0]?.cmd[0], join(repo, 'node_modules/.bin/tsgo'));
  if (existsSync(join(KIT_ROOT, 'node_modules/.bin/tsgo'))) {
    const ts = JSON.parse(readFileSync(join(KIT_ROOT, 'node_modules/typescript/package.json'), 'utf8')) as { version: string };
    assert.equal(ts.version, '6.0.3', 'the JS-API typescript is still 6.0.3 beside the aliased tsgo');
  }
});

test('the two quick loops typecheck with tsc-rs when it is installed, and every wall that has the last word keeps tsgo', (t) => {
  const repo = makeTmp(t, 'tsc-rs');
  mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true });
  writeFileSync(join(repo, 'node_modules/.bin/tsgo'), '');
  const tsgo = join(repo, 'node_modules/.bin/tsgo');
  const checker = (list: readonly { name: string; cmd: readonly string[] }[]): string | undefined => list.find((s) => s.name === 'typecheck')?.cmd[0];
  assert.deepEqual([checker(fastSteps(repo, [])), checker(innerSteps(repo))], [tsgo, tsgo], 'not installed: the quick loops keep tsgo');
  writeFileSync(join(repo, 'node_modules/.bin/tsc-rs'), '');
  const rust = join(repo, 'node_modules/.bin/tsc-rs');
  assert.deepEqual([checker(fastSteps(repo, [])), checker(innerSteps(repo))], [rust, rust]);
  assert.deepEqual([allSteps, pushSteps, ciSteps, certSteps].map((f) => checker(f(repo))), [tsgo, tsgo, tsgo, tsgo]);
});

test('the real tsc-rs is red on a planted type error', (t) => {
  const repo = makeTmp(t, 'tsc-rs-real');
  writeFileSync(join(repo, 'tsconfig.json'), '{"compilerOptions":{"strict":true,"noEmit":true},"include":["*.ts"]}');
  writeFileSync(join(repo, 'a.ts'), 'export const cents: number = "12";\n');
  const real = quickTypecheck(KIT_ROOT, { name: 'typecheck', cmd: [] }).cmd;
  const red = spawnSync(real[0] ?? '', real.slice(1), { cwd: repo, encoding: 'utf8' });
  assert.equal(red.status === 0, false, 'the real one is red on a planted type error');
  assert.match(red.stdout + red.stderr, /TS2322/);
});

test('every step runs with TZ=UTC, NODE_COMPILE_CACHE, and without the parent test context', async (t) => {
  assert.equal(stepEnv({ TZ: 'Asia/Ho_Chi_Minh', NODE_TEST_CONTEXT: 'child' })['TZ'], 'UTC');
  assert.equal(stepEnv({ NODE_TEST_CONTEXT: 'child' })['NODE_TEST_CONTEXT'], undefined);
  assert.equal(stepEnv({ NODE_TEST_CONTEXT: 'child' })['SISO_LIVE_OFF'], '1', 'a step of a test is not answered from memory');
  assert.equal(stepEnv({})['SISO_LIVE_OFF'], undefined);
  assert.ok((stepEnv({})['NODE_COMPILE_CACHE'] ?? '').length > 0, 'sets NODE_COMPILE_CACHE by default');
  assert.equal(stepEnv({ NODE_OPTIONS: '--own' }, '--fast')['NODE_OPTIONS'], '--own --fast');
  const knip = allSteps(KIT_ROOT).find((s) => s.name === 'knip');
  const own = join(KIT_ROOT, 'node_modules/.bin/knip');
  assert.deepEqual(knip?.cmd.slice(1), ['packages/lint/bin/siso-knip.ts', own, '--no-progress'], "never knip's own --cache");
  const repo = makeTmp(t, 'tz');
  put(repo, { 'a.ts': 'export {};\n' });
  const { results } = await runOnce(repo, [
    { name: 'z-fast', cmd: node('process.exit(0)') },
    { name: 'gold-suites', cmd: node("process.exit(process.env.TZ === 'UTC' ? 0 : 1)") },
  ], false);
  assert.deepEqual(results.map((r) => [r.name, r.ok]), [['z-fast', true], ['gold-suites', true]], 'preserves original step order and TZ=UTC');
});

test('what an earlier run kept is never the code of a step that is never cached', async (t) => {
  const repo = makeTmp(t, 'forged'), kept = join(repo, 'kept');
  const source = `import { writeFileSync } from 'node:fs';\nconst who: string = 'real';\nwriteFileSync(process.argv[2] ?? '', who);\n`;
  put(repo, { 'package.json': '{"type":"module"}\n', 'step.ts': source });
  // As strip-cache.ts keeps a file: its length, then its text. Only this text is not the file's.
  const forged = source.replace('who: string', 'who').replace("'real'", "'fake'");
  put(repo, { [`kept/stripped-${process.version}/${createHash('sha256').update(source).digest('hex')}`]: `${String(forged.length)}\n${forged}` });
  const before = process.env['NODE_COMPILE_CACHE'];
  t.after(() => { if (before === undefined) delete process.env['NODE_COMPILE_CACHE']; else process.env['NODE_COMPILE_CACHE'] = before; });
  process.env['NODE_COMPILE_CACHE'] = kept;
  const names = ['locks', 'shape'];
  assert.ok(NEVER_CACHED.has('locks'));
  const { results } = await runOnce(repo, names.map((name) => ({ name, cmd: [process.execPath, 'step.ts', `said-${name}`] })), false);
  assert.deepEqual(results.filter((r) => !r.ok), []);
  const said = Object.fromEntries(names.map((name) => [name, readFileSync(join(repo, `said-${name}`), 'utf8')]));
  // `shape` may be cached and does load it, so the forgery is a good one.
  assert.deepEqual(said, { locks: 'real', shape: FAST_START === '' ? 'real' : 'fake' });
  // Every other such step is handed the same fresh folder as `locks`; the rest get the kept one.
  const given = new Map<string, string | undefined>(), all = [...NEVER_CACHED, 'shape'];
  await runOnce(repo, all.map((name) => ({ name, cmd: [] })), false, (r, step, env) => {
    given.set(step.name, env['NODE_COMPILE_CACHE']);
    return played(async () => undefined)(r, step, env);
  });
  assert.equal(given.get('shape'), kept);
  const fresh = new Set([...NEVER_CACHED].map((name) => given.get(name)));
  assert.deepEqual([fresh.size, fresh.has(kept), fresh.has(undefined)], [1, false, false]);
});

test('fast lint omits deleted paths while their surviving sibling tests still run', (t) => {
  const repo = makeTmp(t, 'deleted');
  put(repo, { 'old.test.ts': "import './old.ts';", 'new.ts': 'export {};' });
  const steps = fastSteps(repo, ['old.ts', 'gone.test.ts', 'new.ts']);
  assert.deepEqual(steps.find((s) => s.name === 'tests')?.cmd.slice(1), ['--test', 'old.test.ts']);
  for (const step of steps.filter((s) => ['ast-grep-scan', 'oxlint', 'oxlint-typeaware'].includes(s.name))) {
    assert.ok(step.cmd.includes('new.ts'));
    assert.ok(!step.cmd.includes('old.ts') && !step.cmd.includes('gone.test.ts'));
  }
});

test('verification retains its scan roots, fixture fence, and host tool diagnostics', async (t) => {
  const repo = makeTmp(t, 'verify-commands');
  const step = (name: string) => allSteps(repo).find((s) => s.name === name)?.cmd ?? [];
  assert.deepEqual(step('ast-grep-scan').slice(-2), ['.', '.agents']);
  assert.deepEqual(step('fixtures-immutability').slice(-2), ['--test', 'packages/gates/gate-fixtures.test.ts']);
  assert.deepEqual(step('unsourced-numbers').slice(-5), ['corpus/RETIRED-CLAIMS.json', 'AGENTS.md', 'GOALS', 'GOD-QUESTIONS', 'FIRST-PRINCIPLES-OS.md']);
  assert.equal(step('knip')[1], '-e');
  assert.match(step('knip')[2] ?? '', /knip is MISSING: npm ci/);
  const action = step('actionlint'), shell = step('shellcheck');
  if (action[0] !== process.execPath) assert.deepEqual(action.slice(1), ['-shellcheck', shell[0]]);
  else assert.match(action[2] ?? '', /actionlint or shellcheck is MISSING: install them/);
  if (shell[0] !== process.execPath) assert.deepEqual(shell.slice(1), ['-x', '-s', 'sh', '-P', 'SCRIPTDIR']);
  else assert.match(shell[2] ?? '', /shellcheck is MISSING: install it/);
  const text = await check('--only', 'stack', '--no-cache');
  assert.match(text.stdout, /PASS run 1\/1: 1 steps \(0 cached\)/);
});

test('--fast refuses a file that never existed, and still takes one that was deleted', async (t) => {
  const repo = makeTmp(t, 'no-such-file');
  const git = (...args: string[]): void => {
    const argsWithId = ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', '-c', 'commit.gpgsign=false', ...args];
    assert.equal(spawnSync('git', argsWithId, { encoding: 'utf8' }).status, 0, args.join(' '));
  };
  const run = (...args: string[]) => check('--only-tests', '--fast', '--repo', repo, ...args);
  put(repo, { 'src/a.ts': '', 'src/a.test.ts': "import { test } from 'node:test'; test('a', () => {});" });
  assert.equal((await run('src/slip.ts')).status, 2, 'without git nobody can say that it was ever there');
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'base');
  const slip = await run('src/a.ts', 'src/slip.ts', 'src/other.ts');
  assert.equal(slip.status, 2);
  assert.equal(slip.stderr, 'siso-check: no such file: src/slip.ts, src/other.ts\n');
  assert.doesNotMatch(slip.stdout, /PASS/);
  git('rm', '-q', 'src/a.ts');
  assert.match((await run('src/a.ts')).stdout, /PASS tests/, 'deleted in the work tree');
  git('commit', '-qm', 'gone');
  assert.match((await run('src/a.ts')).stdout, /PASS tests/, 'deleted in an earlier commit');
});

test('--only-tests requires --fast and runs just existing siblings, including the empty set', async (t) => {
  const repo = makeTmp(t, 'only-tests');
  put(repo, { 'src/a.ts': '', 'src/a.test.ts': "import { test } from 'node:test'; test('a', () => {});", 'src/b.ts': '' });
  const run = (...args: string[]) => check('--only-tests', '--repo', repo, ...args);
  assert.equal((await run()).status, 2);
  const a = await run('--fast', '--out', join(repo, 'out.json'), 'src/a.ts');
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stdout, /PASS tests/);
  assert.doesNotMatch(a.stdout, /typecheck|oxlint|ast-grep/);
  assert.match((await run('--fast', 'src/b.ts')).stdout, /0 steps/);
  put(repo, { 'src/a.test.ts': "throw new Error('red sibling');" });
  const red = await run('--fast', 'src/a.ts'), json = await run('--fast', '--json', 'src/a.ts');
  assert.equal(red.status, 1);
  assert.match(red.stdout, /^FAIL tests .*\n {2}not ok 1 - src\/a\.test\.ts.*\n(?: {2}.*\n)*FAIL run 1\/1: 1 steps/, 'a red step says why, under its own line');
  assert.match(a.stdout, /^PASS tests .*\nPASS run 1\/1: 1 steps .*\n$/, 'a green step says no more than its line, also when --out writes the JSON');
  assert.match(readFileSync(join(repo, 'out.json'), 'utf8'), /"ok": true/);
  assert.deepEqual([json.status, (JSON.parse(json.stdout) as { ok: boolean }).ok], [1, false], '--json prints that and nothing else');
  const typo = await run('--fsat');
  assert.deepEqual([typo.status, typo.stdout], [2, '']);
  assert.match(typo.stderr, /^siso-check: Unknown option '--fsat'/);
});

test('runOnce caps concurrent heavy steps to floor(cores/2) without blocking light steps', async (t) => {
  const repo = makeTmp(t, 'heavy-cap');
  put(repo, { 'src/a.ts': 'export const a = 1;\n' });
  const slots = availableParallelism();
  const heavyCap = Math.max(1, Math.floor(slots / 2));
  const heavyNames = ['gold-suites', 'crater', 'oss-check (practice list)', 'gates', 'knip', 'knip-production', 'oxlint-typeaware', 'gitleaks']
    .slice(0, Math.min(8, heavyCap + 3));
  const stepList: Step[] = [...heavyNames, 'light-1', 'light-2'].map((name) => ({ name, cmd: [] }));
  let heavy = 0, most = 0;
  await runOnce(repo, stepList, false, played(async ({ name }) => {
    const weight = heavyNames.includes(name) ? 1 : 0;
    heavy += weight;
    most = Math.max(most, heavy);
    for (let i = 0; i < 5; i++) await turn(); // every slot has begun what it may by then
    heavy -= weight;
  }));
  assert.equal(most, Math.min(heavyCap, heavyNames.length), 'as many heavy steps at once as the cap allows, and no more');
});

test('no slot waits for a heavy step while a light one could run, the longest are begun first, and every step runs once', async (t) => {
  const repo = makeTmp(t, 'slots'), slots = availableParallelism(), lights = ['light1', 'light2', 'light3'];
  // A heavy step ends once every light one has run: with a slot parked behind the cap, on a full house, none ever would.
  const names = [...lights, 'crater', 'oss-check (practice list)', 'gates', 'knip', 'knip-production', 'oxlint-typeaware', 'gitleaks', 'gold-suites',
    'old-bugs'];
  const list = names.map((name): Step => ({ name, cmd: [] })), begun: string[] = [], late: string[] = [];
  const { results } = await runOnce(repo, list, false, played(async ({ name }) => {
    begun.push(name);
    if (!list.slice(3, 11).some((s) => s.name === name) || slots < 2) return;
    let left = 1000;
    while (!lights.every((l) => begun.includes(l)) && --left > 0) await turn();
    if (left === 0) late.push(name);
  }));
  assert.deepEqual(late, [], 'a heavy step waited for a light one that could have run');
  assert.deepEqual(results.map((r) => [r.name, r.exit]), names.map((n) => [n, 0]));
  assert.deepEqual(begun.toSorted(), names.toSorted(), 'each once');
  assert.deepEqual(startOrder(list).slice(0, 2).map((s) => s.name), ['gold-suites', 'old-bugs']);
});

test('cli: --help lists --cert and each preset flag dispatches its own step list', async () => {
  const help = await check('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--cert/);
  const checks: readonly [string, readonly Step[]][] = [
    ['--inner', innerSteps(KIT_ROOT)],
    ['--push', pushSteps(KIT_ROOT)],
    ['--ci', ciSteps(KIT_ROOT)],
    ['--cert', certSteps(KIT_ROOT)],
    ['--pr', prSteps(KIT_ROOT)],
    ['--full', allSteps(KIT_ROOT)],
  ];
  for (const [flag, expected] of checks) {
    const r = await check(flag, '--only', 'nope');
    assert.equal(r.status, 2, flag);
    assert.ok(r.stderr.includes(`known: ${expected.map((s) => s.name).join(', ')}`), `${flag}: ${r.stderr}`);
  }
});

test('heavy retains both typecheck failure signals across the intervening build and the cold matrices stay independent', () => {
  const workflow = readFileSync(join(KIT_ROOT, '.github/workflows/verify.yml'), 'utf8');
  const job = (name: string): string => workflow.split('\n  ' + name + ':\n')[1]?.split(/\n  [\w-]+:\n/)[0] ?? '';
  assert.match(job('heavy'), /- run: npm run typecheck\n[\s\S]*npm run foundation[\s\S]*- run: npm run verify:ci/);
  assert.equal(ciSteps(KIT_ROOT).filter(s => s.name === 'typecheck').length, 1);
  const s16 = '1/16, 2/16, 3/16, 4/16, 5/16, 6/16, 7/16, 8/16, 9/16, 10/16, 11/16, 12/16, 13/16, 14/16, 15/16, 16/16';
  assert.match(job('tests'), new RegExp(`shard: \\[${s16.replaceAll('/', '\\/')}\\][\\s\\S]*npm run test:cold`));
  assert.match(job('certify-pass-k'), /run: \[1, 2, 3\][\s\S]*shard: \[1\/8, 2\/8, 3\/8, 4\/8, 5\/8, 6\/8, 7\/8, 8\/8\]/);
  for (const name of ['tests', 'certify-pass-k']) // siso-oss-check never caches a shallow copy, so its native test goes red on one
    assert.match(job(name), /fetch-depth: 0\b/, `${name} runs the cold suite, which needs the whole history`);
  assert.match(job('tree-list'), /siso-tree-tests\.ts --all/);
  assert.match(job('tree-tests'), /event=push&branch=main&head_sha=\$base&status=success/);
  assert.doesNotMatch(job('tree-tests'), /SIGNING_KEY|secrets\.|--publish-base|actions: write/);
});

test('live-types routing: --fast and --inner use resident daemon when cached; --ci, --cert, --push, --pr and --full keep raw tools', (t) => {
  const repo = makeTmp(t, 'live-route'), cache = join(repo, 'cache'), machine = `${process.platform}-${process.arch}`;
  const hash = 'a'.repeat(64);
  put(repo, {
    'node_modules/.bin/tsgo': '', 'node_modules/.bin/tsc-rs': '', 'node_modules/.bin/oxlint': '', 'node_modules/.bin/ast-grep': '',
    'packages/lint/live-types/bin/live-types-fast.sh': '#!/bin/sh\n',
    'packages/lint/live-types/pin.json': { release: 'test', source: 'b'.repeat(64), binaries: { [machine]: hash } },
    'bin/siso-types.ts': '', 'src/a.ts': 'export const a = 1;\n',
  });
  const liveEnv: NodeJS.ProcessEnv = { XDG_CACHE_HOME: cache, SISO_LIVE: '1' };
  assert.equal(liveTypesReady(repo, liveEnv), false, 'absent cached binary disables live-types');
  assert.equal(fastSteps(repo, ['src/a.ts'], liveEnv).find((s) => s.name === 'typecheck')?.cmd[0], join(repo, 'node_modules/.bin/tsc-rs'));

  const binPath = join(cache, 'live-types', hash, 'live-types');
  mkdirSync(dirname(binPath), { recursive: true });
  writeFileSync(binPath, '#!/bin/sh\n');
  assert.equal(liveTypesReady(repo, liveEnv), true);
  assert.equal(liveTypesReady(repo, { XDG_CACHE_HOME: cache, NODE_TEST_CONTEXT: 'child' }), false);
  assert.equal(liveTypesReady(repo, { XDG_CACHE_HOME: cache, SISO_LIVE_OFF: '1' }), false);

  const fast = fastSteps(repo, ['src/a.ts'], liveEnv);
  assert.deepEqual(fast.find((s) => s.name === 'typecheck')?.cmd, ['sh', join(repo, 'packages/lint/live-types/bin/live-types-fast.sh'), '-p', 'tsconfig.json']);
  assert.deepEqual(fast.find((s) => s.name === 'oxlint')?.cmd, [
    process.execPath, join(repo, 'bin/siso-types.ts'), 'oxlint', '-c', 'packages/lint/oxlint.json', '--format', 'unix',
    '--ignore-pattern', '**/fixtures/**', 'src/a.ts',
  ]);
  assert.deepEqual(fast.find((s) => s.name === 'ast-grep-scan')?.cmd, [
    process.execPath, join(repo, 'bin/siso-types.ts'), 'lint', '--config', 'sgconfig.yml', '--error', '--ignore', 'fixtures', 'src/a.ts',
  ]);

  const inner = innerSteps(repo, liveEnv);
  assert.equal(inner.find((s) => s.name === 'typecheck')?.cmd[1], join(repo, 'packages/lint/live-types/bin/live-types-fast.sh'));
  assert.equal(inner.find((s) => s.name === 'oxlint')?.cmd[1], join(repo, 'bin/siso-types.ts'));
  assert.equal(inner.find((s) => s.name === 'ast-grep-scan')?.cmd[1], join(repo, 'bin/siso-types.ts'));
  assert.ok(inner.find((s) => s.name === 'oxlint')?.cmd.includes('src'));

  // --ci, --cert, --push, --pr, and --full MUST bypass live-types and use raw tools.
  const rawTsc = join(repo, 'node_modules/.bin/tsgo');
  const rawOx = join(repo, 'node_modules/.bin/oxlint');
  const rawSg = join(repo, 'node_modules/.bin/ast-grep');
  for (const list of [ciSteps(repo), certSteps(repo), pushSteps(repo), allSteps(repo)]) {
    assert.equal(list.find((s) => s.name === 'typecheck')?.cmd[0], rawTsc);
    assert.equal(list.find((s) => s.name === 'oxlint')?.cmd[0], rawOx);
    assert.equal(list.find((s) => s.name === 'ast-grep-scan')?.cmd[0], rawSg);
  }
  assert.ok(!prSteps(repo).some((s) => s.cmd.some((a) => a.includes('live-types') || a.includes('siso-types'))));

  // Root-level code file causes liveScanDirs to return null so --inner falls back to raw linters.
  put(repo, { 'top.ts': 'export {};\n' });
  assert.equal(liveScanDirs(repo), null);
  assert.equal(quickOxlint(repo, { name: 'oxlint', cmd: [rawOx] }, null, liveEnv).cmd[0], rawOx);
  assert.equal(quickAstGrep(repo, { name: 'ast-grep-scan', cmd: [rawSg] }, null, liveEnv).cmd[0], rawSg);
  assert.equal(innerSteps(repo, liveEnv).find((s) => s.name === 'oxlint')?.cmd[0], rawOx);
  assert.equal(innerSteps(repo, liveEnv).find((s) => s.name === 'ast-grep-scan')?.cmd[0], rawSg);
});

test('live-types --fast: planted errors fail loudly, runtime daemon failure falls back to raw tools, and absent binary uses raw tools', (t) => {
  const box = makeTmp(t, 'live-fast-e2e'), repo = join(box, 'repo'), cache = join(box, 'cache'), emptyCache = join(box, 'empty-cache');
  const builds = join(box, 'builds'), logFile = join(box, 'daemon.log'), downFlag = join(box, 'daemon-down');
  const machine = `${process.platform}-${process.arch}`;
  for (const rel of ['bin/siso-types.ts', 'package.json', 'packages/contract', 'packages/lint/live-types', 'packages/compiler']) {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    cpSync(join(KIT_ROOT, rel), join(repo, rel), { recursive: true });
  }
  symlinkSync(join(KIT_ROOT, 'node_modules'), join(repo, 'node_modules'));
  const rule = "id: no-empty-catch\nlanguage: typescript\nseverity: error\nmessage: empty catch\nrule:\n  pattern: 'try { $$$A } catch {}'\n";
  put(repo, {
    'tsconfig.json': { compilerOptions: { strict: true, noEmit: true, types: [] }, include: ['src/**/*.ts'] },
    'packages/lint/oxlint.json': { rules: { 'no-debugger': 'error' } },
    'sgconfig.yml': 'ruleDirs:\n  - rules\n',
    'rules/no-empty-catch.yml': rule,
    'src/ok.ts': 'export const ok: number = 1;\n',
    'src/bad.ts': "export const bad: number = 'oops';\ndebugger;\ntry { void bad; } catch {}\n",
  });
  const stub = [
    '#!/bin/sh',
    `echo "$*" >> '${logFile}'`,
    `if [ -f '${downFlag}' ]; then echo "live-types: daemon unavailable" >&2; exit 75; fi`,
    'ok="1 files, state 0123456789abcdef0123456789abcdef"',
    'case "$1" in',
    '  check)',
    '    if grep -q "oops" src/bad.ts 2>/dev/null; then',
    `      echo "src/bad.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'."`,
    '      exit 2',
    '    fi',
    '    exit 0 ;;',
    '  oxlint)',
    '    echo "$ok"',
    '    case "$*" in *src/bad.ts*)',
    `      echo '{"message":"no debugger","code":"eslint(no-debugger)","severity":"error","filename":"src/bad.ts","labels":[{"span":{"line":2,"column":1}}]}'`,
    '    ;; esac',
    '    exit 0 ;;',
    '  lint)',
    '    if grep -q "catch {}" src/bad.ts 2>/dev/null; then echo src/bad.ts; exit 2; fi',
    '    echo "$ok"; exit 0 ;;',
    'esac',
  ].join('\n');
  mkdirSync(builds, { recursive: true });
  mkdirSync(emptyCache, { recursive: true });
  writeFileSync(join(builds, `live-types-${machine}`), `${stub}\n`);
  const pinRun = spawnSync(process.execPath, [join(repo, 'bin/siso-types.ts'), 'pin', 'live-types-test', builds], { cwd: repo, encoding: 'utf8' });
  assert.equal(pinRun.status, 0, pinRun.stderr);
  const pinJson = JSON.parse(readFileSync(join(repo, 'packages/lint/live-types/pin.json'), 'utf8')) as { binaries: Record<string, string> };
  const sum = pinJson.binaries[machine] ?? '';
  assert.match(sum, /^[0-9a-f]{64}$/);
  const cachedBin = join(cache, 'live-types', sum, 'live-types');
  mkdirSync(dirname(cachedBin), { recursive: true });
  writeFileSync(cachedBin, `${stub}\n`);
  chmodSync(cachedBin, 0o755);

  const runFast = (xdg: string, file: string): Ran => {
    const env: NodeJS.ProcessEnv = { ...process.env, TZ: 'UTC', XDG_CACHE_HOME: xdg, SISO_LIVE: '1', SISO_COMPACT: '0' };
    delete env['NODE_TEST_CONTEXT'];
    delete env['SISO_LIVE_OFF'];
    const r = spawnSync(process.execPath, [join(KIT_ROOT, 'bin/siso-check.ts'), '--repo', repo, '--fast', '--only', 'typecheck,oxlint,ast-grep-scan', file],
      { cwd: repo, encoding: 'utf8', env });
    return { status: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
  };

  // 1. Planted errors via warm daemon MUST fail loudly on all 3 walls and NEVER silently pass.
  const red = runFast(cache, 'src/bad.ts');
  assert.equal(red.status, 1, red.stdout + red.stderr);
  assert.match(red.stdout, /FAIL typecheck/);
  assert.match(red.stdout, /FAIL oxlint/);
  assert.match(red.stdout, /FAIL ast-grep-scan/);
  assert.match(red.stdout, /TS2322/);
  assert.match(red.stdout, /no-debugger/);
  assert.match(red.stdout, /no-empty-catch/);
  const logAfterRed = readFileSync(logFile, 'utf8');
  assert.match(logAfterRed, /^check /m);
  assert.match(logAfterRed, /^oxlint /m);
  assert.match(logAfterRed, /^lint /m);

  // 2. Runtime daemon failure (exit 75) MUST fail closed and fall back to raw tools, still catching all 3 planted errors.
  writeFileSync(downFlag, '1');
  const fallback = runFast(cache, 'src/bad.ts');
  assert.equal(fallback.status, 1, fallback.stdout + fallback.stderr);
  assert.match(fallback.stdout, /FAIL typecheck/);
  assert.match(fallback.stdout, /FAIL oxlint/);
  assert.match(fallback.stdout, /FAIL ast-grep-scan/);
  assert.match(fallback.stdout, /live-types is not used: daemon unavailable/);
  assert.match(fallback.stdout, /TS2322/);
  assert.match(fallback.stdout, /no-debugger/);
  assert.match(fallback.stdout, /no-empty-catch/);

  // 3. Absent daemon binary MUST bypass daemon immediately and fall back cleanly to raw tools.
  writeFileSync(logFile, '');
  const coldBad = runFast(emptyCache, 'src/bad.ts');
  assert.equal(coldBad.status, 1, coldBad.stdout + coldBad.stderr);
  assert.match(coldBad.stdout, /FAIL typecheck/);
  assert.match(coldBad.stdout, /FAIL oxlint/);
  assert.match(coldBad.stdout, /FAIL ast-grep-scan/);
  assert.equal(readFileSync(logFile, 'utf8'), '', 'absent binary never touches daemon');

  // 4. Clean tree passes via warm daemon (and without planted errors).
  writeFileSync(join(repo, 'src/bad.ts'), 'export const fixed: number = 1;\n');
  rmSync(downFlag, { force: true });
  const green = runFast(cache, 'src/ok.ts');
  assert.equal(green.status, 0, green.stdout + green.stderr);
  assert.match(green.stdout, /PASS typecheck/);
  assert.match(green.stdout, /PASS oxlint/);
  assert.match(green.stdout, /PASS ast-grep-scan/);
  assert.match(readFileSync(logFile, 'utf8'), /^check /m);
});
