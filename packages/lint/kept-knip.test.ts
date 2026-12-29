// knip with kept readings says, byte for byte, what knip says. The one thing that rests on: all a reading takes from the rest of the tree
// comes through resolveModule. The first test watches that, so another version of knip has to show it again.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { hash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { deserialize, serialize } from 'node:v8';
import { field, mapBounded, parseJson } from '../contract/contract.api.ts';
import { makeTmp, must, put, ROOT, type Ran } from '../../test-support/harness.ts';
import { KNOWN } from './kept-knip.ts';

const KNIP = join(ROOT, 'node_modules/.bin/knip'), PKG = join(ROOT, 'node_modules/knip'), DOOR = 'packages/lint/bin/siso-knip.ts';

/** Node's compiled code of knip, for all the runs here: each would compile the same files anew. */
const COMPILED = mkdtempSync(join(tmpdir(), 'kept-knip-compiled-'));
after(() => { rmSync(COMPILED, { recursive: true, force: true }); });

/** One of this kit's scripts, beside others, and not as part of this test. `without`: words of this environment that it does not get. */
const run = (script: string, args: readonly string[], cwd: string, env: Readonly<Record<string, string>>, without: readonly string[] = []): Promise<Ran> =>
  new Promise((done, no) => {
    const own: NodeJS.ProcessEnv = { ...process.env, NODE_COMPILE_CACHE: COMPILED }, argv = [join(ROOT, script), ...args];
    for (const k of ['NODE_TEST_CONTEXT', ...without]) Reflect.deleteProperty(own, k);
    const c = spawn(process.execPath, argv, { cwd, env: { ...own, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    c.stdout.setEncoding('utf8').on('data', (s: string) => { stdout += s; });
    c.stderr.setEncoding('utf8').on('data', (s: string) => { stderr += s; });
    c.on('error', no).on('close', (code) => { done({ status: code ?? -1, stdout, stderr }); });
  });

/** Every plugin of knip that reads along in source, and source that wakes them. */
const PLUGINS = ['@angular/cli', '@github/catalyst', 'ember-cli', 'execa', '@microsoft/fast-element', 'jest', 'knex', 'lit', 'nano-spawn', 'pino',
  '@rspack/core', '@rstest/core', '@stencil/core', 'vite', 'vitest', 'webpack', 'zx'];
const WAKES = `#!/usr/bin/env zx
import { $ } from 'zx'; import pino from 'pino'; import { execa } from 'execa'; import { customElement, LitElement } from 'lit/decorators.js';
import { controller } from '@github/catalyst';
import { Component } from '@stencil/core'; import { FASTElement } from '@microsoft/fast-element'; import spawn from 'nano-spawn';
import { importSync } from '@embroider/macros'; import { register } from 'node:module';
import { spawnSync } from 'node:child_process'; import { vi } from 'vitest'; import { rs } from '@rstest/core';
vi.mock(import('./other.ts'), () => ({ other: 2 })); jest.mock('./other.ts'); rs.mock('./other.ts');
importSync('./other'); register('./other.ts', import.meta.url); spawnSync('node', ['./src/other.ts']);
await $\`eslint src\`; await execa('prettier', ['.']); await spawn('vite', ['x']); pino({ transport: { target: 'pino-pretty' } });
require.context('./', true, /ts$/);
void import.meta.glob('./*.ts'); void import.meta.webpackContext('./', {}); new Worker(new URL('./other.ts', import.meta.url));
@customElement('a-b') class A extends LitElement {} @controller class B {} @Component({ tag: 'c-d', styleUrl: './c.css' }) class C {}
class E extends FASTElement {}
customElements.define('e-f', E); console.log(A, B, C);
/** @import { X } from './other.ts' */
`;

// Each test has folders of its own, and none changes this process's environment.
describe('knip with kept readings', { concurrency: 3 }, () => {
test('a reading touches no file, no clock and no environment but through resolveModule, with every plugin that reads along', async (t) => {
  assert.equal(field(parseJson(readFileSync(join(PKG, 'package.json'), 'utf8')), 'version'), KNOWN, 'another knip: run this file on it, then set KNOWN');
  const repo = makeTmp(t, 'kept-knip-watch');
  put(repo, { 'package.json': { name: 'fx', type: 'module', dependencies: Object.fromEntries(PLUGINS.map((p) => [p, '1'])) },
    'knip.json': { entry: ['src/main.ts'], project: ['src/**/*.ts'] }, 'src/main.ts': WAKES, 'src/other.ts': 'export const other = 1\n' });
  const watch = async (tooth: string): Promise<string> =>
    (await run('packages/lint/fixtures/watch-knip.mjs', [PKG, '--no-progress'], repo, { WATCH_TOOTH: tooth })).stderr;
  const [clean, bitten] = await Promise.all([watch(''), watch('1')]);
  const seen = must(/@@ (\d+) readings, plugins (\S+), besides: (.*)/.exec(clean), clean);
  assert.deepEqual([Number(seen[1]) > 1, must(seen[2]).split(',').length, seen[3]], [true, PLUGINS.length + 1, 'nothing']);
  for (const what of ['fs.existsSync', 'Date.now', 'env HOME']) assert.match(bitten, new RegExp(`besides: .*${what}`), 'the watch sees one that does');
});

const FX = {
  'package.json': { name: 'fx', type: 'module', dependencies: { left: '1' } },
  'tsconfig.json': { compilerOptions: { module: 'nodenext' } },
  'knip.json': { entry: ['src/main.ts!'], project: ['src/**/*.ts!'] },
  'src/main.ts': "import { a } from './a.ts'\nimport * as b from './b.js'\nimport 'left'\nimport { t } from '@t/x'\na(b.one, t)\n",
  'src/a.ts': "export { a } from './deep/a'\nexport interface Own { x: 1 }\nexport const own = (o: Own): Own => o\nexport { own as twice }\n"
    + "import pino from 'pino'\npino({ transport: { target: 'strange-target' } })\n",
  'src/deep/a.ts': 'export const a = (..._: unknown[]) => 1\nexport const spare = 1\n',
  'src/b.ts': 'export const one = 1\nexport const two = 2\nexport enum E { One, Two }\n',
  'src/unused.ts': "import './b.ts'\nimport 'nobody-lists-this'\n",
};
const STRICT = ['--include-entry-exports', '--strict'];
/** Each leaves files as they are whose reading changes all the same, or the other way round. */
const STEPS: readonly (readonly [string, (repo: string) => void, (readonly string[])?])[] = [
  ['nothing', () => undefined],
  ['what an entry gives counts, types alone do not', () => undefined, STRICT],
  ['a file an untouched one imports goes', (r) => { rmSync(join(r, 'src/deep/a.ts')); }],
  ['a folder stands in its place', (r) => { put(r, { 'src/deep/a/index.ts': 'export const a = () => 2\n' }); }],
  ['the file is back and wins over the folder', (r) => { put(r, { 'src/deep/a.ts': FX['src/deep/a.ts'] }); }],
  ['a .js beside the .ts it stood for', (r) => { put(r, { 'src/b.js': 'export const one = 1\n' }); }],
  ['a path of tsconfig.json', (r) => {
    put(r, { 'tsconfig.json': { compilerOptions: { module: 'nodenext', paths: { '@t/*': ['./src/*'] } } },
      'src/x.ts': 'export const t = 1\nexport const u = 1\n' });
  }],
  ['another package.json', (r) => { put(r, { 'package.json': { name: 'fx', type: 'module', dependencies: { zod: '1' } } }); }],
  ['use inside the file counts', (r) => { put(r, { 'knip.json': { ...FX['knip.json'], ignoreExportsUsedInFile: { interface: true } } }); }],
  ['tags', (r) => {
    put(r, { 'knip.json': { ...FX['knip.json'], tags: ['-spare'] }, 'src/deep/a.ts': '/** @spare */\nexport const spare = 1\nexport const a = 1\n' });
  }],
  ['an entry more', (r) => { put(r, { 'knip.json': { entry: ['src/main.ts!', 'src/b.ts'], project: ['src/**/*.ts!'] } }); }],
  ['a script starts it, so what it gives is not asked', (r) => {
    put(r, { 'package.json': { name: 'fx', type: 'module', scripts: { a: 'node src/a.ts' } } });
  }, ['--include-entry-exports']],
  ['a plugin that reads along', (r) => { put(r, { 'package.json': { name: 'fx', type: 'module', devDependencies: { pino: '1' } } }); }],
  ['and goes', (r) => { put(r, { 'package.json': FX['package.json'] }); }],
];

const knip = (repo: string, home: string, way: string, args: readonly string[]): Promise<Ran> =>
  run(DOOR, [...way === 'compare' ? ['--compare'] : [], KNIP, '--no-progress', '--reporter', 'json', ...args], repo,
    { SISO_KNIP: way === 'plain' ? way : '', SISO_KNIP_HOME: home });
const stores = (home: string): string[] =>
  existsSync(home) ? readdirSync(home, { recursive: true, encoding: 'utf8' }).filter((f) => f.includes('/')).toSorted() : [];

test('kept readings change no answer, in two checkouts that share them, whatever changes around a file', async (t) => {
  const home = makeTmp(t, 'kept-knip-home'), one = makeTmp(t, 'kept-knip-one'), two = join(makeTmp(t, 'kept-knip-two'), 'longer/way');
  put(one, FX);
  cpSync(one, two, { recursive: true });
  // knip as it is rests on no run before it, so it answers for a copy of each step's tree, beside the runs that do.
  const then = makeTmp(t, 'kept-knip-then'), trees = STEPS.map(([what, change, args = []], i) => {
    const tree = join(then, String(i));
    cpSync(i === 0 ? one : join(then, String(i - 1)), tree, { recursive: true });
    change(tree);
    return { what, change, args, tree };
  });
  const answers = mapBounded(trees, 3, ({ tree, args }) => knip(tree, home, 'plain', args));
  const withKept = async (): Promise<readonly { readonly kept: Ran; readonly other: Ran | undefined }[]> => {
    const said = [];
    for (const [i, { change, args }] of trees.entries()) {
      for (const r of [one, two]) change(r);
      const kept = await knip(one, home, '', args);
      said.push({ kept, other: i % 3 === 0 ? await knip(two, home, '', args) : undefined });
    }
    return said;
  };
  const [all, said] = await Promise.all([answers, withKept()]);
  assert.deepEqual([all.length, said.length], [STEPS.length, STEPS.length]);
  for (const [i, { what }] of trees.entries()) {
    const alone = must(all[i]), { kept, other } = must(said[i]);
    assert.deepEqual(kept, alone, what);
    if (i % 3 === 0) assert.deepEqual(other, alone, `${what}, in the other checkout`);
    if (i > 0) assert.notEqual(alone.stdout, all[i - 1]?.stdout, `${what} changes knip's answer`);
  }
});

test('what is there is used, a damaged one is none, a wrong one is found by the last check, and room is made', async (t) => {
  const home = makeTmp(t, 'kept-knip-store'), repo = makeTmp(t, 'kept-knip-repo'), say = async (way: string): Promise<Ran> => knip(repo, home, way, []);
  put(repo, FX);
  const alone = await say('plain');
  assert.deepEqual([stores(home), await say('')], [[], alone]);
  const first = stores(home), part = join(home, must(first[0])), good = readFileSync(part);
  const twin = join(makeTmp(t, 'kept-knip-twin'), 'elsewhere');
  cpSync(repo, twin, { recursive: true });
  const again = await Promise.all([say(''), knip(twin, home, '', [])]);
  assert.deepEqual([...again, first.length, stores(home)], [alone, alone, 1, first], 'a second run, and another checkout, read nothing anew');

  type Kept = Record<'root' | 'about' | 'sum', string> & { body: Uint8Array };
  const all = deserialize(good) as Map<string, Kept>, named = (f: string): string => must([...all.keys()].find((k) => k.startsWith(`${f}\0`)), f);
  const a = named('src/deep/a.ts'), b = named('src/b.ts'), put1 = (r: Kept): void => { writeFileSync(part, serialize(new Map([...all, [a, r]]))); };
  const wrong = { ...must(all.get(a)), body: must(all.get(b)).body };
  put1(must(all.get(b)));
  assert.deepEqual([await say(''), stores(home).length], [alone, 2], "another file's reading in this one's place is none");
  rmSync(join(home, must(stores(home)[1])));
  put1({ ...wrong, sum: hash('sha1', Buffer.concat([Buffer.from(`${a}\0${wrong.root}\0${wrong.about}\0`), wrong.body])) });
  const [believed, last] = await Promise.all([say(''), say('compare')]);
  assert.notEqual(believed.stdout, alone.stdout, 'one that claims to be right is believed');
  assert.deepEqual([last.status, last.stdout, /only knip alone:\n.*src\/deep\/a\.ts/.test(last.stderr)], [3, alone.stdout, true], last.stderr);
  const damaged = [good.subarray(0, good.length / 2), Buffer.from(''), Buffer.from('nonsense')];
  const homes = [makeTmp(t, 'kept-knip-half'), makeTmp(t, 'kept-knip-empty'), home];
  const none = await mapBounded([...damaged.entries()], 3, async ([i, bytes]) => {
    const own = must(homes[i]), hurt = join(own, must(first[0]));
    rmSync(own, { recursive: true });
    mkdirSync(join(hurt, '..'), { recursive: true });
    writeFileSync(hurt, bytes);
    return knip(repo, own, 'compare', []);
  });
  assert.equal(none.length, 3);
  for (const r of none) assert.deepEqual(r, alone, 'a damaged part is none');
  // Many parts become one that still has all; the store of an older knip goes when there are more than four.
  for (let i = 0; i < 26; i++) writeFileSync(join(part, `../1${String(i)}`), good);
  for (let i = 0; i < 5; i++) put(home, { [`old${String(i)}/1`]: '' });
  put(repo, { 'src/main.ts': 'export const n = 1\n' });
  const [changed, kept] = await Promise.all([say('plain'), say('')]);
  assert.deepEqual([kept, readdirSync(home).length, stores(home).filter((f) => !f.startsWith('old')).length], [changed, 4, 1]);
  assert.deepEqual([await say(''), stores(home).filter((f) => !f.startsWith('old')).length], [changed, 1], 'nothing was lost');
});

test('another knip, or a command that is none, runs as it is', async (t) => {
  const repo = makeTmp(t, 'kept-knip-other'), home = join(repo, 'home'), other = join(repo, 'node_modules/knip');
  put(repo, { 'package.json': '{}', 'node_modules/knip/package.json': { name: 'knip', version: '7.0.0', type: 'module' },
    'node_modules/knip/dist/ProjectPrincipal.js': 'throw new Error()',
    'node_modules/knip/dist/cli.js': 'console.log(process.argv.slice(2).join()); process.exitCode = 1' });
  writeFileSync(join(repo, 'fake'), '#!/bin/sh\necho "fake $1"\nexit 1\n', { mode: 0o755 });
  const via = (...a: string[]): Promise<Ran> => run(DOOR, a, repo, { SISO_KNIP_HOME: home });
  const [a, b, c, d] = await Promise.all([via(join(other, 'dist/cli.js'), '--x'), via(join(repo, 'fake'), '--x'), via(join(repo, 'none')), via()]);
  assert.deepEqual([a.status, a.stdout, b.status, b.stdout, c.status, d.status, existsSync(home)], [1, '--x\n', 1, 'fake --x\n', 2, 2, false]);
});

test('a comparison starts two runs, and a run it started never compares again', async (t) => {
  const repo = makeTmp(t, 'kept-knip-twice'), pkg = join(repo, 'node_modules/knip');
  put(repo, { 'node_modules/knip/package.json': { name: 'knip', version: '7.0.0', type: 'module' }, 'node_modules/knip/dist/ProjectPrincipal.js': '',
    'node_modules/knip/dist/cli.js': "import { appendFileSync } from 'node:fs'; appendFileSync('started', `${process.env.SISO_KNIP} `)" });
  const started = async (way: string): Promise<readonly unknown[]> => {
    rmSync(join(repo, 'started'), { force: true });
    const { status } = await run(DOOR, ['--compare', join(pkg, 'dist/cli.js')], repo, { SISO_KNIP: way });
    return [status, existsSync(join(repo, 'started')) ? readFileSync(join(repo, 'started'), 'utf8').trim().split(' ').toSorted().join() : ''];
  };
  assert.deepEqual([await started(''), await started('kept'), await started('plain')], [[0, 'kept,plain'], [2, ''], [2, '']]);
});

test('without a word where, readings go under the home folder, and nowhere from a test or on a machine of GitHub', async (t) => {
  const repo = makeTmp(t, 'kept-knip-where'), homes = ['here', 'test', 'github'].map((h) => join(repo, h));
  const without = ['SISO_LIVE', 'SISO_LIVE_OFF', 'SISO_KNIP', 'SISO_KNIP_HOME', 'GITHUB_ACTIONS'];
  put(repo, FX);
  const envs: readonly Readonly<Record<string, string>>[] = [{}, { SISO_LIVE_OFF: '1' }, { GITHUB_ACTIONS: 'true' }];
  await mapBounded([...envs.entries()], 3, ([i, env]) => run(DOOR, [KNIP, '--no-progress'], repo, { HOME: homes[i] ?? '', ...env }, without));
  assert.deepEqual(homes.map((h) => existsSync(join(h, '.cache/siso-knip'))), [true, false, false]);
});
});
