// Negative-control, planted-bug, fail-closed matrix, and select() integration tests for symbol-select.ts.
// One shared source module holds two functions (alpha, beta) and five tests call them (one calls alpha, four call beta).
// Mutating alpha must select only the alpha test (5 -> 1), and that test must be the only one turned red (0 false negatives).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { parseJson } from '../contract/contract.api.ts';
import { makeGraph } from './graph.ts';
import { select } from './select.ts';
import type { Candidate } from './select.ts';
import {
  buildSymbolMap,
  executedLines,
  explicitChanges,
  gitBaseShas,
  gitChanges,
  hunkLines,
  parseUnifiedDiff,
  readSymbolMap,
  repoTests,
  selectSymbolTests,
  SYMBOL_MAP_SCHEMA,
  toRanges,
  writeSymbolMap,
} from './symbol-select.ts';
import type { SymbolMap, SymbolSelection } from './symbol-select.ts';

const SELF = join(import.meta.dirname, 'symbol-select.ts');
const MATH = [
  'export function alpha(x: number): number {', // 1
  '  const doubled: number = x * 2;', //           2
  '  return doubled + 1;', //                      3
  '}', //                                          4
  '', //                                           5
  'export function beta(x: number): number {', //  6
  '  const tripled: number = x * 3;', //           7
  '  return tripled - 1;', //                      8
  '}', //                                          9
  '',
].join('\n');
const ALPHA_TEST = 'tests/alpha.test.ts';
const BETA_TESTS = [1, 2, 3, 4].map((n) => `tests/beta-${n}.test.ts`);
const ALL_TESTS = [ALPHA_TEST, ...BETA_TESTS].toSorted();

function sh(dir: string, args: readonly string[]): string {
  const r = spawnSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd: dir, encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

/** A fresh committed fixture repo. */
function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'siso-symsel-'));
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, 'tests'));
  writeFileSync(join(dir, 'package.json'), '{ "type": "module" }\n');
  writeFileSync(join(dir, 'src', 'math.ts'), MATH);
  writeFileSync(join(dir, 'src', 'rates.json'), '{ "rate": 2 }\n');
  writeFileSync(join(dir, 'src', 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff]));
  const head = "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n";
  writeFileSync(
    join(dir, ALPHA_TEST),
    `${head}import { alpha } from '../src/math.ts';\ntest('alpha', () => { assert.equal(alpha(3), 7); });\n`,
  );
  for (const [i, t] of BETA_TESTS.entries()) {
    const n = i + 1;
    writeFileSync(
      join(dir, t),
      `${head}import { beta } from '../src/math.ts';\ntest('beta ${n}', () => { assert.equal(beta(${n}), ${3 * n - 1}); });\n`,
    );
  }
  sh(dir, ['init', '-q', '-b', 'main']);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'fixture']);
  return dir;
}

const selectAt = (dir: string, map: SymbolMap, base = 'HEAD'): SymbolSelection => {
  const shas = gitBaseShas(dir, base);
  return selectSymbolTests({
    map,
    changes: gitChanges(dir, base),
    baseSha: (f) => shas.get(f) ?? null,
    currentText: (f) => { try { return readFileSync(join(dir, f), 'utf8'); } catch { return null; } },
    repoTests: repoTests(dir),
  });
};

const redTests = (dir: string): string[] =>
  ALL_TESTS.filter(
    (t) => spawnSync(process.execPath, [join(dir, t)], { cwd: dir, stdio: 'ignore', timeout: 30_000 }).status !== 0,
  );

const edit = (dir: string, rel: string, from: string, to: string): void => {
  const p = join(dir, rel);
  const text = readFileSync(p, 'utf8');
  assert.ok(text.includes(from), `${rel} holds ${from}`);
  writeFileSync(p, text.replace(from, to));
};

describe('symbol-level selection over a recorded V8 coverage map', () => {
  let dir = '';
  let map: SymbolMap;
  before(async () => {
    dir = fixture();
    const built = await buildSymbolMap({ root: dir, tests: ALL_TESTS });
    map = built.map;
    assert.deepEqual(built.runs.map((r) => [r.test, r.exit]), ALL_TESTS.map((t) => [t, 0]));
  });
  after(() => { rmSync(dir, { recursive: true, force: true }); });
  const reset = (): void => {
    sh(dir, ['reset', '-q', '--hard', 'HEAD']);
    sh(dir, ['clean', '-qfd']);
  };

  test('the map records alpha body lines for alpha test only and beta body lines for beta tests only', () => {
    const byTest = map.cover['src/math.ts'];
    assert.ok(byTest !== undefined);
    assert.deepEqual(Object.keys(byTest).toSorted(), ALL_TESTS);
    const covers = (t: string, line: number): boolean => (byTest[t]?.r ?? []).some(([a, b]) => line >= a && line <= b);
    for (const line of [2, 3]) {
      assert.ok(covers(ALPHA_TEST, line), `alpha test ran line ${line}`);
      for (const t of BETA_TESTS) assert.ok(!covers(t, line), `${t} never ran alpha line ${line}`);
    }
    for (const line of [7, 8]) {
      assert.ok(!covers(ALPHA_TEST, line), `alpha test never ran beta line ${line}`);
      for (const t of BETA_TESTS) assert.ok(covers(t, line), `${t} ran beta line ${line}`);
    }
  });

  test('mutating alpha selects only the 1 alpha test of 5, the only test the mutation turns red', () => {
    reset();
    edit(dir, 'src/math.ts', 'x * 2', 'x * 4');
    const sel = selectAt(dir, map);
    assert.equal(sel.mode, 'symbol');
    assert.deepEqual(sel.tests, [ALPHA_TEST]);
    assert.equal(sel.known / sel.tests.length, 5);
    const red = redTests(dir);
    assert.deepEqual(red, [ALPHA_TEST], 'mutant is caught by the alpha test and by no other');
    assert.deepEqual(red.filter((t) => !sel.tests.includes(t)), [], 'zero false negatives');

    // Planted-bug check: a selector reading beta lines for an alpha edit misses the red alpha test.
    const shas = gitBaseShas(dir, 'HEAD');
    const buggy = selectSymbolTests({
      map,
      changes: explicitChanges([], ['src/math.ts:7-8']),
      baseSha: (f) => shas.get(f) ?? null,
      currentText: () => MATH,
    });
    assert.notDeepEqual(red.filter((t) => !buggy.tests.includes(t)), [], 'wrong-range selector misses red alpha test');
  });

  test('mutating beta selects the 4 beta tests and not the alpha test', () => {
    reset();
    edit(dir, 'src/math.ts', 'tripled - 1', 'tripled - 2');
    const sel = selectAt(dir, map);
    assert.deepEqual(sel.tests, BETA_TESTS);
    assert.deepEqual(redTests(dir), BETA_TESTS);
  });

  test('explicit --hunks matches git diff and --files without hunks selects whole file', () => {
    reset();
    const shas = gitBaseShas(dir, 'HEAD');
    const sel = selectSymbolTests({
      map,
      changes: explicitChanges([], ['src/math.ts:2']),
      baseSha: (f) => shas.get(f) ?? null,
      currentText: () => MATH,
    });
    assert.deepEqual(sel.tests, [ALPHA_TEST]);
    const whole = selectSymbolTests({
      map,
      changes: explicitChanges(['src/math.ts'], []),
      baseSha: (f) => shas.get(f) ?? null,
      currentText: () => MATH,
    });
    assert.deepEqual(whole.tests, ALL_TESTS, '--files with no hunk counts the whole file');
  });

  for (const [name, change, reason] of [
    ['a manifest', (d: string) => { edit(d, 'package.json', '"module"', '"module", "private": true'); }, /package\.json: manifest/],
    ['an untracked file', (d: string) => { writeFileSync(join(d, 'src', 'extra.ts'), 'export const x = 1;\n'); }, /src\/extra\.ts: untracked/],
    ['a newly added staged file', (d: string) => {
      writeFileSync(join(d, 'src', 'added.ts'), 'export const y = 1;\n');
      sh(d, ['add', 'src/added.ts']);
    }, /src\/added\.ts: added/],
    ['a deleted file', (d: string) => { rmSync(join(d, 'src', 'rates.json')); }, /src\/rates\.json: deleted/],
    ['a binary diff', (d: string) => {
      writeFileSync(join(d, 'src', 'blob.bin'), Buffer.from([0x00, 0xff, 0x10, 0x20]));
    }, /src\/blob\.bin: binary/],
    ['a test file', (d: string) => { edit(d, ALPHA_TEST, 'alpha(3), 7', 'alpha(4), 9'); }, /a test file changed/],
    ['a data file no test executed', (d: string) => { edit(d, 'src/rates.json', '2', '3'); }, /rates\.json: no recorded test executed it/],
    ['an edit that does not parse', (d: string) => { edit(d, 'src/math.ts', 'x * 2;', 'x * ;'); }, /does not parse/],
  ] as const) {
    test(`fail-closed: ${name} selects every known test`, () => {
      reset();
      change(dir);
      const sel = selectAt(dir, map);
      assert.equal(sel.mode, 'full');
      assert.deepEqual(sel.tests, ALL_TESTS);
      assert.match(sel.reasons.join('\n'), reason);
    });
  }

  test('planted bug in an untaken branch: an edit no recorded test executed selects every test, never none', async () => {
    reset();
    const guarded = MATH.replace('  const doubled', "  if (x < 0) {\n    throw new RangeError('below zero');\n  }\n  const doubled");
    writeFileSync(join(dir, 'src/math.ts'), guarded);
    sh(dir, ['commit', '-qam', 'a guard no test takes']);
    try {
      const { map: now } = await buildSymbolMap({ root: dir, tests: ALL_TESTS });
      edit(dir, 'src/math.ts', "throw new RangeError('below zero')", 'return 0');
      const sel = selectAt(dir, now);
      assert.equal(sel.mode, 'full');
      assert.deepEqual(sel.tests, ALL_TESTS);
      assert.match(sel.reasons.join('\n'), /src\/math\.ts:3-3: no recorded test executed these lines/);
      // A second hunk that a test does execute does not speak for the first.
      edit(dir, 'src/math.ts', 'doubled + 1', 'doubled + 1 + 0');
      assert.deepEqual([selectAt(dir, now).mode, selectAt(dir, now).tests], ['full', ALL_TESTS]);
      // A file the map does not have at all, and one it has with nobody in it.
      for (const cover of [{}, { 'src/math.ts': {} }]) assert.deepEqual(selectAt(dir, { ...now, cover }).tests, ALL_TESTS);
    } finally {
      sh(dir, ['reset', '-q', '--hard', 'HEAD~1']);
    }
  });

  test('planted test files the saved map has never seen always run, committed or not, in the CLI too', () => {
    reset();
    const late = 'tests/late.test.ts', loose = 'tests/loose.test.ts';
    writeFileSync(join(dir, late), "import { test } from 'node:test';\ntest('late', () => {});\n");
    sh(dir, ['add', '-A']);
    sh(dir, ['commit', '-qm', 'a test after the map']);
    const mapPath = join(dir, '..', `${dir.split('/').at(-1) ?? 'x'}-late.json`);
    writeSymbolMap(mapPath, map);
    try {
      assert.deepEqual(selectAt(dir, map).tests, [late], 'even with nothing changed');
      edit(dir, 'src/math.ts', 'x * 2', 'x * 4');
      const sel = selectAt(dir, map);
      assert.deepEqual([sel.mode, sel.tests, sel.forced], ['symbol', [ALPHA_TEST, late], [late]]);
      const r = spawnSync(process.execPath, [SELF, 'select', '--root', dir, '--map', mapPath], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(r.stdout, `${ALPHA_TEST}\n${late}\n`, r.stderr);
      writeFileSync(join(dir, loose), '');
      assert.deepEqual(selectAt(dir, map).tests, [...ALL_TESTS, late, loose].toSorted(), 'a full run knows them too');
    } finally {
      rmSync(mapPath, { force: true });
      sh(dir, ['reset', '-q', '--hard', 'HEAD~1']);
    }
  });

  test('planted Node drift: a map of another Node version selects every test', () => {
    reset();
    const old = { ...map, node: 'v0.0.1' };
    edit(dir, 'src/math.ts', 'x * 2', 'x * 4');
    const sel = selectAt(dir, old);
    assert.deepEqual([sel.mode, sel.tests], ['full', ALL_TESTS]);
    assert.match(sel.reasons.join(), /recorded by Node v0\.0\.1, and this is v\d/);
    reset();
    assert.deepEqual(selectAt(dir, old).tests, ALL_TESTS, 'even with nothing changed');
  });

  test('stale recording forces all tests whose recorded source blob differs from base', () => {
    reset();
    edit(dir, 'src/math.ts', 'doubled + 1', 'doubled + 1 + 0');
    sh(dir, ['commit', '-qam', 'alpha drift']);
    try {
      edit(dir, 'src/math.ts', 'tripled - 1', 'tripled - 2');
      const sel = selectAt(dir, map);
      assert.equal(sel.mode, 'symbol');
      assert.deepEqual(sel.tests, ALL_TESTS, 'stale blob forces all tests that executed math.ts');
      assert.deepEqual(sel.forced, ALL_TESTS);
    } finally {
      sh(dir, ['reset', '-q', '--hard', 'HEAD~1']);
    }
  });

  test('select() wired with symbolMap refines 5 importing tests down to 1 and fails closed on manifest edits', () => {
    reset();
    edit(dir, 'src/math.ts', 'x * 2', 'x * 4');
    const graph = makeGraph(dir);
    const rows: Candidate[] = ALL_TESTS.map((file) => ({
      file,
      closure: graph.closure(file),
      found: { hit: false, reason: 'stale', entry: null },
    }));

    const coarse = select(rows, { root: dir, mode: 'cached', changed: true, base: 'HEAD' });
    assert.ok(!('error' in coarse));
    assert.deepEqual(coarse.toRun.map((r) => r.file), ALL_TESTS);

    const refined = select(rows, { root: dir, mode: 'cached', changed: true, base: 'HEAD', symbolMap: map });
    assert.ok(!('error' in refined));
    assert.deepEqual(refined.toRun.map((r) => r.file), [ALPHA_TEST]);
    assert.deepEqual([...refined.unaffected].toSorted(), BETA_TESTS);

    // Manifest edit must fail closed inside select() too.
    edit(dir, 'package.json', '"module"', '"module", "private": true');
    const full = select(rows, { root: dir, mode: 'cached', changed: true, base: 'HEAD', symbolMap: map });
    assert.ok(!('error' in full));
    assert.deepEqual(full.toRun.map((r) => r.file), ALL_TESTS);
  });

  test('the CLI selects through a map file, printing one test per line and summary on stderr', () => {
    reset();
    const mapPath = join(dir, '..', `${dir.split('/').at(-1) ?? 'x'}-map.json`);
    writeSymbolMap(mapPath, map);
    assert.deepEqual(readSymbolMap(mapPath), map);
    try {
      edit(dir, 'src/math.ts', 'x * 2', 'x * 4');
      const r = spawnSync(process.execPath, [SELF, 'select', '--root', dir, '--map', mapPath], {
        encoding: 'utf8', timeout: 30_000,
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, `${ALPHA_TEST}\n`);
      assert.match(r.stderr, /1\/5 test\(s\)/);
      const j = spawnSync(
        process.execPath,
        [SELF, 'select', '--root', dir, '--map', mapPath, '--json', '--hunks', 'src/math.ts:7-8'],
        { encoding: 'utf8', timeout: 30_000 },
      );
      assert.equal(j.status, 0, j.stderr);
      const parsed = parseJson(j.stdout);
      assert.ok(typeof parsed === 'object' && parsed !== null && 'tests' in parsed);
      assert.deepEqual(parsed.tests, BETA_TESTS);
    } finally {
      rmSync(mapPath, { force: true });
    }
  });
});

test('a test that was red while the map was built is always forced in', () => {
  const map: SymbolMap = {
    schema: SYMBOL_MAP_SCHEMA,
    node: process.version,
    tests: { 'a.test.ts': { h: 'ta', exit: 0, ms: 1 }, 'b.test.ts': { h: 'tb', exit: 1, ms: 1 } },
    cover: { 'src.ts': { 'a.test.ts': { h: 's', r: [[1, 2]] }, 'b.test.ts': { h: 's', r: [[9, 9]] } } },
  };
  const shas: Record<string, string> = { 'a.test.ts': 'ta', 'b.test.ts': 'tb', 'src.ts': 's' };
  const sel = selectSymbolTests({
    map,
    changes: explicitChanges([], ['src.ts:1']),
    baseSha: (f) => shas[f] ?? null,
    currentText: () => 'export const a = 1;\n',
  });
  assert.deepEqual(sel.tests, ['a.test.ts', 'b.test.ts']);
  assert.deepEqual(sel.forced, ['b.test.ts']);
  assert.deepEqual(
    selectSymbolTests({ map, changes: [], baseSha: (f) => shas[f] ?? null, currentText: () => null }).tests,
    [],
    'no change, no test',
  );
});

test('executedLines paints nested V8 ranges outermost first so an uncalled function body is excluded', () => {
  const src = 'export function a() {\n  return 1;\n}\nexport function b() {\n  return 2;\n}\n';
  const bStart = src.indexOf('function b');
  const lines = executedLines(src, [
    { ranges: [{ startOffset: 0, endOffset: src.length, count: 1 }] },
    { ranges: [{ startOffset: src.indexOf('function a'), endOffset: bStart - 8, count: 1 }] },
    { ranges: [{ startOffset: bStart, endOffset: src.length - 1, count: 0 }] },
  ]);
  assert.deepEqual(toRanges(lines), [[1, 4], [6, 6]], 'b body line 5 never ran');
});

test('unified-diff hunks map to old-side lines and pure insertions touch both neighbours', () => {
  assert.deepEqual(hunkLines(10, 3), [10, 12]);
  assert.deepEqual(hunkLines(10, 0), [10, 11]);
  assert.deepEqual(hunkLines(0, 0), [1, 1]);
  const patch = [
    'diff --git a/src/x.ts b/src/x.ts', 'index 1..2 100644', '--- a/src/x.ts', '+++ b/src/x.ts',
    '@@ -4 +4 @@', '-a', '+b', '@@ -9,0 +10,2 @@', '+c', '+d',
    'diff --git a/new.ts b/new.ts', 'new file mode 100644', '--- /dev/null', '+++ b/new.ts', '@@ -0,0 +1 @@', '+x',
    'diff --git a/gone.ts b/gone.ts', 'deleted file mode 100644', '--- a/gone.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-x',
    'diff --git a/img.png b/img.png', 'Binary files a/img.png and b/img.png differ',
  ].join('\n');
  assert.deepEqual(parseUnifiedDiff(patch), [
    { file: 'src/x.ts', status: 'modified', lines: [[4, 4], [9, 10]] },
    { file: 'new.ts', status: 'added', lines: [[1, 1]] },
    { file: 'gone.ts', status: 'deleted', lines: [[1, 1]] },
    { file: 'img.png', status: 'binary', lines: [] },
  ]);
});
