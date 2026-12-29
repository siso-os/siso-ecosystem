// Catches: a test that a change reaches and that is not run. The record is Node's own, from real test runs; what it does not know must
// go to the static answer.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { makeTmp, put } from '../../test-support/support.ts';
import { buildImpactIndex, classifyChange, mergeImpactIndex, parseV8CoverageDir, selectImpactedTests, type TestCoverage } from './index.ts';

const NOW = { allTestFiles: ['src/a.test.ts', 'src/b.test.ts'] };
const never = (f: string): string[] => assert.fail(`no fallback was needed for ${f}`);
const SRC = (name: string, n: number): string =>
  `export function ${name}(x: number): number {\n  if (x < 0) {\n    return -${n};\n  }\n  return x + ${n};\n}\n`;
const TEST = (name: string, n: number): string => `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n`
  + `import { ${name} } from './${name}.ts';\n`
  + `test('${name}', () => { assert.equal(${name}(1), ${n + 1}); });\n`;

test('a real node --test run: a.ts selects a.test.ts alone, and a file nobody has seen falls back', (t) => {
  const repo = makeTmp(t), dir = join(repo, '.cov');
  put(repo, { 'package.json': { type: 'module' }, 'src/a.ts': SRC('a', 1), 'src/b.ts': SRC('b', 2),
    'src/a.test.ts': TEST('a', 1), 'src/b.test.ts': TEST('b', 2) });
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_V8_COVERAGE: dir };
  delete env['NODE_TEST_CONTEXT'];
  const run = spawnSync(process.execPath, ['--test', 'src/a.test.ts', 'src/b.test.ts'], { cwd: repo, env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(run.status, 0, run.stdout + run.stderr);

  const seen = parseV8CoverageDir(dir, repo), index = buildImpactIndex(seen);
  assert.deepEqual(seen.map((s) => [s.testFile, Object.keys(s.sources)]), [['src/a.test.ts', ['src/a.ts']], ['src/b.test.ts', ['src/b.ts']]]);
  const source = SRC('a', 1), parts = seen[0]?.sources['src/a.ts'] ?? [], text = parts.map(([from, to]) => source.slice(from, to)).join('');
  assert.match(text, /return x \+ 1/);
  assert.doesNotMatch(text, /return -1/, 'the branch that did not run is not covered');

  assert.deepEqual(selectImpactedTests(index, ['src/a.ts'], never, NOW), { tests: ['src/a.test.ts'], fallback: [], cutOff: [] });
  assert.deepEqual(selectImpactedTests(index, ['src/b.test.ts'], never, NOW).tests, ['src/b.test.ts']);
  const asked: string[] = [], all = (f: string): string[] => { asked.push(f); return NOW.allTestFiles; };
  const unknown = selectImpactedTests(index, ['src/new.ts', 'package.json'], all, NOW);
  assert.deepEqual([unknown.tests, asked], [['src/a.test.ts', 'src/b.test.ts'], ['src/new.ts', 'package.json']]);

  const next = (to: string) => (f: string) => classifyChange(source, to, f);
  const comment = selectImpactedTests(index, ['src/a.ts'], never, { ...NOW, changeOf: next(`// why\n${source}`) });
  assert.deepEqual(comment, { tests: [], fallback: [], cutOff: ['src/a.ts'] });
  assert.deepEqual(selectImpactedTests(index, ['src/a.ts'], never, { ...NOW, changeOf: next(source.replace('x + 1', 'x + 3')) }).tests, ['src/a.test.ts']);
});

const cover = (testFile: string, ...files: string[]): TestCoverage => ({ testFile, sources: Object.fromEntries(files.map((f) => [f, [[0, 1]] as const])) });

test('a merge replaces what a test did before, and a file no test loads any more is unknown again', () => {
  const first = buildImpactIndex([cover('a.test.ts', 'a.ts', 'both.ts'), cover('b.test.ts', 'both.ts')]);
  assert.deepEqual(first.tests, { 'a.ts': ['a.test.ts'], 'both.ts': ['a.test.ts', 'b.test.ts'] });
  const next = mergeImpactIndex(first, buildImpactIndex([cover('a.test.ts', 'c.ts')]));
  assert.deepEqual(next.tests, { 'both.ts': ['b.test.ts'], 'c.ts': ['a.test.ts'] });
  assert.deepEqual(next.knownSourceFiles, ['both.ts', 'c.ts']);
  assert.deepEqual(next.knownTestFiles, ['a.test.ts', 'b.test.ts']);
  const gone = selectImpactedTests(next, ['a.ts'], () => ['b.test.ts'], { allTestFiles: next.knownTestFiles });
  assert.deepEqual(gone, { tests: ['b.test.ts'], fallback: ['a.ts'], cutOff: [] });
});

test('a changed test, a helper that is one, and a test without a record always run', () => {
  const index = buildImpactIndex([cover('a.test.ts', 'a.ts', 'b.test.ts'), cover('b.test.ts')]);
  const options = { allTestFiles: ['a.test.ts', 'b.test.ts', 'late.test.ts'], changeOf: () => 'comment_only' as const };
  assert.deepEqual(selectImpactedTests(index, ['a.ts', 'b.test.ts'], never, options), { tests: ['b.test.ts', 'late.test.ts'], fallback: [], cutOff: ['a.ts'] });
  assert.deepEqual(selectImpactedTests(index, ['b.test.ts'], never, { allTestFiles: index.knownTestFiles }).tests, ['a.test.ts', 'b.test.ts']);
});

test('an edit in a branch that no test took still runs every test that loads the file', () => {
  const source = SRC('a', 1), index = buildImpactIndex([{ testFile: 'a.test.ts', sources: { 'a.ts': [[0, 40], [60, source.length]] } }]);
  const changeOf = (f: string) => classifyChange(source, source.replace('return -1', 'return 1'), f);
  assert.equal(changeOf('a.ts'), 'body_only');
  assert.deepEqual(selectImpactedTests(index, ['a.ts'], never, { allTestFiles: ['a.test.ts'], changeOf }).tests, ['a.test.ts']);
});

test('a known source without a test falls back, also for a comment', () => {
  const full = buildImpactIndex([cover('a.test.ts', 'a.ts')]);
  for (const tests of [{}, { 'a.ts': [] }]) {
    const got = selectImpactedTests({ ...full, tests }, ['a.ts'], () => ['wide.test.ts'], { allTestFiles: ['a.test.ts'], changeOf: () => 'comment_only' });
    assert.deepEqual(got, { tests: ['wide.test.ts'], fallback: ['a.ts'], cutOff: [] });
  }
});

test('a record of another Node is widened by the static answer, and never merged with this one', () => {
  const now = buildImpactIndex([cover('a.test.ts', 'a.ts')]), old = buildImpactIndex([cover('a.test.ts', 'a.ts'), cover('b.test.ts', 'b.ts')], 'v0.0.1');
  assert.deepEqual([now.nodeVersion, old.nodeVersion], [process.version, 'v0.0.1']);
  const options = { allTestFiles: ['a.test.ts', 'b.test.ts'], changeOf: () => 'comment_only' as const };
  const got = selectImpactedTests(old, ['a.ts', 'b.test.ts'], () => ['wide.test.ts'], options);
  assert.deepEqual(got, { tests: ['a.test.ts', 'b.test.ts', 'wide.test.ts'], fallback: ['a.ts', 'b.test.ts'], cutOff: [] });
  assert.deepEqual(mergeImpactIndex(old, now), now);
  assert.deepEqual(selectImpactedTests(mergeImpactIndex(old, now), ['a.ts'], never, options).tests, ['b.test.ts'], 'the forgotten test runs');
});

test('a test that reads source as text runs for a comment', () => {
  const index = buildImpactIndex([cover('a.test.ts', 'a.ts'), cover('shape.test.ts')]);
  const options = { allTestFiles: index.knownTestFiles, sourceReadingTests: ['shape.test.ts'], changeOf: () => 'comment_only' as const };
  assert.deepEqual(selectImpactedTests(index, ['a.ts'], never, options), { tests: ['shape.test.ts'], fallback: [], cutOff: ['a.ts'] });
  assert.deepEqual(selectImpactedTests(index, [], never, options).tests, []);
});

test('ranges nest, other scripts are left out, and a program without a test counts for all of them', (t) => {
  const repo = makeTmp(t), url = (f: string): string => pathToFileURL(join(repo, f)).href;
  const range = (startOffset: number, endOffset: number, count: number) => ({ startOffset, endOffset, count });
  const script = (at: string, ...ranges: ReturnType<typeof range>[]) => ({ url: at, functions: [{ functionName: '', ranges }] });
  put(repo, {
    'cov/coverage-1-1-0.json': { result: [
      script(url('x.test.ts'), range(0, 9, 1)), script('node:fs', range(0, 9, 1)), script(url('node_modules/p/i.js'), range(0, 9, 1)),
      script('file:///elsewhere/q.ts', range(0, 9, 1)), script(url('dead.ts'), range(0, 9, 0)),
      { url: `${url('my file.ts')}?v=1`, functions: [{ ranges: [range(0, 100, 1), range(10, 50, 0), range(20, 30, 2)] }, { ranges: [range(60, 70, 0)] }] },
    ] },
    'cov/coverage-2-1-0.json': { result: [script(url('y.test.ts'), range(0, 9, 1))] },
    'cov/coverage-3-1-0.json': { result: [script(url('cli.ts'), range(0, 5, 1))] },
    'cov/other.json': 'not coverage',
    'bad/coverage-1-1-0.json': '{"result":[{"url":"file:///a"',
    'odd/coverage-1-1-0.json': { result: [{ url: url('a.ts') }] },
  });
  assert.deepEqual(parseV8CoverageDir(join(repo, 'cov'), repo), [
    { testFile: 'x.test.ts', sources: { 'cli.ts': [[0, 5]], 'my file.ts': [[0, 10], [20, 30], [50, 60], [70, 100]] } },
    { testFile: 'y.test.ts', sources: { 'cli.ts': [[0, 5]] } },
  ]);
  const one = parseV8CoverageDir(join(repo, 'cov'), repo, { testFile: 'x.test.ts' });
  assert.deepEqual(one.map((c) => [c.testFile, Object.keys(c.sources)]), [['x.test.ts', ['cli.ts', 'my file.ts', 'y.test.ts']]]);
  assert.throws(() => parseV8CoverageDir(join(repo, 'bad'), repo));
  assert.throws(() => parseV8CoverageDir(join(repo, 'odd'), repo), /not V8 coverage/);
});
