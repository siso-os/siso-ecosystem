import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import type { TestEvent } from 'node:test/reporters';
import { parseJson } from '../../../contract/contract.api.ts';
import { guardArgs } from '../repo-vaccines.ts';
import { guardCounts, runMark, verdictFile } from './scar-guard-harness.ts';

const guard = 'guard.test.ts';
const data = { name: 'case', nesting: 0, testNumber: 1, details: { duration_ms: 1 } };
const pass: TestEvent = { type: 'test:pass', data };
const summary: TestEvent = {
  type: 'test:summary', data: {
    file: undefined, success: true, duration_ms: 1,
    counts: { tests: 1, passed: 1, cancelled: 0, skipped: 0, todo: 0, suites: 0, topLevel: 1 },
  },
};
const green = { tests: 1, pass: 1, fail: 0, skipped: 0, todo: 0, cancelled: 0, fileFailed: false };
const count = (...events: TestEvent[]) => guardCounts(Readable.from(events), guard);
const failure = (failureType: string, suite = false): TestEvent => ({
  type: 'test:fail', data: {
    ...data, details: {
      duration_ms: 1, error: Object.assign(new Error('failed'), { cause: new Error('cause'), failureType }),
      ...(suite ? { type: 'suite' } : {}),
    },
  },
});

test('a suite result never adds a test and its failure survives a successful final summary', async () => {
  const suite = { ...data, details: { duration_ms: 1, type: 'suite' } } as const;
  assert.deepEqual(await count(pass, { type: 'test:pass', data: suite }, summary), green);
  const flagged = (flag: 'skip' | 'todo'): TestEvent => ({ type: 'test:pass', data: { ...suite, [flag]: true } });
  for (const bad of [failure('hookFailed', true), flagged('skip'), flagged('todo')]) {
    assert.deepEqual(await count(pass, bad, summary), { ...green, fileFailed: true });
  }
});

test('runner errors and missing final summaries defeat a partial pass', async () => {
  const failed = { ...green, fileFailed: true };
  assert.deepEqual(await count(pass), failed);
  assert.deepEqual(await count(pass, { ...summary, data: { ...summary.data, file: guard } }), green, 'a run of one file names it');
  assert.deepEqual(await count(pass, { ...summary, data: { ...summary.data, success: false } }), failed);
  assert.deepEqual(await count(pass, { type: 'test:diagnostic', data: { level: 'error', message: 'failed', nesting: 0 } }, summary), failed);
  assert.deepEqual(await count(pass, { type: 'test:diagnostic', data: { level: 'info', message: 'ok', nesting: 0 } }, summary), green);
  async function* broken(): AsyncGenerator<TestEvent> {
    yield pass;
    throw new Error('runner interrupted');
  }
  await assert.rejects(guardCounts(broken(), guard), /runner interrupted/);
});

test('only the top-level synthetic file result is excluded and each nonpassing outcome is counted', async () => {
  const file = { ...data, name: guard };
  assert.deepEqual(await count({ type: 'test:pass', data: file }, summary), { ...green, tests: 0, pass: 0 });
  assert.deepEqual(await count({ type: 'test:pass', data: { ...file, nesting: 1 } }, summary), green);
  const flagged = (flag: 'skip' | 'todo'): TestEvent => ({ type: 'test:pass', data: { ...data, [flag]: '' } });
  const events: TestEvent[] = [
    pass, failure('testCodeFailure'), failure('cancelledByParent'),
    flagged('skip'), flagged('todo'),
  ];
  assert.deepEqual(await count(...events, summary), { ...green, tests: 5, fail: 1, cancelled: 1, skipped: 1, todo: 1 });
});

test('the mark of a run: every argument and every name in the environment counts, but not where it writes or what the shell keeps', () => {
  const env = { PATH: '/bin', TZ: 'UTC' }, mark = runMark(['--a', '--b'], env);
  const own = { TMPDIR: '/t', NODE_COMPILE_CACHE: '/c', SISO_SCAR_VERDICTS: '/v', PWD: '/p', OLDPWD: '/o', SHLVL: '2', _: 'x', __CF_USER_TEXT_ENCODING: 'y' };
  for (const [name, value] of Object.entries(own)) assert.equal(runMark(['--a', '--b'], { ...env, [name]: value }), mark, name);
  assert.equal(runMark(['--a', '--b'], { TZ: 'UTC', GONE: undefined, PATH: '/bin' }), mark, 'the order they are kept in is nothing');
  const others = [runMark(['--a'], env), runMark(['--b', '--a'], env), runMark(['--a', '--b'], { ...env, TZ: 'CET' }),
    runMark(['--a', '--b'], { ...env, MORE: '1' }), runMark(['--a', '--b'], { PATH: '/bin' })];
  assert.equal(new Set([mark, ...others]).size, 6);
  // What only prints is the same run: node's TAP, and the reporter the runner starts in its place. Any other reporter is not.
  const by = (reporter: string): string => runMark(['--a', `--test-reporter=${reporter}`, '--b'], env);
  assert.deepEqual([by('tap'), by('/r/packages/truth/bin/tap-ended.ts')], [mark, mark]);
  assert.equal(new Set([mark, by('spec'), by('/r/mine/tap-ended.ts')]).size, 3);
});

test('a guard run with it leaves the verdict under its own name, and none when an old bug is in', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'siso-harness-')));
  try {
    const file = join(dir, guard), verdict = verdictFile(dir, guard);
    writeFileSync(file, "import test from 'node:test'; test('pass', () => { process.argv[1] = 'other'; });\n");
    const env: NodeJS.ProcessEnv = { ...process.env, SISO_SCAR_VERDICTS: dir };
    delete env['NODE_TEST_CONTEXT'];
    const run = (more: NodeJS.ProcessEnv, status = 0, extra: readonly string[] = []): void => {
      const child = spawnSync(process.execPath, [...extra, ...guardArgs(), file],
        { cwd: dir, env: { ...env, ...more }, encoding: 'utf8', timeout: 40_000 });
      assert.equal(child.status, status, child.stderr);
    };
    run({ SISO_ACH_MUTANT_ID: 'SCAR-1' });
    assert.equal(existsSync(verdict), false);
    run({}, 0, ['--test-name-pattern=pass']);
    assert.equal(existsSync(verdict), false, 'filtered killer-hint probe never writes a full guard verdict');
    run({});
    assert.deepEqual(parseJson(readFileSync(verdict, 'utf8')), { schema: 'siso.scar-guard-verdict/1', ran: runMark(guardArgs(), env), ...green });
    writeFileSync(file, "import test from 'node:test'; test('pass', () => { process.exitCode = 3; });\n");
    run({}, 3);
    assert.deepEqual(parseJson(readFileSync(verdict, 'utf8')),
      { schema: 'siso.scar-guard-verdict/1', ran: runMark(guardArgs(), env), ...green, fileFailed: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
