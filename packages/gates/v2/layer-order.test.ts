import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { runV2 } from './engine.ts';
import { loadedFrom, type Graph } from './layer-order.ts';
import { passOver } from './pass.test-util.ts';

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
});

test('loadedFrom follows imports that run, not types, and each graph has its own answer', () => {
  const graph = (...edges: [string, string, boolean?][]): Graph => ({
    exports: new Map(['a', 'b', 'c', 'd'].map((f) => [f, new Map<string, number>()])),
    edges: edges.map(([from, to, typeOnly = false]) => ({ from, to, line: 1, names: [], star: false, typeOnly })),
  });
  const one = graph(['a', 'b'], ['a', 'c'], ['c', 'd', true]), other = graph(['a', 'd']);
  assert.deepEqual([...loadedFrom(one, ['a'])], ['a', 'b', 'c']);
  assert.deepEqual([...loadedFrom(other, ['a'])], ['a', 'd']);
  assert.deepEqual([...loadedFrom(one, ['c', 'not-a-file'])], ['c']);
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
