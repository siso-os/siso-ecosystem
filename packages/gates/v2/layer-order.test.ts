import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { runV2 } from './engine.ts';
import { buildGraphFromFacts, cycleFindings, deadExportFindings, layerFindings, loadedFrom, loading, type FileGraphFacts, type Graph } from './layer-order.ts';
import { passOver } from './pass.fixture.ts';

// dead/unused-export reads a file as used when something imports it or a runtime starts it by name. These are the
// ways a runtime starts a file that an import scan alone misses, each beside a control that must stay a finding.
const imports = async (text: string): Promise<string[]> =>
  ((await passOver({ 'a.ts': text })).files[0]?.graph?.imports ?? []).map((i) => `${i.spec}:${i.line}:${i.names.join('|')}:${i.star ? 'star' : 'named'}`);
const HOOK_NAMES = 'initialize|resolve|load';

test('loadedFrom follows imports that run, not types, and each graph has its own answer', () => {
  const graph = (...edges: [string, string, boolean?][]): Graph => ({
    exports: new Map(['a', 'b', 'c', 'd'].map((f) => [f, new Map<string, number>()])),
    edges: edges.map(([from, to, typeOnly = false]) => ({ from, to, line: 1, names: [], star: false, typeOnly })),
  });
  const one = graph(['a', 'b'], ['a', 'c'], ['c', 'd', true]), other = graph(['a', 'd']);
  assert.deepEqual([...loadedFrom(one, ['a'])], ['a', 'b', 'c']);
  assert.deepEqual([...loadedFrom(other, ['a'])], ['a', 'd']);
  assert.deepEqual([...loadedFrom(one, ['c', 'not-a-file'])], ['c']);
  // The same walk from the other end: who meets c, who meets d, and never a file that is not in the graph.
  assert.deepEqual([...loading(one, new Set(['c']))].toSorted(), ['a', 'c']);
  assert.deepEqual([...loading(one, new Set(['d', 'not-a-file']))], ['d']);
  assert.deepEqual([...loading(graph(['a', 'b'], ['b', 'c'], ['d', 'c'], ['c', 'a']), new Set(['b']))].toSorted(), ['a', 'b', 'c', 'd']);
});

test("register() from node:module imports the hook file its first argument spells, for Node's initialize, resolve and load", async () => {
  const url = "import { register } from 'node:module';\nregister(pathToFileURL(join(import.meta.dirname, 'hooks.ts')).href, pathToFileURL('./'));\n";
  assert.deepEqual(await imports(url), ['node:module:1:register:named', `./hooks.ts:2:${HOOK_NAMES}:named`]);
  const rel = "import { register } from 'node:module';\nregister('./hooks.ts', import.meta.url);\n";
  assert.deepEqual(await imports(rel), ['node:module:1:register:named', `./hooks.ts:2:${HOOK_NAMES}:named`]);
  const ns = "import * as mod from 'node:module';\nmod.register(new URL('../h/x.mjs', import.meta.url));\n";
  assert.deepEqual((await imports(ns)).slice(1), [`../h/x.mjs:2:${HOOK_NAMES}:named`]);
  const alias = "import { register as hook } from 'module';\nhook('./a.ts', import.meta.url);\n";
  assert.deepEqual((await imports(alias)).slice(1), [`./a.ts:2:${HOOK_NAMES}:named`]);
  const dflt = "import mod, { createRequire } from 'node:module';\nmod.register('./b.js', import.meta.url);\n";
  assert.deepEqual((await imports(dflt)).slice(1), [`./b.js:2:${HOOK_NAMES}:named`]);
  const $ = "import { register as $reg } from 'node:module';\n$reg('./dollar.ts', import.meta.url);\nreg('./no.ts');\n";
  assert.deepEqual((await imports($)).slice(1), [`./dollar.ts:2:${HOOK_NAMES}:named`]);
});

test('register() is read only from node:module, only for a code file a literal names, and never through another object', async () => {
  assert.deepEqual(await imports("// import { register } from 'node:module'\nregister('./c.ts');\n"), [], 'a commented-out import is no import');
  assert.deepEqual(await imports("register('./d.ts');\n"), [], 'a register() of some other library');
  const odd = [
    "import { register } from 'node:module';", "register('@scope/hooks/e.ts');", "register('ts-blank-space/register');",
    "register('file:///x/hooks.ts');", 'obj.register(\'./f.ts\');', 'register(`./g/${name}.ts`);', 'register(hooksUrl);',
    "register(new URL('./h.ts', import.meta.url), { data: { port: 1 } }, 'ignored.ts');", 'myregister(\'./i.ts\');',
  ].join('\n');
  assert.deepEqual((await imports(odd)).slice(1), [`@scope/hooks/e.ts:2:${HOOK_NAMES}:named`, `./h.ts:8:${HOOK_NAMES}:named`]);
});

test('a backtick import() or require() with no hole is a static import; one with a hole names no single file', async () => {
  const text = ['const a = await import(`./pg-cluster.ts`);', 'const b = (n) => import(`./x/${n}.ts`);', 'const c = require(`./r.cjs`);',
    "const d = import('./plain.ts');", ''].join('\n');
  assert.deepEqual(await imports(text), ['./pg-cluster.ts:1::star', './r.cjs:3::star', './plain.ts:4::star']);
  assert.deepEqual(await imports("const e = import('./${literal}.ts');\n"), ['./${literal}.ts:1::star'], 'a quoted ${ is just text');
});

const REPO: Record<string, string> = {
  'package.json': '{"name":"dead-probe","type":"module","main":"src/main.ts"}\n',
  'gates.config.json': '{"exemptions":{"max":0},"exclude":[]}\n',
  'gates.local.json': '{"prodEntrypoints":["./svc/server.ts"]}\n',
  'workers/wrangler.x.toml': 'name = "probe"\nmain = "worker.ts"\ncompatibility_date = "2026-01-01"\n',
  'workers/worker.ts': 'export default { fetch() { return new Response(\'ok\'); }, scheduled() { return undefined; } };\n',
  'workers/stray.ts': 'export const trulyDead = 1;\n',
  'packages/pack/app.ts': 'export default 1;\n',
  'packages/pack/sql.d.ts': "declare module '*.sql' { const text: string; export default text; }\n",
  'edge/wrangler.jsonc': '{\n  // the edge app\n  "name": "edge", "main": "./src/app.ts"\n}\n',
  'edge/src/app.ts': 'export default { fetch() { return new Response(\'edge\'); } };\n',
  'svc/server.ts': 'export const start = (): number => 1;\n',
  'loader/register.ts': "import { register } from 'node:module';\nregister('./hooks.ts', import.meta.url);\n",
  'loader/hooks.ts': [
    'export async function initialize(): Promise<void> { return undefined; }',
    'export async function resolve(s: string, c: unknown, next: (s: string, c: unknown) => unknown) { return next(s, c); }',
    'export async function load(u: string, c: unknown, next: (u: string, c: unknown) => unknown) { return next(u, c); }',
    'export const helper = 2;', '',
  ].join('\n'),
  'src/main.ts': "export const cluster = () => import(`../pg/pg-cluster.ts`);\nexport const pick = (n: string) => import(`../pg/${n}.ts`);\n",
  'pg/pg-cluster.ts': 'export const connect = (): number => 3;\n',
  'pg/other.ts': 'export const unreached = 4;\n',
};

test('the engine starts wrangler mains and prodEntrypoints as entries; unreached exports stay findings', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'v2-dead-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  for (const [f, text] of Object.entries(REPO)) { mkdirSync(join(repo, dirname(f)), { recursive: true }); writeFileSync(join(repo, f), text); }
  const commit = ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'];
  for (const args of [['init', '-q'], ['add', '-A'], commit]) execFileSync('git', args, { cwd: repo });
  const dead = async (): Promise<string[]> => {
    const r = await runV2({ repo, today: '2026-12-13', env: { ...process.env, SISO_GATES_NO_CACHE: '1', SISO_LIVE_HOSTS: '' } });
    return r.findings.filter((f) => f.rule === 'dead/unused-export').map((f) => `${f.file}:${f.line}`).toSorted();
  };
  assert.deepEqual(await dead(), ['loader/hooks.ts:4', 'pg/other.ts:1', 'workers/stray.ts:1']);
  writeFileSync(join(repo, 'gates.local.json'), '{}\n');
  writeFileSync(join(repo, 'workers/wrangler.x.toml'), 'name = "probe"\n');
  assert.deepEqual(await dead(), ['loader/hooks.ts:4', 'pg/other.ts:1', 'svc/server.ts:1', 'workers/stray.ts:1', 'workers/worker.ts:1'],
    'with no entry named, the Worker and the declared server read as dead again');
});

test('cycleFindings handles multi-edge hubs, self-loops, disconnected SCCs, and ignores type-only and leaf edges', () => {
  const edges = [
    ...Array.from({ length: 64 }, (_, i) => ({ from: 'hub.ts', to: `leaf-${i}.ts`, line: i + 1, names: [], star: false, typeOnly: false })),
    { from: 'hub.ts', to: 'a.ts', line: 100, names: [], star: false, typeOnly: false },
    { from: 'a.ts', to: 'hub.ts', line: 2, names: [], star: false, typeOnly: false },
    { from: 'self.ts', to: 'self.ts', line: 7, names: [], star: false, typeOnly: false },
    { from: 't1.ts', to: 't2.ts', line: 1, names: [], star: false, typeOnly: true },
    { from: 't2.ts', to: 't1.ts', line: 1, names: [], star: false, typeOnly: true },
  ];
  const g: Graph = { edges, exports: new Map() };
  const got = cycleFindings(g).map((f) => `${f.file}:${f.line} ${f.message}`);
  assert.deepEqual(got, [
    'a.ts:2 import cycle: a.ts -> hub.ts -> a.ts.',
    'hub.ts:100 import cycle: a.ts -> hub.ts -> a.ts.',
    'self.ts:7 import cycle: self.ts -> self.ts.',
  ]);
});

test('buildGraphFromFacts resolves workspace packages, subpaths, extension stripping, index files, and single-segment edge cases', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'v2-ws-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const files: Record<string, string> = {
    'packages/alpha/package.json': '{"name":"@scope/alpha"}\n',
    'packages/alpha/index.ts': '',
    'packages/alpha/util.ts': '',
    'packages/plain/package.json': '{"name":"plain"}\n',
    'packages/plain/sub/index.tsx': '',
    'packages/first/package.json': '{"name":"dup"}\n',
    'packages/first/index.ts': '',
    'packages/second/package.json': '{"name":"dup"}\n',
    'packages/second/index.ts': '',
    'packages/at/package.json': '{"name":"@"}\n',
    'packages/at/hit.ts': '',
    'app/main.ts': '',
    'app/other.ts': '',
  };
  for (const [f, text] of Object.entries(files)) { mkdirSync(join(repo, dirname(f)), { recursive: true }); writeFileSync(join(repo, f), text); }
  const facts: Record<string, FileGraphFacts> = {
    'app/main.ts': {
      imports: [
        { spec: '@scope/alpha', line: 1, names: ['a'], star: false, typeOnly: false },
        { spec: '@scope/alpha/util.js', line: 2, names: ['u'], star: false, typeOnly: false },
        { spec: 'plain/sub', line: 3, names: [], star: true, typeOnly: false },
        { spec: 'dup', line: 4, names: ['d'], star: false, typeOnly: false },
        { spec: '@/hit.mjs', line: 5, names: ['h'], star: false, typeOnly: false },
        { spec: 'missing-pkg/sub', line: 6, names: ['m'], star: false, typeOnly: false },
        { spec: './other.jsx', line: 7, names: [], star: false, typeOnly: false },
      ],
      exports: [['run', 1]],
    },
    'app/other.ts': {
      imports: [
        { spec: 'missing-pkg/sub', line: 1, names: ['m'], star: false, typeOnly: false },
        { spec: '@scope/alpha/util.js', line: 2, names: ['u'], star: false, typeOnly: false },
      ],
      exports: [['dead', 1]],
    },
  };
  const g = buildGraphFromFacts(repo, Object.keys(files), (f) => facts[f] ?? { imports: [], exports: [] });
  assert.deepEqual(g.edges.map((e) => `${e.from}:${e.line}->${e.to}`), [
    'app/main.ts:1->packages/alpha/index.ts',
    'app/main.ts:2->packages/alpha/util.ts',
    'app/main.ts:3->packages/plain/sub/index.tsx',
    'app/main.ts:4->packages/second/index.ts',
    'app/main.ts:5->packages/at/hit.ts',
    'app/main.ts:7->app/other.ts',
    'app/other.ts:2->packages/alpha/util.ts',
  ]);
  const dead = deadExportFindings(repo, g).map((f) => `${f.file}:${f.line}`);
  assert.deepEqual(dead, ['app/main.ts:1', 'app/other.ts:1']);
});

test('layerFindings memoizes longest-prefix layers, respects first-rank duplicates, and gates test imports', () => {
  const g: Graph = {
    exports: new Map(),
    edges: [
      { from: 'pkg/core/a.ts', to: 'pkg/ui/b.ts', line: 1, names: [], star: false, typeOnly: false },
      { from: 'pkg/core/a.ts', to: 'pkg/ui/c.ts', line: 2, names: [], star: false, typeOnly: false },
      { from: 'pkg/core/a.test.ts', to: 'pkg/ui/b.ts', line: 3, names: [], star: false, typeOnly: false },
      { from: 'pkg/core/sub/d.ts', to: 'pkg/ui/b.ts', line: 4, names: [], star: false, typeOnly: false },
    ],
  };
  const layers = {
    order: ['core', 'ui', 'core'],
    packages: { 'pkg': 'ui', 'pkg/core': 'core', 'pkg/core/sub': 'ui', 'pkg/ui': 'ui' },
    testsMayImportAnyLayer: true,
  };
  assert.deepEqual(layerFindings(g, layers).map((f) => `${f.file}:${f.line}`), ['pkg/core/a.ts:1', 'pkg/core/a.ts:2']);
  assert.deepEqual(layerFindings(g, { ...layers, testsMayImportAnyLayer: false }).map((f) => `${f.file}:${f.line}`), [
    'pkg/core/a.ts:1', 'pkg/core/a.ts:2', 'pkg/core/a.test.ts:3',
  ]);
});

test('buildGraphFromFacts resolves tsconfig JSONC paths, baseUrl, nested scoping, extends, cycles, and layers', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'v2-tsconfig-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const files: Record<string, string> = {
    'tsconfig.base.json': [
      '{',
      '  // shared alias config',
      '  "compilerOptions": {',
      '    "baseUrl": ".",',
      '    "paths": {',
      '      "@shared/*": ["./packages/shared/src/*",],',
      '    }, /* trailing comma ok */',
      '  },',
      '}',
    ].join('\n'),
    'tsconfig.json': [
      '{',
      '  "extends": "./tsconfig.base",',
      '  "compilerOptions": {',
      '    "paths": {',
      '      "@/*": ["./src/*"],',
      '      "@ui/*": ["./packages/ui/src/*"],',
      '      "@utils": ["./src/utils/index.ts",],',
      '      "@view/*/panel": ["./src/views/*/panel.ts"],',
      '      "@multi/*": ["./src/missing/*", "./src/fallback/*"],',
      '      "@url-like": ["./src/note.ts"],',
      '    },',
      '  },',
      '}',
    ].join('\n'),
    'apps/web/tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}\n',
    'apps/bare/tsconfig.json': '{"compilerOptions":{"strict":true}}\n',
    'apps/web/src/entry.ts': '',
    'apps/web/src/a.ts': '',
    'apps/web/src/b.ts': '',
    'apps/bare/src/main.ts': '',
    'src/foo.ts': '',
    'src/utils/index.ts': '',
    'src/views/main/panel.ts': '',
    'src/fallback/item.ts': '',
    'src/note.ts': '',
    'src/main.ts': '',
    'src/unused.ts': '',
    'packages/core/src/logic.ts': '',
    'packages/ui/src/button.ts': '',
    'packages/shared/src/help.ts': '',
  };
  for (const [f, text] of Object.entries(files)) { mkdirSync(join(repo, dirname(f)), { recursive: true }); writeFileSync(join(repo, f), text); }
  const facts: Record<string, FileGraphFacts> = {
    'src/main.ts': {
      imports: [
        { spec: '@/foo', line: 1, names: ['foo'], star: false, typeOnly: false },
        { spec: '@utils', line: 2, names: ['util'], star: false, typeOnly: false },
        { spec: '@view/main/panel', line: 3, names: ['panel'], star: false, typeOnly: false },
        { spec: '@multi/item', line: 4, names: ['item'], star: false, typeOnly: false },
        { spec: '@url-like', line: 5, names: ['note'], star: false, typeOnly: false },
        { spec: '@/does-not-exist', line: 6, names: ['nope'], star: false, typeOnly: false },
      ],
      exports: [['start', 1]],
    },
    'src/foo.ts': { imports: [], exports: [['foo', 1]] },
    'src/views/main/panel.ts': { imports: [], exports: [['panel', 1]] },
    'src/fallback/item.ts': { imports: [], exports: [['item', 1]] },
    'src/note.ts': { imports: [], exports: [['note', 1]] },
    'src/unused.ts': { imports: [], exports: [['dead', 1]] },
    'apps/web/src/entry.ts': {
      imports: [
        { spec: '@/a', line: 1, names: ['a'], star: false, typeOnly: false },
        { spec: '@shared/help', line: 2, names: ['help'], star: false, typeOnly: false },
      ],
      exports: [],
    },
    'apps/web/src/a.ts': {
      imports: [{ spec: '@/b', line: 1, names: ['b'], star: false, typeOnly: false }],
      exports: [['a', 1]],
    },
    'apps/web/src/b.ts': {
      imports: [{ spec: '@/a', line: 1, names: ['a'], star: false, typeOnly: false }],
      exports: [['b', 1]],
    },
    'apps/bare/src/main.ts': {
      imports: [{ spec: '@/foo', line: 1, names: ['foo'], star: false, typeOnly: false }],
      exports: [],
    },
    'packages/core/src/logic.ts': {
      imports: [{ spec: '@ui/button', line: 1, names: ['Button'], star: false, typeOnly: false }],
      exports: [],
    },
    'packages/ui/src/button.ts': { imports: [], exports: [['Button', 1]] },
  };
  const g = buildGraphFromFacts(repo, Object.keys(files), (f) => facts[f] ?? { imports: [], exports: [] });
  assert.deepEqual(g.edges.map((e) => `${e.from}:${e.line}->${e.to}`), [
    'apps/web/src/entry.ts:1->apps/web/src/a.ts',
    'apps/web/src/a.ts:1->apps/web/src/b.ts',
    'apps/web/src/b.ts:1->apps/web/src/a.ts',
    'src/main.ts:1->src/foo.ts',
    'src/main.ts:2->src/utils/index.ts',
    'src/main.ts:3->src/views/main/panel.ts',
    'src/main.ts:4->src/fallback/item.ts',
    'src/main.ts:5->src/note.ts',
    'packages/core/src/logic.ts:1->packages/ui/src/button.ts',
  ]);
  const dead = deadExportFindings(repo, g).map((f) => `${f.file}:${f.line}`);
  assert.deepEqual(dead, ['src/main.ts:1', 'src/unused.ts:1']);
  const cycles = cycleFindings(g).map((f) => `${f.file}:${f.line}`);
  assert.deepEqual(cycles, ['apps/web/src/a.ts:1', 'apps/web/src/b.ts:1']);
  const layers = {
    order: ['core', 'ui'],
    packages: { 'packages/core': 'core', 'packages/ui': 'ui' },
    testsMayImportAnyLayer: true,
  };
  assert.deepEqual(layerFindings(g, layers).map((f) => `${f.file}:${f.line}`), ['packages/core/src/logic.ts:1']);
});

test('buildGraphFromFacts inherits tsconfig paths through extends, tolerates cycles and malformed JSON', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'v2-tscyc-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const files: Record<string, string> = {
    'tsconfig.base.json': '{"compilerOptions":{"baseUrl":"./packages","paths":{"@lib/*":["lib/src/*"]}}}\n',
    'apps/ext/tsconfig.json': '{"extends":"../../tsconfig.base.json"}\n',
    'apps/cyc-a/tsconfig.json': '{"extends":"../cyc-b/tsconfig.json","compilerOptions":{"paths":{"@a/*":["./src/*"]}}}\n',
    'apps/cyc-b/tsconfig.json': '{"extends":"../cyc-a/tsconfig.json","compilerOptions":{"paths":{"@b/*":["./src/*"]}}}\n',
    'apps/esc/tsconfig.json': '{"compilerOptions":{"paths":{"@esc/*":["../../outside/*"]}}}\n',
    'apps/bad/tsconfig.json': '{not valid json\n',
    'apps/ext/src/main.ts': '',
    'apps/cyc-a/src/main.ts': '',
    'apps/cyc-a/src/x.ts': '',
    'apps/cyc-b/src/main.ts': '',
    'apps/cyc-b/src/y.ts': '',
    'apps/esc/src/main.ts': '',
    'apps/bad/src/main.ts': '',
    'packages/lib/src/util.ts': '',
  };
  for (const [f, text] of Object.entries(files)) { mkdirSync(join(repo, dirname(f)), { recursive: true }); writeFileSync(join(repo, f), text); }
  const facts: Record<string, FileGraphFacts> = {
    'apps/ext/src/main.ts': { imports: [{ spec: '@lib/util', line: 1, names: ['u'], star: false, typeOnly: false }], exports: [] },
    'apps/cyc-a/src/main.ts': {
      imports: [
        { spec: '@a/x', line: 1, names: ['x'], star: false, typeOnly: false },
        { spec: '@b/y', line: 2, names: ['y'], star: false, typeOnly: false },
      ],
      exports: [],
    },
    'apps/cyc-b/src/main.ts': {
      imports: [{ spec: '@b/y', line: 1, names: ['y'], star: false, typeOnly: false }],
      exports: [],
    },
    'apps/esc/src/main.ts': { imports: [{ spec: '@esc/secret', line: 1, names: [], star: false, typeOnly: false }], exports: [] },
    'apps/bad/src/main.ts': { imports: [{ spec: '@/missing', line: 1, names: [], star: false, typeOnly: false }], exports: [] },
  };
  const g = buildGraphFromFacts(repo, Object.keys(files), (f) => facts[f] ?? { imports: [], exports: [] });
  assert.deepEqual(g.edges.map((e) => `${e.from}:${e.line}->${e.to}`), [
    'apps/ext/src/main.ts:1->packages/lib/src/util.ts',
    'apps/cyc-a/src/main.ts:1->apps/cyc-a/src/x.ts',
    'apps/cyc-b/src/main.ts:1->apps/cyc-b/src/y.ts',
  ]);
});

test('buildGraphFromFacts resolves package.json exports, wildcards, conditions, and main/module fallbacks', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'v2-exports-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const files: Record<string, string> = {
    'packages/ui/package.json': JSON.stringify({
      name: '@pkg/ui',
      exports: {
        '.': { types: './dist/index.d.ts', import: './src/index.ts', default: './dist/index.js' },
        './sub': './src/sub.ts',
        './icons/*': './src/icons/*',
        './built': { default: './dist/built.js' },
      },
    }),
    'packages/ui/dist/index.d.ts': '',
    'packages/ui/src/index.ts': '',
    'packages/ui/src/sub.ts': '',
    'packages/ui/src/icons/rail.tsx': '',
    'packages/ui/src/built.ts': '',
    'packages/ui/legacy.ts': '',
    'packages/str/package.json': JSON.stringify({ name: '@pkg/str', exports: './src/entry.ts' }),
    'packages/str/src/entry.ts': '',
    'packages/mod/package.json': JSON.stringify({ name: '@pkg/mod', module: './src/mod.mts', main: './dist/main.js' }),
    'packages/mod/src/mod.mts': '',
    'packages/mainonly/package.json': JSON.stringify({ name: '@pkg/mainonly', main: './src/main.ts' }),
    'packages/mainonly/src/main.ts': '',
    'apps/web/main.ts': '',
  };
  for (const [f, text] of Object.entries(files)) { mkdirSync(join(repo, dirname(f)), { recursive: true }); writeFileSync(join(repo, f), text); }
  const facts: Record<string, FileGraphFacts> = {
    'apps/web/main.ts': {
      imports: [
        { spec: '@pkg/ui', line: 1, names: ['ui'], star: false, typeOnly: false },
        { spec: '@pkg/ui/sub', line: 2, names: ['sub'], star: false, typeOnly: false },
        { spec: '@pkg/ui/icons/rail', line: 3, names: ['Rail'], star: false, typeOnly: false },
        { spec: '@pkg/ui/built', line: 4, names: ['built'], star: false, typeOnly: false },
        { spec: '@pkg/ui/legacy', line: 5, names: ['legacy'], star: false, typeOnly: false },
        { spec: '@pkg/str', line: 6, names: ['str'], star: false, typeOnly: false },
        { spec: '@pkg/mod', line: 7, names: ['mod'], star: false, typeOnly: false },
        { spec: '@pkg/mainonly', line: 8, names: ['main'], star: false, typeOnly: false },
      ],
      exports: [],
    },
    'packages/ui/src/icons/rail.tsx': { imports: [], exports: [['Rail', 1]] },
    'packages/ui/src/sub.ts': { imports: [], exports: [['sub', 1]] },
    'packages/ui/src/built.ts': { imports: [], exports: [['built', 1]] },
    'packages/ui/legacy.ts': { imports: [], exports: [['legacy', 1]] },
  };
  const g = buildGraphFromFacts(repo, Object.keys(files), (f) => facts[f] ?? { imports: [], exports: [] });
  assert.deepEqual(g.edges.map((e) => `${e.from}:${e.line}->${e.to}`), [
    'apps/web/main.ts:1->packages/ui/src/index.ts',
    'apps/web/main.ts:2->packages/ui/src/sub.ts',
    'apps/web/main.ts:3->packages/ui/src/icons/rail.tsx',
    'apps/web/main.ts:4->packages/ui/src/built.ts',
    'apps/web/main.ts:5->packages/ui/legacy.ts',
    'apps/web/main.ts:6->packages/str/src/entry.ts',
    'apps/web/main.ts:7->packages/mod/src/mod.mts',
    'apps/web/main.ts:8->packages/mainonly/src/main.ts',
  ]);
  assert.deepEqual(deadExportFindings(repo, g), []);
});

test('deadExportFindings skips .d.ts, .d.mts, and .d.cts declaration files while flagging unused runtime exports', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'v2-dts-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const g: Graph = {
    edges: [],
    exports: new Map([
      ['packages/types/global.d.ts', new Map([['GlobalThing', 1]])],
      ['packages/types/env.d.mts', new Map([['EnvThing', 1]])],
      ['packages/types/cjs.d.cts', new Map([['CjsThing', 1]])],
      ['packages/types/runtime.ts', new Map([['unusedVal', 3]])],
    ]),
  };
  assert.deepEqual(deadExportFindings(repo, g).map((f) => `${f.file}:${f.line}`), ['packages/types/runtime.ts:3']);
});
