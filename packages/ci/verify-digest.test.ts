import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestExit, digestLog, digestMain, digestReceipt, formatDigest, MAX_DIGEST_BYTES, type DigestOptions } from './verify-digest.ts';

const root = '/work/checkout';
const red = (log: string, options: DigestOptions = {}) => {
  const digest = digestLog(log, { root, exitCode: 1, ...options });
  assert.equal(digest.verdict, 'red', log);
  return digest.failures;
};
const bytes = (digest: ReturnType<typeof digestLog>) => Buffer.byteLength(JSON.stringify(digest) + '\n' + formatDigest(digest));

test('each runner yields the failing test, its place and its message', () => {
  assert.deepEqual(red(`TAP version 13
# Subtest: outer
    not ok 1 - adds
      ---
      location: '${root}/src/sum.test.ts:4:1'
      failureType: 'testCodeFailure'
      error: |-
        Expected values to be strictly equal:
      ...
not ok 1 - outer
  ---
  failureType: 'subtestsFailed'
  ...
not ok 2 - later # TODO write it`),
  [{ kind: 'tap', name: 'adds', at: 'src/sum.test.ts:4:1', message: 'Expected values to be strictly equal:' }]);
  assert.deepEqual(red(`✖ adds (1.5ms)
✖ failing tests:
test at src/sum.test.ts:4:1
✖ adds (1.5ms)
  AssertionError [ERR_ASSERTION]: 1 !== 2
      at TestContext.<anonymous> (file://${root}/src/sum.test.ts:5:3)`),
  [{ kind: 'node', name: 'adds', at: 'src/sum.test.ts:5:3', message: 'AssertionError [ERR_ASSERTION]: 1 !== 2' }]);
  assert.deepEqual(red(` FAIL  src/sum.test.ts > math > adds
AssertionError: expected 1 to be 2
 ❯ src/sum.test.ts:9:11`),
  [{ kind: 'vitest', name: 'src/sum.test.ts > math > adds', at: 'src/sum.test.ts:9:11', message: 'AssertionError: expected 1 to be 2' }]);
  // With more than one project, Vitest puts the project between FAIL and the file: a coloured badge on GitHub, |name| without colour.
  for (const label of ['\u001B[30m\u001B[46m web \u001B[49m\u001B[39m ', '|web| ', ' web (chromium)  ']) {
    assert.deepEqual(red(`\u001B[41m\u001B[1m FAIL \u001B[22m\u001B[49m ${label}src/sum.test.ts\u001B[2m > \u001B[22madds
AssertionError: expected 1 to be 2
FAIL notes: notes.json is older than the code`),
    [{ kind: 'vitest', name: 'src/sum.test.ts > adds', message: 'AssertionError: expected 1 to be 2' },
      { kind: 'check', name: 'notes', message: 'notes.json is older than the code' }], label);
  }
  assert.deepEqual(red('FAILED tests/test_sum.py::test_adds - assert 1 == 2\n==== 1 failed, 3 passed in 0.1s ===='),
    [{ kind: 'pytest', name: 'tests/test_sum.py::test_adds', message: 'assert 1 == 2' }]);
  assert.deepEqual(red(`test math::adds ... FAILED
thread 'math::adds' panicked at src/lib.rs:7:5:
assertion \`left == right\` failed`), [{ kind: 'cargo', name: 'math::adds', at: 'src/lib.rs:7:5', message: 'assertion `left == right` failed' }]);
  assert.deepEqual(red('error[E0308]: mismatched types\n  --> src/lib.rs:3:9'),
    [{ kind: 'cargo', name: 'E0308', at: 'src/lib.rs:3:9', message: 'mismatched types' }]);
  // Any program may write `error:`. Without a code, what it says is the only name it has.
  assert.deepEqual(red('error: the database went away'), [{ kind: 'cargo', name: 'the database went away' }]);
  assert.deepEqual(red('--- FAIL: TestAdds (0.00s)\n    sum_test.go:8: got 1'), [{ kind: 'go', name: 'TestAdds', at: 'sum_test.go:8', message: 'got 1' }]);
  assert.deepEqual(red('src/a.ts(3,5): error TS2322: Type A is not B'), [{ kind: 'compiler', name: 'TS2322: Type A is not B', at: 'src/a.ts:3' }]);
  // Our own runner, siso-test: the file and what it says below it. A parent test only counts its children.
  const verdictMessage = 'precision: the pack gives no finding: Expected values to be strictly deep-equal: | + actual - expected';
  assert.deepEqual(red(`PASS test/a.test.ts 12 ms (--mode=cold)
FAIL test/b.test.ts 22307 ms (--mode=cold; red: never stored)  [own process: src/x.ts:8 spawns processes or threads]
  x the whole battery: 1 subtest failed
  x ${verdictMessage}
PASS test/c.test.ts 218 ms
  x not about b
FAIL 1 red file(s): a red verdict is never cached`), [{ kind: 'node', name: 'test/b.test.ts', message: verdictMessage }]);
  assert.deepEqual(red('FAIL test/d.test.ts (41ms)\n  x adds: expected 1 to be 2'),
    [{ kind: 'node', name: 'test/d.test.ts', message: 'adds: expected 1 to be 2' }]);
  // Python's unittest. A class that could not be set up has no test name, and older versions leave the test out of the brackets.
  assert.deepEqual(red(`..F.E
======================================================================
FAIL: test_adds (test_sum.Sum.test_adds) (sign='minus')
----------------------------------------------------------------------
Traceback (most recent call last):
  File "/srv/app/test_sum.py", line 7, in test_adds
AssertionError: 1 != 2
ERROR: setUpClass (test_db.Db)
ConnectionError: refused
FAIL: test_old (test_old.Old)
Ran 5 tests in 0.1s

AssertionError: not about a test
FAILED (failures=2, errors=1)`), [{ kind: 'unittest', name: "test_sum.Sum.test_adds (sign='minus')", message: 'AssertionError: 1 != 2' },
    { kind: 'unittest', name: 'test_db.Db.setUpClass', message: 'ConnectionError: refused' }, { kind: 'unittest', name: 'test_old.Old.test_old' }]);
  // A runner of whole files: a file is named only when nothing in its own block was, as when it is killed half way.
  assert.deepEqual(red(`== unittest test_sum.py
FAIL: test_adds (test_sum.Sum.test_adds)
FAILED (failures=1)
FAILED: test_sum.py

== unittest test_ok.py
OK

== unittest test_killed.py
.......FAILED: kit/tests/test_killed.py

== seat.sh
FAILED: seat.sh
FAILED (3): test_sum.py kit/tests/test_killed.py seat.sh
CI FAIL`), [{ kind: 'unittest', name: 'test_sum.Sum.test_adds' }, { kind: 'check', name: 'kit/tests/test_killed.py' }, { kind: 'check', name: 'seat.sh' }]);
  assert.deepEqual(red('::error file=src/a.ts,line=3::bad name'), [{ kind: 'actions', name: 'bad name', at: 'src/a.ts' }]);
});

test('GitHub times, colours and job prefixes disappear, and an unknown runner leaves its last lines', () => {
  const at = '2026-01-02T03:04:05.1234567Z ';
  assert.deepEqual(red(`${at}\u001b[31mnot ok 1 - adds\u001b[0m\nbuild\tTest\t${at}not ok 2 - subtracts`).map(one => one.name), ['adds', 'subtracts']);
  assert.deepEqual(red('start\nstrange tool gave up'), [{ kind: 'output', name: 'start' }, { kind: 'output', name: 'strange tool gave up' }]);
});

test('secrets, links, addresses and folders of the machine never reach the digest', () => {
  const token = 'ghp_' + 'a1B2'.repeat(9), random = 'Zx9'.repeat(14), home = ['', 'home', 'someone', 'x', 'f.ts'].join('/');
  const text = JSON.stringify(red(`not ok 1 - ${token} at ${home}
  error: 'password=hunter2 https://u:p@host.test/x 10.1.2.3 me@host.test ${random} Authorization: Bearer abc.def'`));
  for (const leak of [token, 'someone', 'hunter2', 'host.test', '10.1.2.3', random, 'abc.def']) assert.ok(!text.includes(leak), `${leak} in ${text}`);
  assert.match(text, /<path>\/f\.ts/);
});

test('a hundred thousand noisy lines become less than 4 KiB with the same fingerprint in any order', () => {
  const rows = Array.from({ length: 400 }, (_, i) => `not ok ${i} - case ${i} ${'long '.repeat(20)}\n  error: 'took ${i} ms at 0x${i}f'`);
  const noise = Array.from({ length: 100_000 }, (_, i) => `ok ${i} - fine`).join('\n');
  const one = digestLog(noise + '\n' + rows.join('\n'), { exitCode: 1 });
  assert.ok(bytes(one) < MAX_DIGEST_BYTES, String(bytes(one)));
  assert.equal(one.failures.length + one.omitted, 400);
  const other = digestLog(rows.toReversed().join('\n').replaceAll(/took \d+ ms/g, 'took 7 ms'), { exitCode: 1 });
  assert.equal(other.failureFingerprint, one.failureFingerprint);
  assert.notEqual(digestLog('not ok 1 - another', { exitCode: 1 }).failureFingerprint, one.failureFingerprint);
});

test('a log that contradicts its exit code, or has none, is not green', () => {
  const verdict = (log: string, options: DigestOptions = {}) => digestLog(log, options).verdict;
  assert.equal(verdict('ok 1 - fine\n# fail 0', { exitCode: 0 }), 'green');
  assert.equal(verdict('not ok 1 - bad', { exitCode: 0 }), 'invalid');
  assert.equal(verdict('# pass 3\n# fail 2', { exitCode: 0 }), 'invalid');
  assert.equal(verdict('# pass 3\n# fail 2'), 'red');
  assert.equal(verdict('ok 1 - fine'), 'invalid');
  assert.equal(verdict(''), 'invalid');
});

const receipt = (over: Record<string, unknown> = {}) => ({
  schema: 'sample.checks/1', verdict: 'red', counts: { pass: 1, fail: 1 },
  checks: [{ id: 'types', status: 'pass' }, { id: 'tests', status: 'fail', detail: 'exit 1' }], ...over,
});

test('a receipt survives output written between its lines, and a cut or false one is refused', () => {
  const lines = JSON.stringify(receipt(), null, 2).split('\n'), at = '2026-01-02T03:04:05.1Z ';
  const mixed = lines.flatMap((line, i) => [at + line, ...(i % 3 ? [] : [`${at}runner: still working`])]).join('\n');
  const digest = digestReceipt(mixed);
  assert.deepEqual([digest.verdict, digest.failures], ['red', [{ kind: 'check', name: 'tests', message: 'exit 1' }]]);
  assert.equal(digestReceipt(JSON.stringify(receipt())).verdict, 'red');
  const bad = (text: string, problem: RegExp, options: DigestOptions = {}) => {
    const result = digestReceipt(text, options);
    assert.equal(result.verdict, 'invalid', text);
    assert.match(result.problem ?? '', problem);
    assert.equal(digestExit(result), 2);
  };
  bad(lines.slice(0, -4).join('\n'), /cut off/);
  bad(JSON.stringify(receipt()).slice(0, -9), /cut off/);
  bad('no json here', /no receipt/);
  bad(JSON.stringify(receipt({ verdict: 'green' })), /contradicts the checks/);
  bad(JSON.stringify(receipt({ counts: { pass: 2, fail: 0 } })), /counts contradict/);
  bad(JSON.stringify(receipt({ ok: true })), /no clear verdict/);
  bad(JSON.stringify(receipt({ checks: [] })), /missing or unreadable/);
  bad(JSON.stringify(receipt({ checks: [{ id: 'types', status: 'pass', ok: false }] })), /missing or unreadable/);
  bad(JSON.stringify(receipt()), /exit code/, { exitCode: 0 });
});

test('the lines of siso ci run are a receipt: the last run counts and its stages must agree with it', () => {
  const run = (ok: boolean, stage: boolean) => `{"stage":"static","ok":${stage}}\nPASS suite\n{"schema":"siso.ci-clock/1","clock":"pr","ok":${ok}}\n`;
  assert.equal(digestReceipt(run(false, false) + run(true, true)).verdict, 'green');
  assert.equal(digestReceipt(run(true, true) + run(false, false)).verdict, 'red');
  assert.equal(digestReceipt(run(true, false)).verdict, 'invalid');
  assert.equal(digestReceipt('{\n  a tool printed this\n' + run(true, true)).verdict, 'green');
  let text = '';
  const main = (args: string[], input: string) => digestMain(args, root, s => { text += s; }, () => input);
  assert.equal(main(['--receipt', '-'], run(false, false)), 1);
  assert.match(text, /CI digest: red\n- \[check\] static\nfingerprint [0-9a-f]{64}\n$/);
  assert.throws(() => main(['--log', 'a', '--receipt', 'b'], ''), /usage/);
});
