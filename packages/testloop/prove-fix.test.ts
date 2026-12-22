import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { classifyRun, proveFix, tapNames, verdict, type Outcome, type Side } from './prove-fix.ts';

const side = (outcome: Outcome): Side => ({ ref: 'r', sha: '0'.repeat(40), outcome, detail: '', failed: [], passed: [] });

describe('verdict', () => {
  test('only an assertion on base and a pass on head prove a fix', () => {
    assert.deepEqual(verdict(side('assertion'), side('pass')).exit, 0);
    assert.equal(verdict(side('pass'), side('pass')).exit, 1);
    assert.equal(verdict(side('assertion'), side('assertion')).exit, 1);
    for (const broken of ['crash', 'timeout', 'missing', 'empty'] as const) {
      const v = verdict(side(broken), side('pass'));
      assert.equal(v.proven, false, broken);
      assert.equal(v.exit, 2, broken);
      assert.match(v.why, /never "failed on base"/);
    }
  });
});

test('tapNames reads every depth, and a skipped or todo test neither passed nor failed', () => {
  const out = ['# Subtest: suite', '    ok 1 - ran', '    ok 2 - later # SKIP', '    not ok 3 - someday # TODO',
    '    not ok 4 - broke \\# 2', 'not ok 1 - suite'].join('\n');
  assert.deepEqual(tapNames(out), { failed: ['broke \\# 2', 'suite'], passed: ['ran'] });
});

describe('classifyRun', () => {
  const tapFail = (field: string): string => `TAP version 13\nnot ok 1 - t\n  ---\n  ${field}\n  ...\n# tests 1\n# pass 0\n`;
  test('a TAP assertion is an assertion; a missing module or a non-assertion error is a crash', () => {
    assert.equal(classifyRun({ status: 1, timedOut: false, out: tapFail("code: 'ERR_ASSERTION'") }, true), 'assertion');
    assert.equal(classifyRun({ status: 1, timedOut: false, out: tapFail("code: 'ERR_MODULE_NOT_FOUND'") }, true), 'crash');
    assert.equal(classifyRun({ status: 1, timedOut: false, out: tapFail("name: 'TypeError'") }, true), 'crash');
  });
  test('a cut-off run is a timeout and a green run with no tests is empty', () => {
    assert.equal(classifyRun({ status: null, timedOut: true, out: tapFail("code: 'ERR_ASSERTION'") }, true), 'timeout');
    assert.equal(classifyRun({ status: 0, timedOut: false, out: 'TAP version 13\n# tests 0\n# pass 0\n' }, true), 'empty');
    assert.equal(classifyRun({ status: 0, timedOut: false, out: 'TAP version 13\n# tests 2\n# pass 2\n' }, true), 'pass');
  });
  test('a plain command fails on an assertion only when no file or module was missing', () => {
    assert.equal(classifyRun({ status: 1, timedOut: false, out: 'AssertionError [ERR_ASSERTION]: 1 == 2' }, false), 'assertion');
    assert.equal(classifyRun({ status: 1, timedOut: false, out: 'Error: ENOENT: no such file\nAssertionError' }, false), 'crash');
    assert.equal(classifyRun({ status: 0, timedOut: false, out: '' }, false), 'pass');
  });
});

describe('proveFix on real commits', () => {
  const root = mkdtempSync(join(tmpdir(), 'prove-fix-test-'));
  after(() => rmSync(root, { recursive: true, force: true }));
  let n = 0;
  const git = (repo: string, ...args: string[]): string => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  /** A repo whose base commit holds `base` files and whose head commit adds `head` files on top. Returns its path. */
  const repo = (base: Record<string, string>, head: Record<string, string>): string => {
    const dir = join(root, `r${String(n++)}`);
    mkdirSync(dir);
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@example.invalid');
    git(dir, 'config', 'user.name', 't');
    for (const files of [base, head]) {
      for (const [path, body] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), body);
      }
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'c', '--allow-empty');
    }
    return dir;
  };
  const SUM_TEST = "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { sum } from './sum.ts';\n"
    + "test('sum', () => { assert.equal(sum(2, 3), 5); });\n";
  const BUGGY = 'export const sum = (a: number, b: number): number => a - b;\n';
  const FIXED = 'export const sum = (a: number, b: number): number => a + b;\n';
  const spec = { tests: ['sum.test.ts'], cmd: [], timeoutMs: 30_000 };

  test('a regression test added with the fix fails on base on an assertion and passes on head: proven', async () => {
    const dir = repo({ 'sum.ts': BUGGY }, { 'sum.ts': FIXED, 'sum.test.ts': SUM_TEST });
    const p = await proveFix(dir, 'HEAD~1', 'HEAD', spec);
    assert.equal(p.base.outcome, 'assertion', p.base.detail);
    assert.equal(p.head.outcome, 'pass', p.head.detail);
    assert.equal(p.exit, 0);
    assert.equal(git(dir, 'worktree', 'list').split('\n').length, 1, 'throwaway worktrees are removed');
  });

  test('a test that already passes on base proves nothing', async () => {
    const dir = repo({ 'sum.ts': FIXED }, { 'sum.test.ts': SUM_TEST });
    const p = await proveFix(dir, 'HEAD~1', 'HEAD', spec);
    assert.deepEqual([p.base.outcome, p.exit, p.proven], ['pass', 1, false]);
  });

  const OPEN = "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { fixed, sum } from './sum.ts';\n";
  const CHECK = 'assert.equal(sum(2, 3), 5);';
  for (const [name, body] of [
    ['skipped', `test('sum', { skip: fixed }, () => { ${CHECK} });`],
    ['skipped from inside', `test('sum', (t) => { if (fixed) { t.skip(); return; } ${CHECK} });`],
    ['todo', `test('sum', { todo: fixed }, () => { ${CHECK} });`],
    ['skipped beside a test that passes', `test('other', () => {});\ntest('sum', { skip: fixed }, () => { ${CHECK} });`],
    ['gone', `test('other', () => {});\nif (!fixed) test('sum', () => { ${CHECK} });`],
  ] as const) {
    test(`planted: the bug is still there and its test is ${name} on head, so nothing is proven`, async () => {
      const dir = repo({ 'sum.ts': `export const fixed = false;\n${BUGGY}` },
        { 'sum.ts': `export const fixed = true;\n${BUGGY}`, 'sum.test.ts': `${OPEN}${body}\n` });
      const p = await proveFix(dir, 'HEAD~1', 'HEAD', spec);
      assert.deepEqual([p.base.outcome, p.proven], ['assertion', false], p.why);
    });
  }

  test('planted: base cannot even import the module, so it is not proven, never "failed on base"', async () => {
    const dir = repo({ 'other.ts': 'export {};\n' }, { 'sum.ts': FIXED, 'sum.test.ts': SUM_TEST });
    const p = await proveFix(dir, 'HEAD~1', 'HEAD', spec);
    assert.equal(p.base.outcome, 'crash', p.base.detail);
    assert.deepEqual([p.exit, p.proven], [2, false]);
  });

  test('planted: a test file that is not in head is missing, not a failure', async () => {
    const dir = repo({ 'sum.ts': BUGGY }, { 'sum.ts': FIXED });
    const p = await proveFix(dir, 'HEAD~1', 'HEAD', spec);
    assert.deepEqual([p.base.outcome, p.exit], ['missing', 2]);
  });

  test('planted: base hangs, the run is cut off and reported as a timeout, and its process group is gone', async () => {
    const pidFile = join(root, 'hang.pid');
    const HANG = `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n`
      + 'export const sum = (a: number, b: number): number => { for (;;) { if (a !== a) return b; } };\n';
    const dir = repo({ 'sum.ts': HANG }, { 'sum.ts': FIXED, 'sum.test.ts': SUM_TEST });
    const p = await proveFix(dir, 'HEAD~1', 'HEAD', { ...spec, timeoutMs: 3000 });
    assert.equal(p.base.outcome, 'timeout');
    assert.deepEqual([p.exit, p.proven], [2, false]);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the hung test process is killed with its group');
  });

  test('a plain command works too: it fails on base on an assertion and passes on head', async () => {
    const check = "import assert from 'node:assert/strict';\nimport { sum } from './sum.ts';\nassert.equal(sum(2, 3), 5);\n";
    const dir = repo({ 'sum.ts': BUGGY, 'check.ts': check }, { 'sum.ts': FIXED });
    const p = await proveFix(dir, 'HEAD~1', 'HEAD', { tests: [], cmd: [process.execPath, 'check.ts'], timeoutMs: 30_000 });
    assert.deepEqual([p.base.outcome, p.head.outcome, p.exit], ['assertion', 'pass', 0]);
  });

  test('the same commit on both sides is refused', async () => {
    const dir = repo({ 'sum.ts': FIXED }, {});
    await assert.rejects(proveFix(dir, 'HEAD', 'HEAD', spec), /same commit/);
  });
});
