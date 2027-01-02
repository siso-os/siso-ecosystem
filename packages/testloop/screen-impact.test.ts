import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, makeTmp, put } from '../../test-support/harness.ts';
import { main } from './bin/siso-screen-impact.ts';
import {
  askedTests, browserRegistration, definePartition, partsBelowFloor, shortParts, surfaceTestsFor, surfaceUses,
} from './screen-impact.ts';
import type { SurfaceConfig } from './screen-impact.ts';

const SUITE: Readonly<Record<string, string>> = {
  'web/package.json': '{}',
  'web/testing/harness.ts': 'export const h = 1;',
  'web/apps/shop/package.json': '{}',
  'web/apps/shop/src/page.tsx': "import { W } from './widget.js';\nimport { B } from '@acme/ui/button';\nexport const page = [W, B, 'money/referrals'];",
  'web/apps/shop/src/widget.tsx': 'export const W = 1;',
  'web/apps/shop/src/money/referrals.ts': 'export const r = 1;',
  'web/apps/shop/src/styles/a.css': 'a {}',
  'web/apps/shop/src/styles/b.css': 'b {}',
  'web/apps/shop/src/page.test.ts': "import { page } from './page.js';\nvoid page;",
  'web/apps/shop/src/theme.test.ts': "import { readFileSync } from 'node:fs';\nfor (const n of ['a', 'b']) readFileSync(`./styles/${n}.css`);",
  'web/apps/shop/src/alias.test.ts': "import { W } from '@/widget';\nvoid W;",
  'web/apps/admin/package.json': '{}',
  'web/apps/admin/src/admin.ts': 'export const a = 1;',
  'web/apps/admin/src/admin.test.ts': "import { a } from './admin.ts';\nvoid a;",
  'web/apps/admin/src/tree.test.ts': "import { readdirSync } from 'node:fs';\nreaddirSync('.');",
  'web/packages/ui/package.json': JSON.stringify({ exports: { './button': './src/button.ts' } }),
  'web/packages/ui/src/button.ts': 'export const B = 1;',
  'web/packages/ui/src/button.test.ts': "import { B } from './button.ts';\nvoid B;",
};

const CFG: SurfaceConfig = {
  root: 'web/',
  everywhere: /^web\/testing\/|(?:^|\/)(?:package-lock\.json|tsconfig[^/]*\.json)$/,
  alias: (from) => (from.startsWith('web/apps/shop/') ? 'web/apps/shop/src' : null),
  packages: { '@acme/ui': 'web/packages/ui' },
};

const read = (p: string): string => {
  const body = SUITE[p];
  if (body === undefined) throw new Error(`read of a file outside the suite: ${p}`);
  return body;
};
const uses = surfaceUses(CFG, new Set(Object.keys(SUITE)), read);
const reach = (...changed: string[]): string[] | null => surfaceTestsFor(CFG, uses, changed);
const LISTER = 'web/apps/admin/src/tree.test.ts';

test('quoted paths, built names, the @/ alias and package exports all count as uses', () => {
  assert.deepEqual(reach('web/packages/ui/src/button.ts'),
    ['web/apps/shop/src/page.test.ts', LISTER, 'web/packages/ui/src/button.test.ts'].toSorted(), 'a package export reaches the page that imports it by name');
  assert.deepEqual(reach('web/apps/shop/src/styles/b.css'), ['web/apps/shop/src/theme.test.ts', LISTER].toSorted(), '`./styles/${n}` uses the folder');
  assert.deepEqual(reach('web/apps/shop/src/widget.tsx'),
    ['web/apps/shop/src/alias.test.ts', 'web/apps/shop/src/page.test.ts', LISTER].toSorted(), './widget.js is the .tsx beside it; @/widget its alias');
  assert.deepEqual(reach('web/apps/admin/src/admin.ts'), ['web/apps/admin/src/admin.test.ts', LISTER].toSorted());
  assert.deepEqual(reach('docs/guide.md'), [LISTER], 'a test that lists folders runs whatever changed');
});

test('what nobody can bound reaches every test: harness, installs, or a suite file the map never saw', () => {
  assert.equal(reach('web/testing/harness.ts'), null);
  assert.equal(reach('web/apps/shop/tsconfig.json'), null);
  assert.equal(reach('web/apps/shop/src/new-page.tsx'), null);
  // Planted: without the everywhere rule the harness would reach only the lister and every other test would be skipped.
  const blind = surfaceTestsFor({ ...CFG, everywhere: /^$/ }, uses, ['web/testing/harness.ts']);
  assert.deepEqual(blind, [LISTER], 'the guard is what makes the harness reach everything');
});

test('a string in a page is an address, not a file: only test-side files resolve bare paths and folders', () => {
  const page = uses.usedBy.get('web/apps/shop/src/widget.tsx');
  assert.ok(page?.has('web/apps/shop/src/page.tsx'));
  const addressed = uses.usedBy.get('web/apps/shop/src/money/referrals.ts');
  assert.equal(addressed, undefined, "'money/referrals' in a page is a route, though a file of that name sits beside it");
  assert.deepEqual(reach('web/apps/shop/src/money/referrals.ts'), [LISTER]);
});

const PARTS = [
  'shared', 'shop-show', 'shop-pages', 'shop', 'browser', 'admin', 'admin-browser', 'api-contracts', 'api-routes', 'api-members', 'api-pages', 'api-widgets',
] as const;
type Part = (typeof PARTS)[number];
const IN_BROWSER = new Set(['web/apps/shop/src/live.test.ts', 'web/apps/admin/src/board.test.ts']);
const partition = definePartition<Part>(PARTS, [
  ['admin-browser', (f) => IN_BROWSER.has(f) && f.startsWith('web/apps/admin/')],
  ['browser', (f) => IN_BROWSER.has(f)],
  ['admin', (f) => f.startsWith('web/apps/admin/')],
  ['shop-show', (f) => f.startsWith('web/apps/shop/src/show-')],
  ['shop-pages', (f) => f.startsWith('web/apps/shop/src/pages/')],
  ['shop', (f) => f.startsWith('web/apps/shop/')],
  ['api-contracts', (f) => f.startsWith('web/packages/contracts/')],
  ['api-widgets', (f) => f.startsWith('web/apps/api/tests/widgets/')],
  ['api-routes', (f) => f.startsWith('web/apps/api/tests/')],
  ['api-members', (f) => f.startsWith('web/apps/api/src/members/')],
  ['api-pages', (f) => f.startsWith('web/apps/api/')],
], 'shared');
const runner = (p: Part): string => `ci/screens-${p}.test.ts`;

test('a 12-part suite runs only the parts a change reaches; a changed runner always runs; unknown reach runs all', () => {
  assert.equal(partition.parts.length, 12);
  assert.equal(partition.partOf('web/apps/admin/src/board.test.ts'), 'admin-browser');
  assert.equal(partition.partOf('web/apps/shop/src/live.test.ts'), 'browser');
  assert.equal(partition.partOf('web/apps/api/tests/widgets/w.test.ts'), 'api-widgets');
  assert.equal(partition.partOf('web/lib/x.test.ts'), 'shared', 'the fallback takes what no rule names');
  const selected = [...PARTS.map(runner), 'core/unit.test.ts'];
  const short = shortParts({ selected, runnerOf: runner, partition, reached: ['web/apps/shop/src/page.test.ts'], changed: [] });
  assert.ok(short !== null);
  assert.deepEqual(short.parts, ['shop']);
  assert.deepEqual(short.tests, [runner('shop'), 'core/unit.test.ts']);
  assert.equal(short.idle.length, 11);
  const edited = shortParts({ selected, runnerOf: runner, partition, reached: [], changed: [runner('api-pages')] });
  assert.deepEqual(edited?.tests, [runner('api-pages'), 'core/unit.test.ts']);
  assert.equal(shortParts({ selected, runnerOf: runner, partition, reached: null, changed: [] }), null);
  assert.equal(shortParts({ selected: ['core/unit.test.ts'], runnerOf: runner, partition, reached: [], changed: [] }), null);
});

test('partition guards: misnamed parts throw, a part that stops matching falls below its floor', () => {
  assert.throws(() => definePartition(['a', 'a'], [], 'a'), /named twice/);
  assert.throws(() => definePartition<string>(['a'], [['b', () => true]], 'a'), /b is not one of the parts/);
  const tests = ['web/apps/admin/src/a.test.ts', 'web/apps/admin/src/board.test.ts', 'web/apps/shop/src/x.test.ts'];
  const floor = Object.fromEntries(PARTS.map((p) => [p, 0])) as Record<Part, number>;
  assert.deepEqual(partsBelowFloor(partition, tests, { ...floor, admin: 1, 'admin-browser': 1, shop: 1 }), []);
  // Planted: the admin rule renamed its folder, so its tests fall through to `shared` and the admin part would run nothing.
  const drifted = definePartition<Part>(PARTS, [['admin', (f) => f.startsWith('web/apps/admn/')]], 'shared');
  assert.deepEqual(partsBelowFloor(drifted, tests, { ...floor, admin: 1 }), ['admin: 0 tests, floor 1']);
});

test('browser tests must be registered, and a registration that names no test is stale', () => {
  const files: Readonly<Record<string, string>> = {
    'a.test.ts': "import puppeteer from 'puppeteer-core';",
    'b.test.ts': "const { chromium } = await import('playwright');",
    'c.test.ts': "import { x } from './x.ts';",
  };
  const r = browserRegistration(Object.keys(files), (p) => files[p] ?? '', new Set(['a.test.ts', 'gone.test.ts']));
  assert.deepEqual(r, { unregistered: ['b.test.ts'], stale: ['gone.test.ts'] });
});

test('a pre-merge list names tests by repo path, and a name written any other way is refused, never silently empty', () => {
  const files = ['web/a.test.ts', 'web/b.test.ts'];
  assert.deepEqual(askedTests(files, undefined), files);
  assert.deepEqual(askedTests(files, '\n'), files);
  assert.deepEqual(askedTests(files, 'web/b.test.ts\n'), ['web/b.test.ts']);
  for (const bad of ['./web/a.test.ts', '/abs/web/a.test.ts', 'web/a.ts', 'web/a b.test.ts']) assert.throws(() => askedTests(files, bad), /repo-relative/);
});

test('siso screen-impact names the reached tests of a real git repo, ALL for what nobody can bound, 2 on bad usage', (t) => {
  const repo = makeTmp(t, 'screen-impact-cli');
  put(repo, SUITE);
  git(repo, 'init', '-q');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'suite');
  const run = (...argv: string[]): readonly [number, string] => {
    const out: string[] = [];
    return [main(argv, repo, (s) => { out.push(s); }), out.join('')];
  };
  const flags = ['--suite', 'web', '--alias', 'web/apps/shop/src', '--package', '@acme/ui=web/packages/ui', '--everywhere', '^web/testing/'];
  assert.deepEqual(run(...flags, '--base', 'HEAD'), [0, 'web/apps/admin/src/tree.test.ts\n'], 'nothing changed: only the test that lists folders');
  writeFileSync(join(repo, 'web/apps/shop/src/widget.tsx'), 'export const W = 2;');
  assert.deepEqual(run(...flags, '--base', 'HEAD'),
    [0, ['web/apps/admin/src/tree.test.ts', 'web/apps/shop/src/alias.test.ts', 'web/apps/shop/src/page.test.ts'].map((f) => `${f}\n`).join('')]);
  assert.deepEqual(run(...flags, '--changed', 'web/testing/harness.ts'), [0, 'ALL\n'], 'the harness reaches every test');
  rmSync(join(repo, 'web/apps/shop/src/money/referrals.ts'));
  assert.match(run(...flags, '--base', 'HEAD', '--json')[1], /"all": true/, 'a deleted suite file: the map no longer knows who used it');
  // Planted: without --alias the @/widget use is lost, so alias.test.ts must drop out of the answer.
  const blind = run('--suite', 'web', '--package', '@acme/ui=web/packages/ui', '--changed', 'web/apps/shop/src/widget.tsx')[1];
  assert.doesNotMatch(blind, /alias\.test\.ts/);
  assert.equal(run('--suite', 'web')[0], 2, 'neither --base nor --changed');
  assert.equal(run(...flags, '--base', 'HEAD', '--changed', 'x.ts')[0], 2, 'both');
  assert.equal(run('--suite', 'web', '--package', 'broken', '--changed', 'x.ts')[0], 2, 'a --package that is not NAME=DIR');
  assert.equal(run('--suite', 'web', '--base', 'no-such-ref')[0], 2, 'a base git does not know');
});
