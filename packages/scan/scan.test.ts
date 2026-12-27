import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import type { ScanSpec } from './facts.ts';
import { NO_WORDS, pass } from './pass.ts';
import { createResolver } from './resolve.ts';
import { scan } from './scan.ts';
import type { ScanResult } from './scan.ts';
import { listedBut, walk } from './walk.ts';

const SALT = 'fixture-salt:';
// A made-up drill name standing in for a hashed real creator: the list holds only its hash.
const HIDDEN = 'zzqqdrill';
const spec: ScanSpec = {
  testPattern: String.raw`(?:^|/)(?:test|tests|fixtures?)/|\.(?:test|spec)\.[a-z]+$`,
  bundleBytes: 400_000,
  maxTextBytes: 1_000_000,
  pureGlobs: ['**/*.core.ts'],
  keepTextKinds: ['sql'],
  money: { words: ['amount', 'cents', 'fee', 'price'], notAmountWords: ['rate'], exemptMarker: 'float-money:' },
  roles: { identifierWords: ['role', 'roles'], names: ['Admin', 'Chatter'], calls: ['hasRole'], exemptMarker: 'capability-ok:' },
  flaky: { fakeClockMarkers: ['mock.timers.enable'], sleepMinMs: 250 },
  claims: [{ id: 'twelve-gb', wrong: 'box (has|is) 12 ?gb' }],
  claimSkip: [],
  secrets: { allowMarker: 'secret-scan-ok:', realCreators: { salt: SALT, hashes: [createHash('sha256').update(SALT + HIDDEN).digest('hex')] } },
};

let root = '';
let seen: ScanResult;
const put = (rel: string, text: string): void => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'siso-gates-scan-'));
  put('.gitignore', 'dist/\n*.log\n');
  put('apps/web/.gitignore', 'gen/\n');
  put('dist/out.js', 'export const x = 1;\n');
  put('apps/web/gen/g.ts', 'export const g = 1;\n');
  put('debug.log', 'x');
  put('node_modules/pkg/index.js', 'module.exports = 1;\n');
  put('packages/lib/package.json', JSON.stringify({ name: '@acme/lib', exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' }, './*': './dist/*.js' } }));
  put('packages/lib/src/index.ts', "export const one = 1;\nexport default 2;\nexport { one as uno };\nexport * from './more.ts';\n");
  put('packages/lib/src/more.ts', 'export type More = string;\n');
  put('apps/web/tsconfig.json', '{ // comment\n "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] }, }\n}\n');
  put('apps/web/src/util.ts', 'export const u = 1;\n');
  put('apps/web/src/main.ts', [
    "import { one } from '@acme/lib';",
    "import type { More } from '@acme/lib/more';",
    "import { u } from '@/util';",
    "import './side.css';",
    "const lazy = () => import('./util.js');",
    "const fee = amountCents * 0.15; // money",
    "const ok = amountCents * 0.15; // float-money: display only",
    "if (user.role === 'Admin') allow();",
    "if (roles.includes('Chatter')) allow();",
    "if (hasRole(u, 'x')) allow();",
    "const s = 'user.role === \"Admin\"';",
    "const t = x as any; // @ts-ignore",
    "// @ts-expect-error Ticket: ABC-1",
    "// @ts-expect-error",
    "export const v: More = String(one + u);",
    "void lazy;",
  ].join('\n'));
  put('apps/web/src/plan.core.ts', 'export const now = () => Date.now() + Math.random();\n');
  const token = ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
  put('apps/web/src/config.ts', `export const t = '${token}';\n`);
  put('apps/web/test/flow.test.ts', [
    "import { test } from 'node:test';",
    "test.only('x', async () => { await new Promise((r) => setTimeout(r, 1000)); });",
    "test('y', { skip: !hasTool && 'tool missing' }, () => {});",
    "const opts = { retries: 3 };",
    `const who = '${HIDDEN}-room';`,
    "const client = makeClient({ retry: false, retries: 0 });",
    "test('z', (t) => { if (!hasTool) t.skip('tool missing'); });",
    "test('w', (t) => { if (!hasTool) { t.skip('tool missing'); return; } });",
    "test('v', (t) => { !hasTool && t.skip('tool missing'); });",
    "test('u', (t) => { t.skip('always'); });",
  ].join('\n'));
  put('docs/a.md', '# A\n\nThe box has 12gb. See [b](./b.md), [web](https://x.test), [anchor](#h).\n\n```\n[not](./code.md)\n```\n`[nor](./inline.md)`\n');
  put('db/migrations/0001_init.sql', '-- create\ncreate table t (id int, price_amount numeric);\n');
  put('apps/web/src/vendor.js', `var a=${'1'.repeat(600)};`);
  seen = await scan(root, { spec });
});

after(() => rmSync(root, { recursive: true, force: true }));

test('walks once, honouring root and nested .gitignore files and skipping node_modules', () => {
  assert.ok(!seen.listed.includes('dist/out.js'));
  assert.ok(!seen.listed.includes('apps/web/gen/g.ts'));
  assert.ok(!seen.listed.includes('debug.log'));
  assert.ok(!seen.listed.some((p) => p.startsWith('node_modules/')));
  assert.ok(seen.listed.includes('apps/web/src/main.ts'));
});

test('a list made by git is cut as the walk cuts: a file, a folder and what lies below it', () => {
  const all = walk(root);
  assert.ok(all.includes('apps/web/src/main.ts'));
  for (const exclude of [[], ['apps/**'], ['apps'], ['**/web/src/**'], ['**/*.md'], ['apps/web/src/main.ts'], ['packages/lib/', '*.json'], ['src/**']]) {
    assert.deepEqual(listedBut(all, exclude), walk(root, { exclude }), exclude.join());
  }
});

test('imports resolve through package exports (dist -> src), tsconfig paths and relative .js -> .ts', () => {
  const main = seen.byPath.get('apps/web/src/main.ts');
  assert.ok(main);
  const specs = main.imports.map((i) => i.spec);
  assert.deepEqual(specs.toSorted(), ['./side.css', './util.js', '@/util', '@acme/lib', '@acme/lib/more'].toSorted());
  assert.equal(main.imports.find((i) => i.spec === '@acme/lib/more')?.typeOnly, true);
  const r = (s: string) => seen.resolve('apps/web/src/main.ts', s);
  assert.deepEqual(r('@acme/lib'), { kind: 'file', path: 'packages/lib/src/index.ts' });
  assert.deepEqual(r('@acme/lib/more'), { kind: 'file', path: 'packages/lib/src/more.ts' });
  assert.deepEqual(r('@/util'), { kind: 'file', path: 'apps/web/src/util.ts' });
  assert.deepEqual(r('./util.js'), { kind: 'file', path: 'apps/web/src/util.ts' });
  assert.deepEqual(r('node:fs'), { kind: 'external', name: 'node:fs' });
  // One answer for a folder, another for the folder beside it.
  assert.equal(seen.resolve('apps/web/src/other.ts', './util.js'), r('./util.js'));
  assert.deepEqual(seen.resolve('apps/web/main.ts', './util.js'), { kind: 'missing', spec: './util.js' });
  assert.ok(seen.entries.has('packages/lib/src/index.ts'));
});

test('exports are counted by name', () => {
  assert.deepEqual(seen.byPath.get('packages/lib/src/index.ts')?.exports, ['one', 'default', 'uno', '*']);
});

test('money, role, suppression and ambient facts come from code only, never from strings or comments', () => {
  const main = seen.byPath.get('apps/web/src/main.ts');
  assert.ok(main);
  assert.deepEqual(main.moneySuspects.map((m) => [m.rule, m.line]), [['money/float-arith', 6]]);
  assert.deepEqual(main.roleChecks.map((r) => r.line), [8, 9, 10]);
  assert.deepEqual(main.suppressions.map((s) => `${s.rule}:${s.line}`).toSorted((a, b) => a.localeCompare(b)), ['suppress/as-any:12', 'suppress/ts-expect-error-bare:14', 'suppress/ts-ignore:12']);
  assert.deepEqual(seen.byPath.get('apps/web/src/plan.core.ts')?.ambient.length, 2);
  assert.equal(main.ambient.length, 0, 'ambient facts only for pure files');
});

test('test files: focused test, fixed sleep and retry found; a conditional skip passes', () => {
  const t = seen.byPath.get('apps/web/test/flow.test.ts');
  assert.ok(t?.isTest);
  assert.deepEqual(t.suppressions.map((s) => s.rule), ['suppress/focused-test', 'suppress/skipped-test']);
  assert.deepEqual(t.flakyCalls.map((f) => `${f.rule}:${f.line}`).toSorted(), ['flaky/fixed-sleep:2', 'flaky/retry:4'], 'retry: false and retries: 0 turn retrying off');
  assert.deepEqual(t.suppressions.filter((x) => x.rule === 'suppress/skipped-test').map((x) => x.line), [10], 'only the unconditional t.skip is an escape');
});

test('secrets and real-creator tokens are found and never printed', () => {
  const cfg = seen.byPath.get('apps/web/src/config.ts');
  assert.deepEqual(cfg?.secretsSuspects.map((s) => s.rule), ['github-token']);
  assert.ok(!cfg.secretsSuspects[0]?.detail.includes('A1b2'));
  const t = seen.byPath.get('apps/web/test/flow.test.ts');
  assert.deepEqual(t?.secretsSuspects.map((s) => [s.rule, s.line]), [['real-creator', 5]]);
  assert.ok(!JSON.stringify(t.secretsSuspects).includes(HIDDEN));
});

test('retired claims and markdown links are read once, outside code fences and inline code', () => {
  const md = seen.byPath.get('docs/a.md');
  assert.deepEqual(md?.claimHits.map((c) => [c.rule, c.line]), [['twelve-gb', 3]]);
  assert.deepEqual(md.links.map((l) => l.target), ['./b.md']);
});

test('claims.skip is globs: a skipped tree may say a retired claim, the same words anywhere else are caught', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-claim-skip-'));
  try {
    const paths = ['corpus/strata/08.json', 'corpus/a.md', 'claims.json', 'docs/claims.json', 'docs/corpus/a.md', 'corpusx/a.md'];
    for (const rel of paths) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), '"The box has 12gb."\n');
    }
    const r = await scan(dir, { spec: { ...spec, claimSkip: ['corpus/**', 'claims.json'] } });
    assert.deepEqual(paths.map((p) => r.byPath.get(p)?.claimHits.length), [0, 0, 0, 1, 1, 1]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SQL keeps its text for the migrations gate and reports float money columns', () => {
  const sql = seen.byPath.get('db/migrations/0001_init.sql');
  assert.ok(sql);
  assert.ok(sql.text?.includes('create table'));
  assert.deepEqual(sql.moneySuspects.map((m) => m.rule), ['money/sql-float-column']);
});

test('a minified file is counted as a bundle and not lexed', () => {
  const b = seen.byPath.get('apps/web/src/vendor.js');
  assert.equal(b?.kind, 'bundle');
  assert.equal(b.imports.length, 0);
});

test('an engine that dies, talks nonsense or leaves a file out is an error, never a clean file', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-pass-')), bin = join(dir, 'engine'), ask = { path: 'a.ts', kind: 'source', has: '1' };
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const said = (body: string): Promise<unknown> => {
    writeFileSync(bin, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return pass({ root: dir, asks: [ask], spec, bin });
  };
  await assert.rejects(said('echo broken >&2; exit 2'), /the engine failed \(exit 2\): broken/);
  await assert.rejects(said('kill -9 $$'), /the engine failed \(SIGKILL\)/);
  await assert.rejects(said('echo \'{"file":"a.ts"}\''), /something odd/);
  await assert.rejects(said('echo \'{"path":"b.ts"}\''), /said nothing of a\.ts/);
  await assert.rejects(pass({ root: dir, asks: [{ ...ask, path: 'a\nb.ts' }], spec, bin }), /line break/);
  assert.deepEqual(await said('echo \'{"path":"a.ts","kind":"source"}\''), new Map([['a.ts', { path: 'a.ts', kind: 'source' }]]));
});

test('a role word in front of `Role` that means a machine or a widget is no authorization, each of them', async () => {
  const words = 'worker node replica cluster host pod relay aria slot html dom element button input server broker peer'.split(' ');
  const suspects = async (path: string, names: readonly string[]): Promise<number | undefined> => {
    put(path, names.map((w) => `export const ${w} = (${w}Role: string): boolean => ${w}Role === 'leaf';\n`).join(''));
    return (await scan(root, { spec })).byPath.get(path)?.roleChecks.length;
  };
  assert.deepEqual([await suspects('src/topology.ts', words), await suspects('src/people.ts', ['user', 'staff'])], [0, 2]);
});

test('the engine reads a file for v2 alone, with no word of the v1 gates', async () => {
  put('src/only-v2.ts', "import { a } from './a.ts';\nexport const b = a;\n");
  const said = await pass({ root, asks: [{ path: 'src/only-v2.ts', kind: 'source', has: '2' }], spec: NO_WORDS });
  assert.deepEqual(said.get('src/only-v2.ts')?.gives?.map(([n]) => n), ['b']);
});

test('createResolver: first-segment index, bareCache isolation from tsconfig paths, longest match and js->ts extensions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-resolve-'));
  try {
    const write = (rel: string, text: string): string => {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
      return rel;
    };
    const files = [
      write('packages/ui/package.json', JSON.stringify({ name: '@acme/ui', main: './src/index.ts' })),
      write('packages/ui/src/index.ts', 'export const ui = 1;\n'),
      write('packages/ui/src/button.ts', 'export const btn = 1;\n'),
      write('packages/ui-kit/package.json', JSON.stringify({ name: '@acme/ui-kit', main: './src/index.ts' })),
      write('packages/ui-kit/src/index.ts', 'export const kit = 1;\n'),
      write('packages/util/package.json', JSON.stringify({ name: 'util', main: './src/index.ts' })),
      write('packages/util/src/index.ts', 'export const u = 1;\n'),
      write('packages/util-sub/package.json', JSON.stringify({ name: 'util/sub', main: './src/index.ts' })),
      write('packages/util-sub/src/index.ts', 'export const us = 1;\n'),
      write('packages/scope-only/package.json', JSON.stringify({ name: '@bare', main: './src/index.ts' })),
      write('packages/scope-only/src/index.ts', 'export const b = 1;\n'),
      write('apps/one/tsconfig.json', JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'], react: ['src/local-react.ts'] } } })),
      write('apps/one/src/entry.ts', ''),
      write('apps/one/src/helper.ts', ''),
      write('apps/one/src/local-react.ts', ''),
      write('apps/one/src/mod.mts', ''),
      write('apps/one/src/view.tsx', ''),
      write('apps/two/src/entry.ts', ''),
      write('apps/three/src/entry.ts', ''),
    ];
    const { resolve } = createResolver(dir, files);
    // Warm bareCache from a directory without tsconfig paths first.
    assert.deepEqual(resolve('apps/two/src/entry.ts', '@/helper'), { kind: 'external', name: '@/helper' });
    assert.deepEqual(resolve('apps/two/src/entry.ts', 'react'), { kind: 'external', name: 'react' });
    assert.deepEqual(resolve('apps/two/src/entry.ts', 'node:fs'), { kind: 'external', name: 'node:fs' });
    assert.deepEqual(resolve('apps/two/src/entry.ts', '@acme/ui'), { kind: 'file', path: 'packages/ui/src/index.ts' });
    assert.deepEqual(resolve('apps/two/src/entry.ts', '@acme/ui-kit'), { kind: 'file', path: 'packages/ui-kit/src/index.ts' });
    assert.deepEqual(resolve('apps/two/src/entry.ts', 'util'), { kind: 'file', path: 'packages/util/src/index.ts' });
    assert.deepEqual(resolve('apps/two/src/entry.ts', 'util/sub'), { kind: 'file', path: 'packages/util-sub/src/index.ts' });
    assert.deepEqual(resolve('apps/two/src/entry.ts', '@bare'), { kind: 'file', path: 'packages/scope-only/src/index.ts' });
    assert.deepEqual(resolve('apps/two/src/entry.ts', '@bare/x'), { kind: 'missing', spec: '@bare/x' });
    assert.deepEqual(resolve('apps/two/src/entry.ts', '@acme/ui/missing?raw'), { kind: 'missing', spec: '@acme/ui/missing?raw' });
    assert.deepEqual(resolve('apps/two/src/entry.ts', '@acme/ui/missing'), { kind: 'missing', spec: '@acme/ui/missing' });
    // Directory with tsconfig paths must NOT be polluted by bareCache.
    assert.deepEqual(resolve('apps/one/src/entry.ts', '@/helper'), { kind: 'file', path: 'apps/one/src/helper.ts' });
    assert.deepEqual(resolve('apps/one/src/entry.ts', 'react'), { kind: 'file', path: 'apps/one/src/local-react.ts' });
    // Querying apps/one must NOT pollute bareCache for apps/three.
    assert.deepEqual(resolve('apps/three/src/entry.ts', '@/helper'), { kind: 'external', name: '@/helper' });
    assert.deepEqual(resolve('apps/three/src/entry.ts', 'react'), { kind: 'external', name: 'react' });
    assert.equal(resolve('apps/three/src/entry.ts', 'node:fs'), resolve('apps/two/src/entry.ts', 'node:fs'));
    // Relative JS -> TS extension remapping without regexes.
    assert.deepEqual(resolve('apps/one/src/entry.ts', './mod.mjs'), { kind: 'file', path: 'apps/one/src/mod.mts' });
    assert.deepEqual(resolve('apps/one/src/entry.ts', './view.jsx'), { kind: 'file', path: 'apps/one/src/view.tsx' });
    // Also check resolver with zero package.json mains.
    const plain = createResolver(dir, [write('plain/a.ts', ''), write('plain/b/index.ts', '')]);
    assert.deepEqual(plain.resolve('plain/a.ts', './b'), { kind: 'file', path: 'plain/b/index.ts' });
    assert.deepEqual(plain.resolve('plain/a.ts', 'vitest'), { kind: 'external', name: 'vitest' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
