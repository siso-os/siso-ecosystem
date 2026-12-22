import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { classifyRun, proveFix, tapNames, verdict, type Outcome, type Side } from './prove-fix.ts';

const side = (outcome: Outcome): Side => ({ ref: 'r', sha: '0'.repeat(40), outcome, detail: '', failed: [], passed: [] });

describe('verdict', () => {
  test('only an assertion on base and a pass on head prove a fix', () => {
    const said = (base: Outcome, head: Outcome): unknown[] => { const v = verdict(side(base), side(head)); return [v.proven, v.exit, v.why]; };
    assert.deepEqual(said('assertion', 'pass'), [true, 0, 'fails on base on an assertion, passes on head']);
    assert.deepEqual(said('pass', 'pass'), [false, 1, 'not proven: the test passes on base, so it does not catch the bug']);
    assert.deepEqual(said('assertion', 'assertion'), [false, 1, 'not proven: the test fails on head, so the fix does not make it pass']);
    for (const [broken, how] of [['crash', 'crashed before any assertion'], ['timeout', 'timed out'],
      ['missing', 'has no such test'], ['empty', 'ran no test']] as const) {
      assert.deepEqual(said(broken, 'pass'), [false, 2, `not proven: base ${how}; a dead run is never "failed on base"`]);
      assert.deepEqual(said('assertion', broken), [false, 2, `not proven: head ${how}; a dead run is never "failed on base"`]);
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
  for (const [name, exit, body] of [
    ['skipped', 2, `test('sum', { skip: fixed }, () => { ${CHECK} });`],
    ['skipped from inside', 2, `test('sum', (t) => { if (fixed) { t.skip(); return; } ${CHECK} });`],
    ['todo', 2, `test('sum', { todo: fixed }, () => { ${CHECK} });`],
    ['skipped beside a test that passes', 1, `test('other', () => {});\ntest('sum', { skip: fixed }, () => { ${CHECK} });`],
    ['gone', 1, `test('other', () => {});\nif (!fixed) test('sum', () => { ${CHECK} });`],
  ] as const) {
    test(`planted: the bug is still there and its test is ${name} on head, so nothing is proven`, async () => {
      const dir = repo({ 'sum.ts': `export const fixed = false;\n${BUGGY}` },
        { 'sum.ts': `export const fixed = true;\n${BUGGY}`, 'sum.test.ts': `${OPEN}${body}\n` });
      const p = await proveFix(dir, 'HEAD~1', 'HEAD', spec);
      assert.deepEqual([p.base.outcome, p.proven, p.exit], ['assertion', false, exit], p.why);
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

  test('both sides see the installed packages, linked when they are ignored and as committed when they are not', async () => {
    const uses = "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { five } from 'five';\n"
      + "import { sum } from './sum.ts';\ntest('sum', () => { assert.equal(sum(2, 3), five); });\n";
    const five = { 'node_modules/five/index.js': 'export const five = 5;\n', 'node_modules/five/package.json': '{ "type": "module", "main": "index.js" }\n' };
    const committed = repo({ ...five, 'sum.ts': BUGGY }, { 'sum.ts': FIXED, 'sum.test.ts': uses });
    const ignored = repo({ '.gitignore': 'node_modules\n', ...five, 'sum.ts': BUGGY }, { 'sum.ts': FIXED, 'sum.test.ts': uses });
    for (const dir of [committed, ignored]) assert.equal((await proveFix(dir, 'HEAD~1', 'HEAD', spec)).why, 'fails on base on an assertion, passes on head');
  });

  test('the same commit on both sides is refused', async () => {
    const dir = repo({ 'sum.ts': FIXED }, {});
    await assert.rejects(proveFix(dir, 'HEAD', 'HEAD', spec), /same commit/);
  });

  describe('the command', { concurrency: true }, () => {
    const CLI = fileURLToPath(new URL('./prove-fix.ts', import.meta.url));
    const run = (...args: string[]): Promise<{ code: unknown; out: string; err: string }> => new Promise((done) => {
      execFile(process.execPath, [CLI, ...args], (e, out, err) => { done({ code: e === null ? 0 : e.code, out, err }); });
    });
    const check = "import assert from 'node:assert/strict';\nimport { sum } from './sum.ts';\nassert.equal(sum(2, 3), 5);\n";
    const good = repo({ 'sum.ts': BUGGY, 'check.ts': check },
      { 'sum.ts': FIXED, 'sum.test.ts': SUM_TEST });
    const crash = repo({ 'other.ts': 'export {};\n' }, { 'sum.ts': FIXED, 'sum.test.ts': SUM_TEST });

    test('says what each side did and exits 0 when the fix is proven', async () => {
      const r = await run('--base', 'HEAD~1', '--repo', good, '--test', 'sum.test.ts');
      assert.match(r.out, /^HEAD~1 [0-9a-f]{12}: assertion\nHEAD [0-9a-f]{12}: pass\nprove-fix: PROVEN: fails on base on an assertion, passes on head\n$/);
      assert.deepEqual([r.code, r.err], [0, '']);
    });

    test('takes a plain command after --, and a named head', async () => {
      const r = await run('--base', 'HEAD~1', '--head', 'main', '--repo', good, '--', process.execPath, 'check.ts');
      assert.match(r.out, /^HEAD~1 .*: assertion\nmain .*: pass\nprove-fix: PROVEN/);
      assert.equal(r.code, 0);
    });

    test('shows the output of the side that went wrong, and exits with the verdict', async () => {
      const r = await run('--base', 'HEAD~1', '--repo', crash, '--test', 'sum.test.ts');
      assert.match(r.out, /^HEAD~1 .*: crash\n[^]*^ {2}# fail 1$[^]*^prove-fix: NOT PROVEN: not proven: base crashed/m);
      assert.equal(r.code, 2);
    });

    test('--json prints the whole proof and nothing else', async () => {
      const r = await run('--base', 'HEAD~1', '--repo', good, '--test', 'sum.test.ts', '--json');
      const proof: unknown = JSON.parse(r.out);
      assert.partialDeepStrictEqual(proof, { schema: 'siso.prove-fix/1', proven: true, exit: 0,
        base: { outcome: 'assertion', failed: ['sum'] }, head: { passed: ['sum'] } });
    });

    test('refuses a call it cannot judge: exit 3, and nothing on stdout', async () => {
      const base = ['--base', 'HEAD~1', '--repo', good];
      for (const args of [['--repo', good, '--test', 'sum.test.ts'], base, [...base, '--test', 'sum.test.ts', '--', 'true'],
        [...base, '--test', 'sum.test.ts', '--timeout-ms', '0'], [...base, '--test', 'sum.test.ts', '--timeout-ms', 'soon']]) {
        const r = await run(...args);
        assert.deepEqual([r.code, r.out], [3, ''], args.join(' '));
        assert.match(r.err, /^usage: prove-fix --base REF/);
      }
      const r = await run('--base', 'nope', '--repo', good, '--test', 'sum.test.ts');
      assert.deepEqual([r.code, r.out, r.err], [3, '', 'prove-fix: unknown commit nope\n']);
    });
  });
});
