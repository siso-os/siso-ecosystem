import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put, runTs } from '../../test-support/harness.ts';
import type { FileReport, SuiteOptions, SuiteResult } from './suite.ts';
import { auditHits, auditSeed, formatAudit, pickHits } from './verify-hits.ts';

const files = Array.from({ length: 20 }, (_, i) => `test/f${String(i)}.test.ts`);

test('the pick is fixed for one run and changes with the next', () => {
  const a = pickHits(files, 3, '7:1');
  assert.equal(a.length, 3);
  assert.deepEqual(pickHits(files.toReversed(), 3, '7:1'), a, 'the order the files come in does not matter');
  assert.notDeepEqual(pickHits(files, 3, '8:1'), a);
  assert.equal(auditSeed({ GITHUB_RUN_ID: '9', GITHUB_RUN_ATTEMPT: '2' }), '9:2');
  assert.equal(auditSeed({}), 'local:1');
});

type Counts = { pass: number; fail: number; skip: number; todo: number };
const ONE: Counts = { pass: 1, fail: 0, skip: 0, todo: 0 };
const report = (file: string, status: FileReport['status'], counts: Counts | null = status === 'pass' ? ONE : null): FileReport => ({
  file, status, ms: 0, isolation: 'none', isolatedBecause: [], reason: '', counts, errors: [], stored: false, inputs: 0,
});
const result = (rows: readonly FileReport[]): SuiteResult => ({
  ok: true, wallMs: 5, root: '.', node: 'v', mode: 'cached', trace: { mode: 'idle', why: '' }, isolation: 'none', concurrency: 1, files: rows,
  counts: { files: rows.length, cached: 0, ran: 0, pass: 0, fail: 0, unaffected: 0 },
});
const OPTS = {
  root: '.', mode: 'cached', isolation: 'none', concurrency: 1, changed: true, base: 'HEAD', timeoutMs: 1, trace: 'off',
} as const satisfies SuiteOptions;

test('only cache hits are re-run, cold and by name, and a hit that now fails is named', async () => {
  const run = result([report('a.test.ts', 'cached'), report('b.test.ts', 'pass'), report('c.test.ts', 'cached')]);
  let asked: SuiteOptions | undefined;
  const audit = await auditHits(OPTS, run, 5, 's', async (o) => {
    asked = o;
    return result([report('a.test.ts', 'pass'), report('c.test.ts', 'fail')]);
  });
  assert.deepEqual([asked?.mode, asked?.changed, asked?.files?.toSorted()], ['cold', false, ['a.test.ts', 'c.test.ts']]);
  assert.deepEqual(audit.failed, ['c.test.ts']);
  assert.match(formatAudit(audit), /1 cached pass\(es\) now fail[^]*c\.test\.ts/);
  await assert.rejects(auditHits(OPTS, run, 0, 's', async () => run), /vacuous green is red/);
});

test('planted: a re-run that skips, is todo, runs no test or never ran the file does not count as a pass', async () => {
  const run = result([report('a.test.ts', 'cached')]);
  const cases: readonly (readonly [string, readonly FileReport[]])[] = [
    ['skipped', [report('a.test.ts', 'pass', { pass: 0, fail: 0, skip: 1, todo: 0 })]],
    ['skip beside a pass', [report('a.test.ts', 'pass', { pass: 1, fail: 0, skip: 1, todo: 0 })]],
    ['todo', [report('a.test.ts', 'pass', { pass: 0, fail: 0, skip: 0, todo: 1 })]],
    ['empty', [report('a.test.ts', 'pass', { pass: 0, fail: 0, skip: 0, todo: 0 })]],
    ['no counts', [report('a.test.ts', 'pass', null)]],
    ['not run at all', []],
  ];
  for (const [name, rows] of cases) {
    const audit = await auditHits(OPTS, run, 1, 's', async () => result(rows));
    assert.deepEqual(audit.failed, ['a.test.ts'], name);
  }
});

test('planted: a runner that cannot start makes the audit throw, never pass', async () => {
  const run = result([report('a.test.ts', 'cached')]);
  await assert.rejects(auditHits(OPTS, run, 1, 's', async () => { throw new Error('spawn node ENOENT'); }), /ENOENT/);
});

test('no cache hit audits nothing and says every file ran fresh', async () => {
  let called = false;
  const audit = await auditHits(OPTS, result([report('a.test.ts', 'pass')]), 3, 's', async (o) => { called = true; return result([]); });
  assert.deepEqual([audit.picked, audit.failed, called], [[], [], false]);
  assert.match(formatAudit(audit), /every file ran fresh/);
});

test('planted: a cached pass that now fails turns siso-test --verify-hits red', (t) => {
  const repo = makeTmp(t, 'verify-hits'), outside = makeTmp(t, 'verify-hits-flag'), flag = join(outside, 'flag');
  // The test reads a file outside the repo, which no cache key can see: the poisoned-entry case the audit exists for.
  put(repo, { 'test/a.test.ts': `import assert from 'node:assert/strict'; import { existsSync } from 'node:fs'; import { test } from 'node:test';
test('flag', () => { assert.ok(existsSync(${JSON.stringify(flag)})); });` });
  const run = (...args: string[]) => runTs('bin/siso-test.ts', ['--repo', repo, '--trace=off', '--concurrency=1', ...args],
    { env: { CI: 'true', SISO_COMPACT: '0', GITHUB_STEP_SUMMARY: '' } });
  writeFileSync(flag, '1');
  assert.equal(run().status, 0, 'green, and stored in the cache');
  rmSync(flag);
  const stale = run();
  assert.equal(stale.status, 0, `the cache serves the stale green: ${stale.stdout}${stale.stderr}`);
  const audited = run('--verify-hits', '1');
  assert.equal(audited.status, 1, audited.stdout);
  assert.match(audited.stdout, /now fail[^]*test\/a\.test\.ts/);
  assert.match(run('--verify-hits=-1').stderr, /--verify-hits takes a whole number/);
});

test('planted: a cached pass whose test now skips turns siso-test --verify-hits red', (t) => {
  const repo = makeTmp(t, 'verify-hits-skip'), outside = makeTmp(t, 'verify-hits-skip-flag'), flag = join(outside, 'flag');
  put(repo, { 'test/a.test.ts': `import { existsSync } from 'node:fs'; import { test } from 'node:test';
test('flag', { skip: !existsSync(${JSON.stringify(flag)}) }, () => {});` });
  const run = (...args: string[]) => runTs('bin/siso-test.ts', ['--repo', repo, '--trace=off', '--concurrency=1', ...args],
    { env: { CI: 'true', SISO_COMPACT: '0', GITHUB_STEP_SUMMARY: '' } });
  writeFileSync(flag, '1');
  assert.equal(run().status, 0);
  rmSync(flag);
  const audited = run('--verify-hits', '1');
  assert.equal(audited.status, 1, audited.stdout);
  assert.match(audited.stdout, /now fail, skip or run no test[^]*test\/a\.test\.ts/);
});
