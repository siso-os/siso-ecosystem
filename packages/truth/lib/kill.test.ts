// What counts as a kill, on the TAP node --test prints. The verdict must not depend on where the pipe cut the output.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { failedOnAssertion, killedByAssertion, killReason, ON_ASSERTION } from './kill.ts';
import { runCmd } from './run.ts';

const failed = (n: number, error: string, code: string, pad = ''): string =>
  [`not ok ${n} - t${n}`, '  ---', "  failureType: 'testCodeFailure'", '  error: |-', `    ${error}`, '    ...', `  code: '${code}'`, '  ...', '']
    .map((l) => (l === '' ? l : pad + l)).join('\n');
const ASSERTED = failed(1, 'Expected values to be strictly equal', 'ERR_ASSERTION');
const NO_FILE = failed(2, "ENOENT: no such file or directory, open 'old.ts'", 'ENOENT');

test('one test that failed on an assertion is a kill, whatever another test tripped over before or after it', () => {
  for (const out of [ASSERTED, ASSERTED + NO_FILE, NO_FILE + ASSERTED, failed(1, 'a !== b', 'ERR_ASSERTION', '    ') + NO_FILE]) {
    assert.equal(failedOnAssertion(out), true, out);
    assert.equal(killedByAssertion(out), true, out);
  }
});

test('a missing file is no kill: alone, or named in the report of the assertion that failed', () => {
  const about = failed(1, 'ENOENT: no such file, open x', 'ERR_ASSERTION');
  for (const out of [NO_FILE, about, about + NO_FILE, failed(3, 'EACCES: permission denied', 'ERR_ASSERTION')]) {
    assert.equal(failedOnAssertion(out), false, out);
    assert.equal(killedByAssertion(out), false, out);
  }
});

test('code that will not load is no kill, even where another test failed on an assertion', () => {
  for (const load of ['SyntaxError: Unexpected token', "Cannot find module './x.ts'", 'ERR_MODULE_NOT_FOUND', 'sh: quint: command not found']) {
    assert.equal(killedByAssertion(`${ASSERTED}# ${load}\n`), false, load);
    assert.equal(killedByAssertion(`# ${load}\n${ASSERTED}`), false, load);
  }
});

test('a report still arriving decides nothing; one that names no code counts only once the run is over', () => {
  assert.equal(failedOnAssertion(ASSERTED.slice(0, ASSERTED.lastIndexOf('  ...'))), false, 'the report is not finished');
  const plain = 'not ok 1 - t1\n';
  assert.deepEqual([failedOnAssertion(plain), killedByAssertion(plain), killedByAssertion('ok 1 - t1\n')], [false, true, false]);
});

test('a kill says whether an assertion failed or the test only crashed', () => {
  const crashed = failed(1, 'fee is not defined', 'ERR_TEST_FAILURE');
  assert.deepEqual([killReason(ASSERTED), killReason(crashed) === ON_ASSERTION, killedByAssertion(crashed)], [ON_ASSERTION, false, true]);
});

test('only the report of the test that failed says what it failed on: a word elsewhere, or in a crash, is no assertion', () => {
  const crash = (error: string, more: readonly string[] = []): string => ['not ok 1 - t', '  ---', "  failureType: 'testCodeFailure'", '  error: |-',
    ...error.split('\n').map((l) => `    ${l}`), "  code: 'ERR_TEST_FAILURE'", ...more, '  ...', ''].join('\n');
  const inNode = crash('Expected values to be strictly deep-equal:\n+ actual - expected\n\n+ [Function: a]');
  assert.deepEqual([failedOnAssertion(inNode), killReason(inNode)], [true, ON_ASSERTION]);
  for (const out of [
    crash('diff failed:\n+ actual - expected\nbad', ["  name: 'TypeError'", '  stack: |-', '    x (a.ts:1:1)']),
    crash('wrapped:\n+ actual - expected\nbad', ['  stack: |-', '    x (a.ts:1:1)']),
    crash('null deref', ["  name: 'TypeError'", '  stack: |-', '    formatAssertionError (a.ts:1:1)']),
    crash("it said\ncode: 'ERR_ASSERTION'\nname: 'AssertionError'", ["  name: 'TypeError'"]),
    `# Subtest: handles AssertionError\nok 1 - handles AssertionError\n# AssertionError [ERR_ASSERTION]: printed\n`
      + `${crash('boom is not defined', ["  name: 'ReferenceError'"])}`,
  ]) assert.deepEqual([failedOnAssertion(out), killReason(out) === ON_ASSERTION], [false, false], out);
});

test('a run ends at the first finished kill, and not before', async () => {
  const say = (s: string): string => `process.stdout.write(${JSON.stringify(s)})`;
  const script = `${say(NO_FILE)};setTimeout(()=>${say(ASSERTED)},50);setInterval(()=>{},1000)`;
  const r = await runCmd(`"${process.execPath}" -e '${script.replaceAll("'", "'\\''")}'`, { stopWhen: failedOnAssertion });
  assert.equal(r.stoppedEarly, true);
  assert.equal(r.out, NO_FILE + ASSERTED);
});

test('an assertion about a value that holds a function is still an assertion, though Node drops its name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-kill-test-'));
  try {
    writeFileSync(join(dir, 'a.test.mjs'), "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n"
      + "test('fn', () => { assert.deepEqual({ a: () => 1, b: 1 }, { a: 2, b: 1 }); });\n");
    const { out } = await runCmd('node --test --test-reporter=tap a.test.mjs', { cwd: dir });
    assert.doesNotMatch(out, /ERR_ASSERTION|AssertionError/, 'Node names it now: this rule can go');
    assert.deepEqual([failedOnAssertion(out), killReason(out)], [true, ON_ASSERTION], out);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
