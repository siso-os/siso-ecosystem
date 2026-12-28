import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { classify, verdict } from '../packages/prove-fix/index.ts';

const CLI = join(import.meta.dirname, '../bin/siso-prove-fix.ts');
const command = 'node --test check.test.mjs';
const check = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { value } from './value.mjs';
test('answer', () => assert.equal(value, 42));
`;
const bad = 'export const value = 41;', good = 'export const value = 42;';

function fixture(t: TestContext, base = bad, original = check, fixed = check) {
  const dir = mkdtempSync('/tmp/prove-fix-test-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo'), tmp = join(dir, 'tmp');
  mkdirSync(repo);
  mkdirSync(tmp);
  const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test', ...args], { cwd: repo, encoding: 'utf8' });
  git('init', '-q');
  function commit(source: string, body: string): void {
    writeFileSync(join(repo, 'value.mjs'), source);
    if (body) writeFileSync(join(repo, 'check.test.mjs'), body);
    git('add', '.');
    git('commit', '-qm', 'fixture', '--allow-empty');
  }
  commit(base, original);
  commit(good, fixed);
  function run(...args: string[]) {
    const unified = args[0] === 'prove-fix';
    const status = git('status', '--porcelain');
    const entry = unified ? [join(import.meta.dirname, '../bin/siso.ts'), args.shift() ?? ''] : [CLI];
    const result = spawnSync(process.execPath, [...entry, '--repo', repo, ...args], {
      cwd: dir, env: { ...process.env, TMPDIR: tmp }, encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(git('status', '--porcelain'), status);
    assert.deepEqual(readdirSync(tmp), []);
    assert.ifError(result.error);
    return result;
  }
  function expect(code: number, reason: string, cmd = command, ...args: string[]): void {
    const r = run('--test', cmd, '--json', ...args);
    assert.equal(r.status, code, r.stdout + r.stderr);
    assert.match(r.stdout, /"schema":"siso.prove-fix-report\/1"/);
    assert.ok(r.stdout.includes(`"reason":"${reason}"`), r.stdout);
    assert.ok(r.stdout.includes(`"proven":${code === 0}`), r.stdout);
  }
  return { run, expect, repo };
}

test('a real assertion fails before and passes after, with a three-line reproduction', (t) => {
  const { run } = fixture(t);
  const r = run('prove-fix', '--test', command);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'Before ❌ 1 failed — answer\nAfter  ✅ 1 passed\nReproduce: npx siso-prove-fix --base HEAD~1 --test "node --test check.test.mjs"\n');
  const specCmd = 'node --test --test-reporter=spec check.test.mjs';
  const spec = run('--test', specCmd);
  assert.equal(spec.status, 0, spec.stderr);
  assert.equal(spec.stdout, `Before ❌ 1 failed — answer\nAfter  ✅ 1 passed\nReproduce: npx siso-prove-fix --base HEAD~1 --test "${specCmd}"\n`);
});

test('only requested new tests are available on base', (t) => {
  const { expect } = fixture(t, bad, '');
  expect(2, 'invalid-base-failure');
  expect(0, 'proven', command, '--test-file', 'check.test.mjs');
});

test('multiple new files are copied explicitly and the reproduction keeps both paths', (t) => {
  const { run, repo } = fixture(t);
  writeFileSync(join(repo, 'first.mjs'), check);
  writeFileSync(join(repo, 'second.mjs'), check);
  const r = run('--worktree', '--test', 'node --test first.mjs second.mjs', '--test-file', 'first.mjs', '--test-file', 'second.mjs');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Before ❌ 2 failed/);
  assert.match(r.stdout, /--worktree --test-file "first.mjs" --test-file "second.mjs"/);
});

test('green on both revisions proves nothing', (t) => {
  fixture(t, good).expect(1, 'vacuous-test');
});

test('missing commands, unmeasured runs and timeouts are never proof', (t) => {
  const { expect } = fixture(t);
  expect(2, 'invalid-base-failure', 'missing-command-for-prove-fix');
  expect(2, 'invalid-base-failure', 'exit 1');
  expect(2, 'invalid-base-failure', 'node -e "setInterval(() => {}, 1000)"', '--timeout-ms', '50');
});

test('syntax errors and missing imports fail closed despite Node reporting a failed file', (t) => {
  for (const source of ['export const = ;', "import './missing.mjs';\n" + good, "throw Error('crash');\n" + good]) {
    fixture(t, source).expect(2, 'invalid-base-failure');
    fixture(t, source).expect(2, 'invalid-base-failure', 'node --test --test-reporter=spec check.test.mjs');
  }
  const node24SpecCrash = [
    '✖ check.test.mjs (12.3ms)',
    'ℹ tests 1',
    'ℹ pass 0',
    'ℹ fail 1',
    '',
    '✖ failing tests:',
    '',
    'test at check.test.mjs:1:1',
    '✖ check.test.mjs (12.3ms)',
    '  Error: crash',
  ].join('\n');
  assert.equal(classify({ status: 1, output: node24SpecCrash }).outcome, 'invalid');
});

test('zero, skipped, or replaced tests cannot yield a green proof', (t) => {
  const skip = check.replace("test('answer'", "test('answer', { skip: true }");
  fixture(t, bad, skip).expect(2, 'invalid-base-failure');
  fixture(t, bad, check, skip).expect(1, 'vacuous-head-pass');
  fixture(t, bad, check, skip + "test('another', () => {});").expect(1, 'vacuous-head-pass');
  fixture(t).expect(1, 'vacuous-head-pass', 'if grep -q 42 value.mjs; then echo "0 tests executed"; else node --test check.test.mjs; fi');
});

test('worktree includes unstaged changes and untracked tests, leaving both intact', (t) => {
  const { repo, expect } = fixture(t);
  writeFileSync(join(repo, 'value.mjs'), 'export const value = 43;');
  writeFileSync(join(repo, 'new.mjs'), check.replace('42', '43'));
  expect(0, 'proven', 'node --test new.mjs', '--base', 'HEAD', '--worktree', '--test-file', 'new.mjs');
  expect(1, 'head-failed', command, '--worktree');
});

test('rejects unsafe refs, escaping paths and symlinks before running a command', (t) => {
  const { repo, expect } = fixture(t);
  expect(2, 'invalid-input', command, '--base=--help');
  expect(2, 'invalid-input', command, '--test-file', '../repo/value.mjs');
  symlinkSync('../repo/value.mjs', join(repo, 'outside'));
  expect(2, 'invalid-input', command, '--worktree', '--test-file', 'outside');
});

test('runner summaries distinguish executed tests from empty and inconsistent results', () => {
  const cases = [
    ['Tests: 1 failed, 1 total', 'Tests: 1 passed, 1 total'],
    [' Tests  1 failed (1)', ' Tests  1 passed (1)'],
    ['=== 1 failed in 0.1s ===', '1 passed in 0.1s'],
    ['--- FAIL: TestAnswer (0.00s)', '--- PASS: TestAnswer (0.00s)'],
    ['not ok 1 - answer', 'ok 1 - answer'],
  ];
  for (const [red = '', green = ''] of cases) {
    const base = classify({ output: red, status: 1 });
    assert.equal(verdict(base, classify({ output: green, status: 0 })).exit, 0, red);
    for (const output of ['all skipped', 'Tests: 1 skipped, 1 total', 'ok 1 - answer # SKIP', 'ok', red, '']) {
      assert.equal(verdict(base, classify({ output, status: 0 })).exit, 1, output);
    }
    for (const problem of ['SyntaxError', 'ERR_MODULE_NOT_FOUND', 'Cannot find module', 'command not found']) {
      assert.equal(classify({ output: `${problem}\n${red}`, status: 1 }).outcome, 'invalid');
    }
  }
});

test('a summary cannot hide a missing test or an all-skipped run', () => {
  const base = classify({ output: 'Tests: 1 failed, 1 passed, 2 total', status: 1 });
  const head = classify({ output: 'Tests: 1 passed, 1 skipped, 2 total', status: 0 });
  assert.equal(verdict(base, head).reason, 'vacuous-head-pass');
  assert.equal(classify({ output: 'ok 1 - suite\n# tests 1\n# skipped 1', status: 0 }).outcome, 'invalid');
});

test('empty, non-Git and invalid invocations give a single usage error, even with spaces', t => {
  const cwd = mkdtempSync('/tmp/proof with spaces-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function invalid(message: RegExp, ...args: string[]) {
    const r = spawnSync(process.execPath, [CLI, '--repo', cwd, '--test', command, ...args], { cwd, encoding: 'utf8' });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, message);
    assert.doesNotMatch(r.stderr, /\n\s+at |Command failed|fatal:/);
  }
  invalid(/Git working tree/);
  writeFileSync(join(cwd, 'file'), 'text');
  invalid(/Git working tree/);
  invalid(/Unknown option/, '--bogus');
  execFileSync('git', ['init', '-q'], { cwd });
  invalid(/unknown commit/);
});

test('a quoted test path with spaces can prove a fix', t => {
  const { repo, expect } = fixture(t);
  writeFileSync(join(repo, 'new test.mjs'), check);
  expect(0, 'proven', 'node --test "new test.mjs"', '--worktree', '--test-file', 'new test.mjs');
});

test('an error mentioning an assertion is not TAP assertion evidence', () => {
  const output = "not ok 1 - result\n  ---\n  failureType: 'testCodeFailure'\n  error: 'AssertionError'\n  name: 'Error'\n  ...\n# fail 1";
  assert.equal(classify({ status: 1, output }).outcome, 'invalid');
});

test('overwrites an existing test file on base when a regression test is added to it', (t) => {
  const existing = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { value } from './value.mjs';
test('already green', () => assert.ok(typeof value === 'number'));
`;
  const updated = existing + "test('regression', () => assert.equal(value, 42));\n";
  fixture(t, bad, existing, updated).expect(0, 'proven', command, '--test-file', 'check.test.mjs');
});

test('a test titled with "timed out" is not misclassified as a crash on pass or fail', (t) => {
  const titled = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { value } from './value.mjs';
test('retries when the request timed out', () => assert.equal(value, 42));
`;
  fixture(t, bad, titled, titled).expect(0, 'proven', command);
});

test('links repo node_modules into snapshots without deleting them on cleanup', (t) => {
  const usesDep = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { target } from 'demo-dep';
import { value } from './value.mjs';
test('dep check', () => assert.equal(value, target));
`;
  const { repo, expect } = fixture(t, bad, usesDep, usesDep);
  writeFileSync(join(repo, '.gitignore'), 'node_modules\n');
  mkdirSync(join(repo, 'node_modules/demo-dep'), { recursive: true });
  writeFileSync(join(repo, 'node_modules/demo-dep/package.json'), '{"type":"module","main":"index.mjs"}\n');
  writeFileSync(join(repo, 'node_modules/demo-dep/index.mjs'), 'export const target = 42;\n');
  expect(0, 'proven', command);
  assert.ok(readdirSync(join(repo, 'node_modules/demo-dep')).includes('index.mjs'));
});

test('accepts fixing a TypeError crash inside a test case', (t) => {
  const nullBug = 'export const count = (x) => x.items.length;\n';
  const nullFix = 'export const count = (x) => x?.items?.length ?? 0;\n';
  const nullTest = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { count } from './value.mjs';
test('handles null input', () => assert.equal(count(null), 0));
`;
  const { repo, expect } = fixture(t, nullBug, nullTest, nullTest);
  writeFileSync(join(repo, 'value.mjs'), nullFix);
  expect(0, 'proven', command, '--base', 'HEAD~1', '--worktree');
});

test('neutral directory names prevent folder-name cheating and --runs catches flaky tests', (t) => {
  const dirCheat = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { basename } from 'node:path';
test('no cheat', () => assert.equal(basename(process.cwd()), 'head'));
`;
  fixture(t, bad, dirCheat, dirCheat).expect(1, 'head-failed', command);
  const { repo, expect } = fixture(t);
  const flipFile = join(repo, '..', 'flip.count');
  const flakyTest = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
test('flaky', () => {
  const f = ${JSON.stringify(flipFile)};
  if (!existsSync(f)) { writeFileSync(f, '1'); assert.fail('first run'); }
  assert.ok(true);
});
`;
  writeFileSync(join(repo, 'flaky.test.mjs'), flakyTest);
  expect(1, 'flaky-base', 'node --test flaky.test.mjs', '--worktree', '--test-file', 'flaky.test.mjs', '--runs', '2');
});
