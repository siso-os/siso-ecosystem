import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { harnessVerdict, pinTap } from './harness.ts';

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
