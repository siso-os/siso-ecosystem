import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { judgeGuardRun, loadRepoVaccines, runRepoVaccines, runScarGuardTests, SCAR_GUARD_ENV } from './repo-vaccines.ts';
import type { GuardCounts, ScarGuardReport } from './repo-vaccines.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = join(REPO_ROOT, 'packages/vaccines/bin/siso-scar-guards.ts');
const HARNESS = join(REPO_ROOT, 'packages/vaccines/bin/scar-guard-harness.ts');
const PASS_GUARD = "import test from 'node:test';\ntest('holds', () => {});\n";
const GUARDS: Readonly<Record<string, string>> = {
  'guards/pass.test.ts': PASS_GUARD,
  'guards/fail.test.ts': "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('breaks', () => { assert.equal(1, 2); });\n",
  'guards/skipped.test.ts': "import test from 'node:test';\ntest('passes', () => {});\ntest('never runs', { skip: 'planted' }, () => {});\n",
  'guards/todo.test.ts': "import test from 'node:test';\ntest('later', { todo: 'planted' }, () => {});\n",
  'guards/empty.test.ts': 'export const nothing = 0;\n',
  'guards/crash.test.ts': "throw new Error('planted crash');\n",
  // Prints a TAP summary claiming a pass, and registers no test: only the runner's own events may count.
  'guards/fabricated.test.ts': "process.stdout.write('TAP version 13\\nok 1 - forged\\n1..1\\n# tests 1\\n# pass 1\\n# fail 0\\n');\n",
  'guards/nested.test.ts': "import test from 'node:test';\n"
    + "test('outer', async (t) => { await t.test('inner one', () => {}); await t.test('inner two', () => {}); });\n",
  'guards/plain.ts': 'export const plain = 1;\n',
};

function withRepos(check: (root: string, t: TestContext) => void | Promise<void>): (t: TestContext) => Promise<void> {
  return async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'siso-scar-guards-'));
    try { await check(root, t); } finally { rmSync(root, { recursive: true, force: true }); }
  };
}

/** A throwaway repo with the planted guards and a SCARS.json of the given entries (scar id -> guard, or a raw entry). */
function fixtureRepo(root: string, scars: Readonly<Record<string, string>> | readonly unknown[]): string {
  const dir = mkdtempSync(join(root, 'repo-'));
  mkdirSync(join(dir, 'guards'), { recursive: true });
  for (const [rel, body] of Object.entries(GUARDS)) writeFileSync(join(dir, rel), body);
  const list: readonly unknown[] = Array.isArray(scars)
    ? scars : Object.entries(scars).map(([id, machineGuard]) => ({ id, title: `planted ${id}`, machineGuard }));
  writeFileSync(join(dir, 'SCARS.json'), JSON.stringify({ schema: 'siso.scars/1', scars: list }));
  return dir;
}
function row(r: ScarGuardReport, guard: string): { ok: boolean; detail: string; counts: GuardCounts | null } {
  const found = r.rows.find((x) => x.guard === guard);
  assert.ok(found, `no row for ${guard}: ${JSON.stringify(r.rows)}`);
  return found;
}
const counts = (o: Partial<GuardCounts>): GuardCounts => ({ tests: 1, pass: 1, fail: 0, skipped: 0, todo: 0, cancelled: 0, fileFailed: false, ...o });

test('judgeGuardRun passes only an all-green verdict with >= 1 real test and harness exit 0', () => {
  assert.deepEqual(judgeGuardRun(0, counts({ tests: 2, pass: 2 })), { ok: true, detail: 'pass 2 of 2' });
  assert.deepEqual(judgeGuardRun(1, null), { ok: false, detail: 'no verdict (harness exit 1): the guard never ran to the end' });
  assert.deepEqual(judgeGuardRun(0, counts({ tests: 0, pass: 0, fileFailed: true })),
    { ok: false, detail: 'the guard file failed outside any test (0 registered)' });
  assert.deepEqual(judgeGuardRun(0, counts({ tests: 0, pass: 0 })), { ok: false, detail: 'registered 0 tests: an empty guard proves nothing' });
  assert.deepEqual(judgeGuardRun(0, counts({ tests: 2, pass: 1, fail: 1 })), { ok: false, detail: 'fail 1 of 2' });
  assert.deepEqual(judgeGuardRun(0, counts({ tests: 2, pass: 1, skipped: 1 })), { ok: false, detail: 'skipped 1 of 2' });
  assert.deepEqual(judgeGuardRun(0, counts({ tests: 1, pass: 0, todo: 1 })), { ok: false, detail: 'todo 1 of 1' });
  assert.deepEqual(judgeGuardRun(0, counts({ tests: 3, pass: 1, cancelled: 1, fail: 1 })), { ok: false, detail: 'fail 1, cancelled 1 of 3' });
  assert.deepEqual(judgeGuardRun(0, counts({ tests: 2, pass: 1 })), { ok: false, detail: 'pass 1 of 2' });
  assert.deepEqual(judgeGuardRun(1, counts({})), { ok: false, detail: 'harness exit 1 with 1 passing' });
});

test('planted defects: failing, skipped, todo, empty, crashing, fabricated-TAP and missing guards all fail closed', withRepos(async (root) => {
  const r = await runScarGuardTests(fixtureRepo(root, {
    'SCAR-F': 'guards/fail.test.ts', 'SCAR-S': 'guards/skipped.test.ts', 'SCAR-T': 'guards/todo.test.ts',
    'SCAR-E': 'guards/empty.test.ts', 'SCAR-C': 'guards/crash.test.ts', 'SCAR-A': 'guards/fabricated.test.ts',
    'SCAR-M': 'guards/missing.test.ts', 'SCAR-P': 'guards/pass.test.ts', 'SCAR-X': 'guards/plain.ts',
  }));
  assert.equal(r.schema, 'siso.scar-guards/1');
  assert.equal(r.ok, false);
  assert.equal(r.guards, 8, 'the non-test machineGuard is the presence vaccine\'s, not run here');
  assert.deepEqual([row(r, 'guards/fail.test.ts').ok, row(r, 'guards/fail.test.ts').detail], [false, 'fail 1 of 1']);
  assert.deepEqual([row(r, 'guards/skipped.test.ts').ok, row(r, 'guards/skipped.test.ts').detail], [false, 'skipped 1 of 2']);
  assert.deepEqual([row(r, 'guards/todo.test.ts').ok, row(r, 'guards/todo.test.ts').detail], [false, 'todo 1 of 1']);
  assert.deepEqual([row(r, 'guards/empty.test.ts').ok, row(r, 'guards/empty.test.ts').detail], [false, 'registered 0 tests: an empty guard proves nothing']);
  const crash = row(r, 'guards/crash.test.ts'), missing = row(r, 'guards/missing.test.ts');
  assert.deepEqual([crash.ok, crash.detail], [false, 'the guard file failed outside any test (0 registered)']);
  assert.deepEqual([missing.ok, missing.detail], [false, 'missing guard file, or it resolves outside the repo']);
  assert.deepEqual([row(r, 'guards/pass.test.ts').ok, row(r, 'guards/pass.test.ts').detail], [true, 'pass 1 of 1']);
  assert.equal(r.executed, 4, 'pass, fail, skipped and todo registered real tests; empty, crash, fabricated and missing did not');
}));

test('fabricated TAP on stdout registers 0 tests and fails closed', withRepos(async (root) => {
  const r = await runScarGuardTests(fixtureRepo(root, { 'SCAR-A': 'guards/fabricated.test.ts' }));
  assert.deepEqual([r.ok, r.executed], [false, 0]);
  assert.deepEqual(row(r, 'guards/fabricated.test.ts'), {
    guard: 'guards/fabricated.test.ts', scars: ['SCAR-A'], ok: false,
    counts: { tests: 0, pass: 0, fail: 0, skipped: 0, todo: 0, cancelled: 0, fileFailed: false },
    detail: 'registered 0 tests: an empty guard proves nothing',
  });
}));

test('a skipped guard alone fails closed even though no test failed', withRepos(async (root) => {
  const r = await runScarGuardTests(fixtureRepo(root, { 'SCAR-S': 'guards/skipped.test.ts' }));
  assert.deepEqual([r.ok, r.executed, row(r, 'guards/skipped.test.ts').counts?.fail], [false, 1, 0]);
}));

test('a passing guard named by two scars runs once and passes with executed >= 1; subtests count', withRepos(async (root) => {
  const r = await runScarGuardTests(fixtureRepo(root, {
    'SCAR-A': 'guards/pass.test.ts', 'SCAR-B': 'guards/pass.test.ts', 'SCAR-N': 'guards/nested.test.ts', 'SCAR-X': 'guards/plain.ts',
  }));
  assert.equal(r.ok, true, JSON.stringify(r.rows));
  assert.deepEqual([r.guards, r.executed], [2, 2]);
  assert.deepEqual(r.rows[0]?.scars, ['SCAR-A', 'SCAR-B']);
  assert.deepEqual(row(r, 'guards/pass.test.ts').counts, counts({}));
  assert.deepEqual(row(r, 'guards/nested.test.ts').counts, counts({ tests: 3, pass: 3 }));
}));

test('an in-repo symlink to a passing test outside the repo fails closed and never runs', withRepos(async (root) => {
  const outside = mkdtempSync(join(root, 'outside-'));
  writeFileSync(join(outside, 'pass.test.ts'), PASS_GUARD);
  const repo = fixtureRepo(root, { 'SCAR-L': 'guards/link.test.ts' });
  symlinkSync(join(outside, 'pass.test.ts'), join(repo, 'guards', 'link.test.ts'));
  const r = await runScarGuardTests(repo);
  assert.deepEqual([r.ok, r.executed, row(r, 'guards/link.test.ts').detail], [false, 0, 'missing guard file, or it resolves outside the repo']);
  // '/guards/pass.test.ts' would join onto the repo's passing guard: an absolute path is refused before it is joined.
  const escape = await runScarGuardTests(fixtureRepo(root, {
    'SCAR-U': '../outside.test.ts', 'SCAR-B': '/etc/passwd.test.ts', 'SCAR-A': '/guards/pass.test.ts',
  }));
  assert.equal(escape.ok, false);
  assert.ok(escape.rows.every((x) => x.detail === 'missing guard file, or it resolves outside the repo'));
}));

test('an in-repo symlink to an in-repo guard runs the resolved file', withRepos(async (root) => {
  const repo = fixtureRepo(root, { 'SCAR-L': 'guards/alias.test.ts' });
  symlinkSync(join(repo, 'guards', 'pass.test.ts'), join(repo, 'guards', 'alias.test.ts'));
  const r = await runScarGuardTests(repo);
  assert.deepEqual([r.ok, r.executed], [true, 1]);
}));

test('a malformed SCARS.json entry is a failure, never silently dropped', withRepos(async (root) => {
  const r = await runScarGuardTests(fixtureRepo(root, [
    { id: 'SCAR-F', machineGuard: 'guards/fail.test.ts' },
    { id: 'SCAR-P', title: 'ok', machineGuard: 'guards/pass.test.ts' },
    { title: 'no id', machineGuard: 7 },
    'not an object',
  ]));
  assert.equal(r.ok, false);
  assert.deepEqual(r.rows.filter((x) => x.guard === 'SCARS.json').map((x) => x.detail), [
    'malformed: scars[0] (SCAR-F) lacks title', 'malformed: scars[2] lacks id, machineGuard', 'malformed: scars[3] lacks id, title, machineGuard',
  ]);
  assert.deepEqual([row(r, 'guards/pass.test.ts').ok, r.executed], [true, 1]);
  const valid = loadRepoVaccines(fixtureRepo(root, [{ id: 'SCAR-P', title: 'ok', machineGuard: 'guards/pass.test.ts' }])).vaccines
    .find((v) => v.id === 'VAC-SCARS-ENTRIES-VALID');
  assert.deepEqual([valid?.scarOrigin, valid?.invariant], ['R-W4', 'every SCARS.json entry names a non-empty id, title and machineGuard']);
  const vac = runRepoVaccines(fixtureRepo(root, [{ id: 'SCAR-F', machineGuard: 'guards/fail.test.ts' }]));
  assert.ok(vac.rows.some((x) => x.id === 'VAC-SCARS-ENTRIES-VALID' && x.selfTestPassed && !x.targetPassed), JSON.stringify(vac.rows));
}));

test('an unreadable SCARS.json fails closed; a missing one or no .test.ts guard is nothing to execute', withRepos(async (root) => {
  const bad = fixtureRepo(root, {});
  writeFileSync(join(bad, 'SCARS.json'), '{ not json');
  assert.deepEqual((await runScarGuardTests(bad)).rows.map((x) => x.detail), ['malformed: SCARS.json is not valid JSON']);
  writeFileSync(join(bad, 'SCARS.json'), JSON.stringify({ schema: 'other', scars: [] }));
  assert.equal((await runScarGuardTests(bad)).ok, false);
  const plain = await runScarGuardTests(fixtureRepo(root, { 'SCAR-X': 'guards/plain.ts' }));
  assert.deepEqual([plain.ok, plain.guards, plain.executed], [true, 0, 0]);
  const bare = mkdtempSync(join(root, 'bare-'));
  assert.deepEqual([(await runScarGuardTests(bare)).ok, (await runScarGuardTests(bare)).guards], [true, 0]);
}));

test('re-entry is refused from the process env even when opts.env replaces it; "0" and "" do not trip it', withRepos(async (root, t) => {
  const repo = fixtureRepo(root, { 'SCAR-P': 'guards/pass.test.ts' });
  const refused = 'refused: a scar guard re-entered runScarGuardTests';
  assert.equal((await runScarGuardTests(repo, { env: { ...process.env, [SCAR_GUARD_ENV]: '1' } })).rows[0]?.detail, refused);
  const before = process.env[SCAR_GUARD_ENV];
  t.after(() => { if (before === undefined) delete process.env[SCAR_GUARD_ENV]; else process.env[SCAR_GUARD_ENV] = before; });
  process.env[SCAR_GUARD_ENV] = '1';
  const masked = await runScarGuardTests(repo, { env: { PATH: process.env['PATH'] ?? '' } });
  assert.deepEqual([masked.ok, masked.executed, masked.rows[0]?.detail], [false, 0, refused]);
  for (const v of ['0', '']) {
    process.env[SCAR_GUARD_ENV] = v;
    assert.equal((await runScarGuardTests(repo, { env: { ...process.env, [SCAR_GUARD_ENV]: v } })).ok, true, `"${v}" must not refuse`);
  }
}));

test('guards run side by side, and the report keeps the order of the ledger', withRepos(async (root) => {
  const names = ['guards/slowest.test.ts', 'guards/last.test.ts'], repo = fixtureRepo(root, { 'SCAR-1': names[0] ?? '', 'SCAR-2': names[1] ?? '' });
  // Each says it is here and waits for the other: one after the other, the first would wait out its budget.
  for (const [i, name] of names.entries()) {
    writeFileSync(join(repo, name), `import { existsSync, writeFileSync } from 'node:fs';\nimport test from 'node:test';\n`
      + `test('meets the other', async () => {\n`
      + `  writeFileSync('here-${String(i)}', '');\n  while (!existsSync('here-${String(1 - i)}')) await new Promise((done) => { setTimeout(done, 10); });\n`
      + `  await new Promise((done) => { setTimeout(done, ${String(300 * (1 - i))}); });\n});\n`);
  }
  const r = await runScarGuardTests(repo, { timeoutMs: 20_000 });
  assert.deepEqual([r.ok, r.rows.map((x) => x.guard)], [true, names], JSON.stringify(r.rows));
}));

test('a guard that outlives its budget fails closed', withRepos(async (root) => {
  const repo = fixtureRepo(root, {});
  const slow = "import test from 'node:test';\ntest('waits', () => new Promise((done) => { setTimeout(done, 60_000); }));\n";
  writeFileSync(join(repo, 'guards', 'slow.test.ts'), slow);
  const scars = [{ id: 'SCAR-W', title: 'slow', machineGuard: 'guards/slow.test.ts' }];
  writeFileSync(join(repo, 'SCARS.json'), JSON.stringify({ schema: 'siso.scars/1', scars }));
  const r = await runScarGuardTests(repo, { timeoutMs: 500 });
  assert.deepEqual([r.ok, r.executed], [false, 0], JSON.stringify(r.rows));
}));

test('siso-scar-guards CLI: exit 0 on the live repo, 1 on a planted failure, 2 on usage', withRepos((root) => {
  const run = (args: readonly string[], cli = CLI): { status: number | null; stdout: string; stderr: string } =>
    spawnSync(process.execPath, [cli, ...args], { cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, TZ: 'UTC' }, timeout: 120_000 });
  const live = run(['--repo', REPO_ROOT, '--json']);
  assert.equal(live.status, 0, live.stdout);
  const report: unknown = JSON.parse(live.stdout);
  assert.ok(typeof report === 'object' && report !== null && 'executed' in report && typeof report.executed === 'number' && report.executed >= 1);
  const bad = run(['--repo', fixtureRepo(root, { 'SCAR-F': 'guards/fail.test.ts', 'SCAR-P': 'guards/pass.test.ts' })]);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^FAIL guards\/fail\.test\.ts \(SCAR-F\): fail 1 of 1$/m);
  assert.match(bad.stdout, /^PASS guards\/pass\.test\.ts \(SCAR-P\): pass 1 of 1$/m);
  assert.match(bad.stdout, /^FAIL scar guards: 2\/2 executed$/m);
  const usage = run(['--bogus']);
  assert.deepEqual([usage.status, /^siso-scar-guards: .*--bogus.*\nusage: siso-scar-guards\.ts/.test(usage.stderr)], [2, true], usage.stderr);
  const harness = run([], HARNESS);
  assert.deepEqual([harness.status, harness.stderr], [2, 'usage: scar-guard-harness.ts <verdict.json> <guard file> <timeout ms>\n']);
}));

test('a passing test cannot hide suite hook failures, skipped or todo suites, or a runner error', withRepos(async (root) => {
  const fixtures: Record<string, string> = {
    skipped: "describe('skipped', { skip: true }, () => {});",
    pending: "describe('todo', { todo: 'pending' }, () => {});",
    runner: 'process.exitCode = 1;',
    green: "describe('green', () => { it('also holds', () => {}); });",
  };
  for (const hook of ['before', 'beforeEach', 'afterEach', 'after']) {
    fixtures[hook] = "describe('suite', () => { " + hook + "(() => { throw Error('hook failed'); }); it('holds', () => {}); });";
  }
  const paths = Object.fromEntries(Object.keys(fixtures).map((name) => [name, 'guards/' + name + '.test.ts']));
  const repo = fixtureRepo(root, paths);
  for (const [name, path] of Object.entries(paths)) {
    const imports = "import { describe, it, before, beforeEach, afterEach, after } from 'node:test';\n";
    const sibling = name === 'after' ? '' : "it('passes', () => {});\n";
    writeFileSync(join(repo, path), imports + sibling + fixtures[name]);
  }
  const report = await runScarGuardTests(repo);
  assert.equal(report.ok, false);
  assert.equal(report.executed, Object.keys(fixtures).length);
  for (const [name, path] of Object.entries(paths)) {
    const result = row(report, path);
    assert.equal(result.ok, name === 'green', name);
    if (['after', 'skipped', 'pending', 'runner'].includes(name)) {
      assert.deepEqual(result.counts, counts({ fileFailed: true }), name);
    }
  }
  assert.deepEqual(row(report, 'guards/green.test.ts').counts, counts({ tests: 2, pass: 2 }));
}));
