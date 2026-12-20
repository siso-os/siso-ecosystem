import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { judgeGuardRun, parseTapSummary, runScarGuardTests, SCAR_GUARD_ENV } from './index.ts';
import type { TapSummary } from './index.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = join(REPO_ROOT, 'packages/vaccines/bin/siso-scar-guards.ts');
const GUARDS: Readonly<Record<string, string>> = {
  'guards/pass.test.ts': "import test from 'node:test';\ntest('holds', () => {});\n",
  'guards/fail.test.ts': "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('breaks', () => { assert.equal(1, 2); });\n",
  'guards/skipped.test.ts': "import test from 'node:test';\ntest('passes', () => {});\ntest('never runs', { skip: 'planted' }, () => {});\n",
  'guards/todo.test.ts': "import test from 'node:test';\ntest('later', { todo: 'planted' }, () => {});\n",
  'guards/empty.test.ts': "export const nothing = 0;\n",
  'guards/crash.test.ts': "throw new Error('planted crash');\n",
  'guards/plain.ts': 'export const plain = 1;\n',
};

/** A throwaway repo whose SCARS.json maps each scar id to the guard file it names. */
function fixtureRepo(t: { after: (fn: () => void) => void }, scars: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), 'siso-scar-guards-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'guards'), { recursive: true });
  for (const [rel, body] of Object.entries(GUARDS)) writeFileSync(join(dir, rel), body);
  writeFileSync(join(dir, 'SCARS.json'), JSON.stringify({
    schema: 'siso.scars/1',
    scars: Object.entries(scars).map(([id, machineGuard]) => ({ id, title: `planted ${id}`, machineGuard })),
  }));
  return dir;
}

const summary = (o: Partial<TapSummary>): TapSummary => ({ tests: 1, pass: 1, fail: 0, skipped: 0, todo: 0, cancelled: 0, ...o });

test('parseTapSummary reads the last summary block and leaves absent fields null', () => {
  const s = parseTapSummary('# tests 9\n# pass 9\n...\n# tests 3\n# pass 2\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n');
  assert.deepEqual(s, { tests: 3, pass: 2, fail: 1, skipped: 0, todo: 0, cancelled: 0 });
  assert.deepEqual(parseTapSummary('not ok 1 - crashed\n'), { tests: null, pass: null, fail: null, skipped: null, todo: null, cancelled: null });
  assert.equal(parseTapSummary('  # tests 4\n').tests, null, 'an indented subtest line is not the summary');
});

test('judgeGuardRun passes only an all-green run with >= 1 test and exit 0', () => {
  assert.deepEqual(judgeGuardRun(0, summary({ tests: 2, pass: 2 })), { ok: true, detail: 'pass 2 of 2' });
  assert.deepEqual(judgeGuardRun(1, summary({ tests: null, pass: null })), { ok: false, detail: 'no TAP summary (exit 1): the guard crashed or never ran' });
  assert.equal(judgeGuardRun(0, summary({ pass: null })).ok, false);
  assert.deepEqual(judgeGuardRun(0, summary({ tests: 0, pass: 0 })), { ok: false, detail: 'registered 0 tests: an empty guard proves nothing' });
  assert.deepEqual(judgeGuardRun(1, summary({ tests: 2, pass: 1, fail: 1 })), { ok: false, detail: 'fail 1 of 2' });
  assert.deepEqual(judgeGuardRun(0, summary({ tests: 2, pass: 1, skipped: 1 })), { ok: false, detail: 'skipped 1 of 2' });
  assert.deepEqual(judgeGuardRun(0, summary({ tests: 1, pass: 0, todo: 1 })), { ok: false, detail: 'todo 1 of 1' });
  assert.deepEqual(judgeGuardRun(1, summary({ tests: 3, pass: 1, cancelled: 1, fail: 1 })), { ok: false, detail: 'fail 1, cancelled 1 of 3' });
  assert.deepEqual(judgeGuardRun(0, summary({ tests: 2, pass: 1 })), { ok: false, detail: 'pass 1 of 2' });
  assert.deepEqual(judgeGuardRun(1, summary({ tests: 1, pass: 1 })), { ok: false, detail: 'exit 1 with 1 passing' });
  assert.equal(judgeGuardRun(0, summary({ fail: null, skipped: null, todo: null, cancelled: null })).ok, true);
});

test('planted defects: a failing, skipped, todo, empty, crashing or missing .test.ts guard fails closed', (t) => {
  const repo = fixtureRepo(t, {
    'SCAR-F': 'guards/fail.test.ts', 'SCAR-S': 'guards/skipped.test.ts', 'SCAR-T': 'guards/todo.test.ts',
    'SCAR-E': 'guards/empty.test.ts', 'SCAR-C': 'guards/crash.test.ts', 'SCAR-M': 'guards/missing.test.ts',
    'SCAR-P': 'guards/pass.test.ts', 'SCAR-X': 'guards/plain.ts',
  });
  const r = runScarGuardTests(repo);
  assert.equal(r.schema, 'siso.scar-guards/1');
  assert.equal(r.ok, false);
  assert.equal(r.guards, 7, 'the non-test machineGuard is the presence vaccine\'s, not run here');
  const row = (g: string): { ok: boolean; detail: string } => {
    const found = r.rows.find((x) => x.guard === `guards/${g}`);
    assert.ok(found, `no row for ${g}`);
    return found;
  };
  assert.deepEqual([row('fail.test.ts').ok, row('fail.test.ts').detail], [false, 'fail 1 of 1']);
  assert.deepEqual([row('skipped.test.ts').ok, row('skipped.test.ts').detail], [false, 'skipped 1 of 2']);
  assert.deepEqual([row('todo.test.ts').ok, row('todo.test.ts').detail], [false, 'todo 1 of 1']);
  assert.deepEqual([row('empty.test.ts').ok, row('empty.test.ts').detail], [false, 'no TAP summary (exit 0): the guard crashed or never ran']);
  assert.deepEqual([row('crash.test.ts').ok, row('crash.test.ts').detail], [false, 'no TAP summary (exit 1): the guard crashed or never ran']);
  assert.deepEqual([row('missing.test.ts').ok, row('missing.test.ts').detail], [false, 'missing guard file']);
  assert.deepEqual([row('pass.test.ts').ok, row('pass.test.ts').detail], [true, 'pass 1 of 1']);
  assert.equal(r.executed, 4, 'pass, fail, skipped and todo each reported tests; empty, crash and missing did not');
});

test('a skipped guard alone fails closed even though its run exits 0', (t) => {
  const r = runScarGuardTests(fixtureRepo(t, { 'SCAR-S': 'guards/skipped.test.ts' }));
  assert.equal(r.rows[0]?.exit, 0);
  assert.equal(r.ok, false);
  assert.equal(r.executed, 1);
});

test('a passing guard named by two scars runs once and passes with executed >= 1', (t) => {
  const r = runScarGuardTests(fixtureRepo(t, { 'SCAR-A': 'guards/pass.test.ts', 'SCAR-B': 'guards/pass.test.ts', 'SCAR-X': 'guards/plain.ts' }));
  assert.equal(r.ok, true, JSON.stringify(r.rows));
  assert.equal(r.guards, 1);
  assert.ok(r.executed >= 1);
  assert.deepEqual(r.rows[0]?.scars, ['SCAR-A', 'SCAR-B']);
  assert.deepEqual(r.rows[0]?.summary, { tests: 1, pass: 1, fail: 0, skipped: 0, todo: 0, cancelled: 0 });
});

test('no .test.ts guard (or no SCARS.json) is nothing to execute, not a failure', (t) => {
  const plain = runScarGuardTests(fixtureRepo(t, { 'SCAR-X': 'guards/plain.ts' }));
  assert.deepEqual([plain.ok, plain.guards, plain.executed], [true, 0, 0]);
  const bare = mkdtempSync(join(tmpdir(), 'siso-scar-guards-bare-'));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  assert.deepEqual([runScarGuardTests(bare).ok, runScarGuardTests(bare).guards], [true, 0]);
});

test('a guard outside the repo or a re-entrant run is refused, never executed', (t) => {
  const escape = runScarGuardTests(fixtureRepo(t, { 'SCAR-U': '../outside.test.ts' }));
  assert.deepEqual([escape.ok, escape.rows[0]?.detail], [false, 'missing guard file']);
  const nested = runScarGuardTests(fixtureRepo(t, { 'SCAR-P': 'guards/pass.test.ts' }), { env: { ...process.env, [SCAR_GUARD_ENV]: '1' } });
  assert.deepEqual([nested.ok, nested.executed, nested.rows[0]?.detail], [false, 0, 'refused: a scar guard re-entered runScarGuardTests']);
});

test('a guard that outlives its budget fails closed', (t) => {
  const repo = fixtureRepo(t, { 'SCAR-P': 'guards/pass.test.ts' });
  const r = runScarGuardTests(repo, { timeoutMs: 1 });
  assert.equal(r.ok, false);
  assert.match(r.rows[0]?.detail ?? '', /^did not finish: /);
});

test('siso-scar-guards CLI: exit 0 on the live repo, 1 on a planted failure, 2 on usage', (t) => {
  const run = (args: readonly string[]): { status: number | null; stdout: string } =>
    spawnSync(process.execPath, [CLI, ...args], { cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, TZ: 'UTC' }, timeout: 120_000 });
  const live = run(['--repo', REPO_ROOT, '--json']);
  assert.equal(live.status, 0, live.stdout);
  const report: unknown = JSON.parse(live.stdout);
  assert.ok(typeof report === 'object' && report !== null && 'executed' in report && typeof report.executed === 'number' && report.executed >= 1);
  const bad = run(['--repo', fixtureRepo(t, { 'SCAR-F': 'guards/fail.test.ts', 'SCAR-P': 'guards/pass.test.ts' })]);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^FAIL guards\/fail\.test\.ts \(SCAR-F\): fail 1 of 1$/m);
  assert.match(bad.stdout, /^PASS guards\/pass\.test\.ts \(SCAR-P\): pass 1 of 1$/m);
  assert.match(bad.stdout, /^FAIL scar guards: 2\/2 executed$/m);
  assert.equal(run(['--bogus']).status, 2);
});
