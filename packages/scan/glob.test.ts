import assert from 'node:assert/strict';
import { test } from 'node:test';
import { globMatcher, globToRegExp, isIgnored, parseGitignore } from './glob.ts';

test('config globs: ** spans directories, * stays in one, a bare name matches a basename anywhere', () => {
  assert.ok(globToRegExp('apps/**/core/**').test('apps/box/x/core/plan.ts'));
  assert.ok(globToRegExp('**/*-core.ts').test('a/b/demo-core.ts'));
  assert.ok(globToRegExp('**/*-core.ts').test('demo-core.ts'));
  assert.ok(!globToRegExp('apps/*').test('apps/box/x'));
  assert.ok(globToRegExp('index.*').test('packages/x/index.ts'));
  assert.ok(globToRegExp('docs', true).test('docs'));
  assert.ok(!globToRegExp('docs', true).test('apps/docs'));
  assert.equal(globMatcher([])('x'), false);
});

test('gitignore: unanchored, anchored, directory-only, negation and escaped spaces', () => {
  const rules = [
    ...parseGitignore('node_modules\n*.log\n/build/\n!keep.log\n*\\ 2\n# comment\n', ''),
    ...parseGitignore('secret.txt\n/local\n', 'apps/web'),
  ];
  assert.ok(isIgnored(rules, 'a/b/x.log', false));
  assert.ok(!isIgnored(rules, 'a/keep.log', false), 'a later negation re-includes');
  assert.ok(isIgnored(rules, 'build', true));
  assert.ok(!isIgnored(rules, 'build', false), 'build/ ignores only a directory');
  assert.ok(!isIgnored(rules, 'apps/build', true), '/build is anchored to the root');
  assert.ok(isIgnored(rules, 'src 2', true), 'escaped trailing space is kept');
  assert.ok(isIgnored(rules, 'apps/web/deep/secret.txt', false), 'a nested file applies below its directory');
  assert.ok(!isIgnored(rules, 'apps/other/secret.txt', false), 'and only there');
  assert.ok(isIgnored(rules, 'apps/web/local', false));
  assert.ok(!isIgnored(rules, 'apps/web/x/local', false));
});

test('globMatcher: 0, 1 and N patterns match identically for anchored, unanchored, classes and metacharacters', () => {
  const cases: readonly (readonly [readonly string[], boolean])[] = [
    [[], false],
    [[], true],
    [['docs'], true],
    [['docs'], false],
    [['apps/**/core/**'], false],
    [['**/*.core.ts', 'index.*', 'file?.ts', 'a/[!x-z].ts', 'a+b(1)$c{d}|e.ts'], false],
    [['**/core/**', '**/plan.ts', '**/*-core.ts', '**/*.core.ts'], false],
    [['**/*/foo.ts', '*.api.*', '**/a', '**/*', '**'], false],
    [['apps/*', 'packages/*/src/**', 'docs', 'a/[0-9][!a].ts'], true],
  ];
  const samples = [
    'docs', 'apps/docs', 'apps/a/core/x.ts', 'apps/a/b/core/c/d.ts', 'apps/web', 'apps/web/x',
    'core/a.ts', 'core/a\nb.ts', 'plan.ts', 'a/plan.ts', 'a/my-core.ts', 'my-core.ts', 'a/b/foo.ts', 'foo.ts',
    'packages/lib/src/a/b.ts', 'x/y/foo.core.ts', 'packages/x/index.ts', 'packages/x/mod.api.ts', 'dir/file1.ts', 'dir/file12.ts',
    'a/a.ts', 'a/y.ts', 'a/3b.ts', 'a/3a.ts', 'dir/a+b(1)$c{d}|e.ts', 'dir/a+b(1)$c{d}Xe.ts', 'other.ts', 'a', 'x/a', 'xfoo.ts',
  ];
  for (const [globs, anchored] of cases) {
    const matcher = globMatcher(globs, anchored);
    const expected = globs.map((g) => globToRegExp(g, anchored));
    for (const sample of samples) {
      assert.equal(matcher(sample), expected.some((r) => r.test(sample)), `${JSON.stringify(globs)} anchored=${String(anchored)} path=${sample}`);
    }
  }
});
