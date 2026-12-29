import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { runSuite } from '../../testloop/index.ts';
import { harnessVerdict, pinTap } from './harness.ts';
import { runCmd } from './run.ts';

const COLD_CMD = 'TZ=UTC node bin/siso-test.ts --mode=cold --concurrency=4';
const CACHED_CMD = 'TZ=UTC node bin/siso-test.ts --concurrency=4';

const humanOut = (opts: {
  files?: number; cached?: number; ran?: number; pass?: number; fail?: number; unaffected?: number; mode?: string; extra?: string; footer?: string;
} = {}): string => {
  const files = opts.files ?? 12;
  const cached = opts.cached ?? 0;
  const ran = opts.ran ?? files;
  const pass = opts.pass ?? ran;
  const fail = opts.fail ?? 0;
  const unaf = opts.unaffected ? `, ${opts.unaffected} unaffected` : '';
  const mode = opts.mode ?? 'cold';
  const footer = opts.footer ?? (fail === 0 ? 'PASS every selected test file is green' : `FAIL ${fail} red file(s): a red verdict is never cached`);
  return [
    ...(opts.extra ? [opts.extra] : []),
    `siso-test: ${files} files: ${cached} cached, ${ran} ran (${pass} pass, ${fail} fail)${unaf} in 420 ms engine wall, 480 ms process wall`,
    `  mode=${mode} trace=graph (--trace=off) isolation=none concurrency=4 node=v22.23.5 TZ=UTC`,
    footer,
  ].join('\n');
};

describe('harnessVerdict on siso-test output', () => {
  test('accepts a clean cold human siso-test run with real test counts', () => {
    const v = harnessVerdict(COLD_CMD, humanOut({ files: 8, ran: 8, pass: 8 }));
    assert.equal(v.ok, true);
    assert.equal(v.counts?.tests, 8);
    assert.equal(v.counts?.pass, 8);
  });

  test('fails closed on cached siso-test runs or missing --mode=cold', () => {
    const cachedOut = harnessVerdict(CACHED_CMD, humanOut({ files: 182, cached: 182, ran: 0, pass: 0, mode: 'cached' }));
    assert.equal(cachedOut.ok, false);
    assert.match(cachedOut.reason, /--mode=cold/);
    const noColdFlag = harnessVerdict(CACHED_CMD, humanOut({ files: 4, cached: 0, ran: 4, pass: 4, mode: 'cold' }));
    assert.equal(noColdFlag.ok, false);
    assert.match(noColdFlag.reason, /--mode=cold/);
  });

  test('fails closed on 0 tests, skips, todos, failures, unaffected files, and missing summaries', () => {
    assert.equal(harnessVerdict(COLD_CMD, humanOut({ files: 0, ran: 0, pass: 0 })).ok, false);
    assert.equal(harnessVerdict(COLD_CMD, humanOut({ extra: 'FAIL a.test.ts 10 ms\n  x 1 skipped' })).ok, false);
    assert.equal(harnessVerdict(COLD_CMD, humanOut({ extra: 'FAIL a.test.ts 10 ms\n  x 2 todo' })).ok, false);
    assert.equal(harnessVerdict(COLD_CMD, humanOut({ extra: 'FAIL a.test.ts 10 ms\n  x vacuous green' })).ok, false);
    assert.equal(harnessVerdict(COLD_CMD, humanOut({ files: 5, ran: 5, pass: 4, fail: 1 })).ok, false);
    assert.equal(harnessVerdict(COLD_CMD, humanOut({ files: 5, ran: 3, pass: 3, unaffected: 2 })).ok, false);
    assert.equal(harnessVerdict(COLD_CMD, 'truncated output without summary').ok, false);
  });

  test('parses siso.test/1 JSON output and enforces cold, non-zero, 0-skip, 0-todo invariants', () => {
    const makeJson = (over: Record<string, unknown> = {}): string => JSON.stringify({
      schema: 'siso.test/1',
      ok: true,
      mode: 'cold',
      counts: { files: 2, cached: 0, ran: 2, pass: 2, fail: 0, unaffected: 0 },
      files: [
        { file: 'a.test.ts', status: 'pass', counts: { tests: 3, pass: 3, fail: 0, cancelled: 0, skipped: 0, todo: 0 } },
        { file: 'b.test.ts', status: 'pass', counts: { tests: 2, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0 } },
      ],
      ...over,
    });
    const ok = harnessVerdict(`${COLD_CMD} --json`, makeJson());
    assert.equal(ok.ok, true);
    assert.equal(ok.counts?.tests, 5);
    const cached = makeJson({ mode: 'cached', counts: { files: 2, cached: 2, ran: 0, pass: 0, fail: 0, unaffected: 0 } });
    assert.equal(harnessVerdict(`${CACHED_CMD} --json`, cached).ok, false);
    assert.equal(harnessVerdict(`${COLD_CMD} --json`, makeJson({
      files: [{ file: 'a.test.ts', status: 'pass', counts: { tests: 2, pass: 1, fail: 0, cancelled: 0, skipped: 1, todo: 0 } }],
    })).ok, false);
    assert.equal(harnessVerdict(`${COLD_CMD} --json`, makeJson({
      files: [{ file: 'a.test.ts', status: 'pass', counts: { tests: 1, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 1 } }],
    })).ok, false);
    assert.equal(harnessVerdict(`${COLD_CMD} --json`, makeJson({
      counts: { files: 0, cached: 0, ran: 0, pass: 0, fail: 0, unaffected: 0 }, files: [],
    })).ok, false);
  });

  test('does not misclassify node --test test/siso-test.test.ts as a siso-test CLI run', () => {
    const tap = [
      'siso-test: 1 files: 0 cached, 1 ran (1 pass, 0 fail)',
      '# tests 1', '# suites 1', '# pass 1', '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 10',
    ].join('\n');
    const v = harnessVerdict('node --test --test-name-pattern=pure.tier test/siso-test.test.ts', tap);
    assert.equal(v.ok, true);
    assert.equal(v.counts?.tests, 1);
  });
});

test('pinTap: a node --test verifier reports TAP on every Node; its own reporter, flags and non-node:test commands are kept', () => {
  assert.equal(pinTap('node --test a.test.ts b.test.ts'), 'node --test --test-reporter=tap a.test.ts b.test.ts');
  assert.equal(pinTap('node --test-name-pattern=x --test a.test.ts'), 'node --test-name-pattern=x --test --test-reporter=tap a.test.ts');
  assert.equal(pinTap('"/usr/bin/node" --test'), '"/usr/bin/node" --test --test-reporter=tap');
  for (const kept of ['node --test --test-reporter=dot a.test.ts', 'node --test-reporter=spec --test a.test.ts', COLD_CMD, 'npm test'])
    assert.equal(pinTap(kept), kept);
});

/** What each planted file holds beside one test that passes, and what a clean green makes of it. */
const PLANTS: Readonly<Record<string, readonly [text: string, reason: RegExp]>> = {
  passes: ["test('b', () => {});", /^true 2\/2 passed/],
  fails: ["test('b', () => { throw new Error('planted'); });", /^false node:test summary shows 1 fail/],
  skipped: ["test('b', { skip: 'planted' }, () => {});", /^false node:test summary shows 1 skipped/],
  pending: ["test('b', { todo: 'planted' }, () => {});", /^false node:test summary shows 1 todo/],
  'skipped-suite': ["describe('s', { skip: 'planted' }, () => { test('b', () => {}); });", /^false node:test left out s /],
  'pending-suite': ["describe('s', { todo: 'planted' }, () => { test('b', () => {}); });", /^false node:test summary shows 1 todo/],
  'suite-within': ["describe('o', () => { test('a', () => {}); describe('s', { skip: 'planted' }, () => {}); });", /^false node:test left out s /],
  'looks-skipped': ["describe('x # SKIP', () => { test('y # TODO', () => { console.log('ok 1 - z # SKIP'); }); });", /^true 2\/2 passed/],
};
describe('the prover and siso-test call the same file a clean green', { concurrency: 4 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-harness-')), names = Object.keys(PLANTS);
  after(() => { rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  for (const [name, [text]] of Object.entries(PLANTS)) {
    writeFileSync(join(dir, `${name}.test.ts`), `import { describe, test } from 'node:test';\nvoid describe;\ntest('mine', () => {});\n${text}\n`);
  }
  const suite = runSuite({ root: dir, mode: 'cold', changed: false, base: 'HEAD', concurrency: 2, timeoutMs: 20_000, isolation: 'process', trace: 'off',
    files: names.map((n) => `${n}.test.ts`) });
  // Spec does not mark what a test prints, so there a print that looks like the mark is red too: the safe side, and TAP is what is pinned.
  const cases = Object.entries(PLANTS).flatMap(([name, [, want]]) =>
    (name === 'looks-skipped' ? ['tap'] : ['tap', 'spec']).map((r) => ({ name, want, reporter: r })));
  for (const { name, want, reporter } of cases) test(`${name}, read from ${reporter}`, async () => {
    const cmd = `node --test --test-reporter=${reporter} ${name}.test.ts`, r = await runCmd(cmd, { cwd: dir, env: process.env, timeoutMs: 20_000 });
    const v = harnessVerdict(cmd, r.out), other = (await suite).files.find((f) => f.file === `${name}.test.ts`);
    assert.match(`${v.ok} ${v.reason}`, want, r.out);
    assert.equal(v.ok, other?.status === 'pass', `siso-test says ${other?.status}`);
  });
});

test('a passing file cannot mask an empty or skipped one', () => {
  const pass = { status: 'pass', counts: { tests: 1, pass: 1, assertions: 1, fail: 0, skipped: 0, cancelled: 0, todo: 0 } };
  const check = (second: unknown) => harnessVerdict(COLD_CMD, JSON.stringify({
    schema: 'siso.test/1', mode: 'cold', ok: true, counts: { files: 2, ran: 2, cached: 0, pass: 2, fail: 0 }, files: [pass, second],
  }));
  assert.equal(check(pass).ok, true);
  assert.equal(check({ status: 'skipped' }).ok, false);
  assert.equal(check({ ...pass, counts: { ...pass.counts, assertions: 0 } }).ok, false);
  assert.equal(check({ ...pass, counts: { ...pass.counts, tests: 0, pass: 0 } }).ok, false);
});
