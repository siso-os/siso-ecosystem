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
