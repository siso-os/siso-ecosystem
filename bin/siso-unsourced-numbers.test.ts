import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyBaseline, lintText, maskLinkDestinations, type Retired } from './siso-unsourced-numbers.ts';
import { KIT_ROOT, makeTmp, put, runTs } from '../test-support/support.ts';

const SCRIPT = 'bin/siso-unsourced-numbers.ts';
const claims = (md: string) => lintText(md, 'plan.md').map((f) => f.claim);

describe('planted bugs: every claim shape fires RED without a tag', () => {
  const RED: [string, string][] = [
    ['This makes CI 10x faster.', '10x'], ['A 100x win.', '100x'], ['Now 4,029x per test.', '4,029x'], ['It is 10-30x faster.', '10-30x'], ['gain of 1.5× end to end', '1.5×'],
    ['Start-up is <5 ms.', '<5 ms'], ['Done in ≤ 2 s.', '≤ 2 s'], ['&lt;100 ms per run', '&lt;100 ms'], ['Covers 99% of cases.', '99%'], ['Saves 93% of tokens.', '93%'],
    ['| claim | 100x |', '100x'],
  ];
  for (const [text, claim] of RED) {
    test(`RED  ${JSON.stringify(text)}`, () => {
      const f = lintText(text, 'plan.md');
      assert.equal(f.length, 1, JSON.stringify(f));
      assert.equal(f[0]?.claim, claim);
      assert.equal(f[0]?.line, 1);
    });
  }
});

describe('GREEN: tagged, quoted or not a claim', () => {
  const GREEN = [
    '10x faster [MEASURED: packages/radar/benchmarks.json#pg16-rollback-per-test]', 'Under <5 ms [PRIMARY: vendor/docs.md:12]', '99% [DERIVED: 1 - 0.01]', 'the vendor says 10x [VENDOR_CLAIM]',
    'a rumour of 100x [UNVERIFIED]', 'a 10x claim [VENDOR_CLAIM: odiff README]', 'covers `10x` and `<5 ms` in code', '0x1F and 3x3 and v2x are not claims', 'slots × workers ≤ cores',
    'plain prose with no numbers', '<!-- 100x hidden in a comment -->', 'Version 22.23 and 451 migrations and 5 runs',
  ];
  for (const text of GREEN) test(`GREEN ${JSON.stringify(text)}`, () => { assert.deepEqual(claims(text), []); });
  test('the tag may sit on the next line', () => { assert.deepEqual(claims('A 100x gain\n[MEASURED: receipts/a.json]'), []); });
  test('a tag two lines away does not count', () => { assert.deepEqual(claims('A 100x gain\n\n[MEASURED: receipts/a.json]'), ['100x']); });
  test('fenced code blocks are not scanned', () => { assert.deepEqual(claims('```\n10x\n```\nafter'), []); });
  test('a multi-line comment is not scanned', () => { assert.deepEqual(claims('<!--\n100x\n-->\nplain'), []); });
});

describe('Markdown link destinations are not prose (WB-17)', () => {
  const GREEN = [
    '[benchmark](./figures/20x.svg)', '![chart](./figures/20x.svg)', 'see [the PR](https://example.com/org/repo/pull/1234#L45) for details',
    'see [spec](https://example.com/a_(10x)/b "a 99% title") here', 'mirror <https://example.com/10x/99%>', 'raw https://example.com/runs/100x-speed done',
    '[ref]: https://example.com/2x-guide "a 50% title"',
  ];
  for (const text of GREEN) test(`GREEN ${JSON.stringify(text)}`, () => { assert.deepEqual(claims(text), []); });
  test('the visible label is still prose, and plain claims around a link still fire', () => {
    assert.deepEqual(claims('[a 20x speedup](./figures/chart.svg)'), ['20x']);
    assert.deepEqual(claims('The measured throughput increased 20x.'), ['20x']);
    assert.deepEqual(claims('[docs](https://example.com/1234) shows a 10x gain'), ['10x']);
  });
  test('masking keeps every offset, so a finding keeps its line', () => {
    const md = 'intro [x](https://example.com/5x)\nthen 99% of runs';
    assert.equal(maskLinkDestinations(md).length, md.length);
    assert.deepEqual(lintText(md, 'plan.md').map((f) => [f.claim, f.line]), [['99%', 2]]);
  });
  test('a reference-style line that is not a definition stays prose', () => {
    assert.deepEqual(claims('[note]: 10x claim with no source'), ['10x']);
  });
});

describe('a grade with no receipt is still unsourced', () => {
  for (const tag of ['[MEASURED]', '[MEASURED: ]', '[PRIMARY:]', '[DERIVED:   ]']) {
    test(`RED  10x ${tag}`, () => {
      const f = lintText(`10x ${tag}`, 'plan.md');
      assert.equal(f.length, 1);
      assert.equal(f[0]?.kind, 'empty-grade');
      assert.match(f[0]?.message ?? '', /no receipt after the colon/);
    });
  }
});

describe('retired claims', () => {
  const retired = (JSON.parse(readFileSync(join(KIT_ROOT, 'corpus/RETIRED-CLAIMS.json'), 'utf8')) as { claims: Retired[] }).claims;
  const RED = [
    [['We use a ref', 'link clone <5 ms per worker'].join(''), 'R01-REFLINK-5MS'],
    [['PG', 'lite is the default test database'].join(''), 'R02-PGLITE-GATES-RELEASES'],
    [['Stry', 'ker is adopted for mutation'].join(''), 'R03-STRYKER-NODE-TEST'],
    [['Z', '3 proves the matrix in 50 ms'].join(''), 'R04-Z3-50MS'],
    [['o', 'diff is 10-30x faster than pixelmatch'].join(''), 'R05-ODIFF-10-30X'],
    [['a 9', '9% cut in session tokens'].join(''), 'R06-SESSIONSTART-99'],
    [['Ac', 'me is small: rewrite it in a day'].join(''), 'R07-REWRITE-IN-A-DAY'],
  ] as const;
  for (const [text, id] of RED) {
    test(`RED  ${id}`, () => {
      const hit = lintText(`${text} [UNVERIFIED]`, 'plan.md', retired).filter((f) => f.kind === 'retired');
      assert.deepEqual(hit.map((f) => f.claim), [id]);
    });
  }
  test('GREEN: quoting the retired wording in a code span is allowed', () => {
    assert.deepEqual(lintText(['The old claim `ref', 'link clone <5 ms` was falsified.'].join(''), 'plan.md', retired), []);
  });
  test('every retired claim has a receipt reference and a compiling pattern', () => {
    for (const r of retired) { assert.ok(r.reason.length > 20, r.id); assert.doesNotThrow(() => new RegExp(r.pattern, 'iu'), r.id); }
  });
  test('repeated lintText calls return identical findings for retired claims with and without digits', () => {
    const md = [
      'A plain line with no numbers at all.',
      ['PG', 'lite is the default test database.'].join(''),
      'Section 2.4 lists 12 entries and 2026-12-01 dates.',
      'We hit a 10x speedup with `100x` inside backticks and <!-- 99% hidden -->.',
      'Claim 50% with `<!-- [MEASURED: fake] -->` and `[UNVERIFIED]` masked out.',
      'Plain separator line without any grade.',
      ['A ref', 'link clone <5 ms claim with [MEASURED: r.json].'].join(''),
    ].join('\n');
    const first = lintText(md, 'repeat.md', retired);
    const second = lintText(md, 'repeat.md', retired);
    assert.deepEqual(second, first);
    assert.deepEqual(
      first.map((f) => [f.line, f.kind, f.claim]),
      [
        [2, 'retired', 'R02-PGLITE-GATES-RELEASES'],
        [4, 'multiplier', '10x'],
        [5, 'percent', '50%'],
        [7, 'retired', 'R01-REFLINK-5MS'],
      ],
    );
  });
  test('retired regex cache remains accurate past its cap', () => {
    const many: Retired[] = Array.from({ length: 520 }, (_, i) => ({
      id: `R-CAP-${i}`,
      pattern: `retired-token-${i}\\b`,
      reason: 'synthetic cap verification entry',
    }));
    const md = 'retired-token-0 and retired-token-519';
    for (let pass = 0; pass < 2; pass++) {
      const hit = lintText(md, 'cap.md', many).map((f) => f.claim);
      assert.deepEqual(hit, ['R-CAP-0', 'R-CAP-519']);
    }
  });
});

describe('shrink-only baseline', () => {
  const f = lintText('a 10x gain\nand 99% sure', 'doc.md');
  test('baselined findings pass, fresh ones fail', () => {
    const base = f.slice(0, 1).map((x) => `${x.file}::${x.kind}::${x.claim}`);
    const r = applyBaseline(f, base);
    assert.deepEqual(r.fresh.map((x) => x.claim), ['99%']);
    assert.deepEqual(r.stale, []);
  });
  test('an entry the tree no longer needs is stale and fails', () => {
    assert.deepEqual(applyBaseline([], ['doc.md::multiplier::10x']).stale, ['doc.md::multiplier::10x']);
  });
});

describe('CLI', () => {
  test('exit 1 with file:line, Fix: and See: for a planted 100x; exit 0 once tagged', (t) => {
    const d = makeTmp(t);
    put(d, { 'plan.md': '# Plan\nIt will be 100x faster.\n' });
    const bad = runTs(SCRIPT, ['--check', join(d, 'plan.md')], { cwd: d });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /plan\.md:2: "100x" has no \[MEASURED/);
    assert.match(bad.stderr, /Fix: .*\nSee: FIRST-PRINCIPLES-OS\.md/s);
    put(d, { 'plan.md': '# Plan\nIt will be 100x faster [MEASURED: receipts/a.json].\n' });
    assert.equal(runTs(SCRIPT, ['--check', join(d, 'plan.md')], { cwd: d }).status, 0);
  });
  test('scans a directory recursively and skips node_modules', (t) => {
    const d = makeTmp(t);
    put(d, { 'docs/a.md': 'fine', 'docs/deep/b.md': 'bad 10x', 'node_modules/p/c.md': 'bad 10x' });
    const r = runTs(SCRIPT, [d], { cwd: d });
    assert.equal(r.status, 1);
    assert.equal((r.stderr.match(/"10x"/g) ?? []).length, 1);
  });
  test('--write-baseline then --baseline passes; fixing the claim makes the baseline stale (exit 1)', (t) => {
    const d = makeTmp(t);
    put(d, { 'a.md': 'old 10x claim' });
    assert.equal(runTs(SCRIPT, ['--write-baseline', 'base.json', 'a.md'], { cwd: d }).status, 0);
    assert.equal(runTs(SCRIPT, ['--baseline', 'base.json', 'a.md'], { cwd: d }).status, 0);
    put(d, { 'a.md': 'now clean' });
    const stale = runTs(SCRIPT, ['--baseline', 'base.json', 'a.md'], { cwd: d });
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /stale baseline entry/);
  });
  test('exit 2 on no targets, a missing path, an unknown flag', (t) => {
    const d = makeTmp(t);
    assert.equal(runTs(SCRIPT, [], { cwd: d }).status, 2);
    assert.equal(runTs(SCRIPT, [join(d, 'nope.md')], { cwd: d }).status, 2);
    assert.equal(runTs(SCRIPT, ['--wat', 'x'], { cwd: d }).status, 2);
  });
});
