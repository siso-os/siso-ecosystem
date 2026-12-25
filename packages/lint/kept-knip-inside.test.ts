// What kept-knip.ts and its door do around knip, on a small stand-in for knip. That it all holds for the real one is kept-knip.test.ts's.
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fakeBin, makeTmp, must, put, runTs } from '../../test-support/harness.ts';
import { keepReadings, KNOWN, type Insides } from './kept-knip.ts';
import { runDeadcode, runProductionDeadcode } from './typeaware-and-deadcode.ts';

type Principal = Insides['principal'];
type Asks = readonly (readonly [string, string?])[];
interface Look { readonly made: unknown; readonly had: boolean }
const MB = 1 << 20;

interface More { asks?: Asks; makes?: (f: string) => Record<string, unknown> }
/** A run of a stand-in for knip in checkout `root`: reads each file, asking the resolver what `asks` says and giving back what `makes` does. */
function runOf(root: string, home: string, files: readonly string[], more: More = {}) {
  const read: string[] = [], told: string[] = [], trees: unknown[] = [];
  const real: Principal['resolveModule'] = (s) => ({ resolvedFileName: join(root, s), isExternalLibraryImport: false });
  const proto: Principal = {
    resolveModule: real, isReportExports: true, skipExportsAnalysis: new Set(),
    fileManager: { getCompiler: (f) => f.endsWith('.vue') ? String : undefined, loadSourceText: (f) => readFileSync(f, 'utf8') },
    init: () => { told.push('init'); }, reconcileCache: () => { told.push('reconcile'); }, getCachedFile: () => ({ stale: true }),
    analyzeSourceFile(f, _text, _options, _ownUse, tree) {
      assert.equal(this.getCachedFile(f), undefined, "knip's own cache is not asked again");
      read.push(f);
      trees.push(tree);
      for (const [s, from] of more.asks ?? []) this.resolveModule(s, from ?? f);
      return { ...more.makes?.(f) ?? { of: f } };
    },
  };
  const worker: Insides['worker'] = { registerVisitors: () => { told.push('visitors'); } };
  keepReadings({ principal: proto, worker, parse: (f) => `parsed ${f}`, about: 'stand-in' }, root, home);
  const p = Object.create(proto) as Principal; // as in knip, whose methods are the class's
  worker.registerVisitors({ registeredPlugins: new Set(['one']) });
  p.init();
  const looks = files.map((f): Look => {
    const path = join(root, f), kept = p.getCachedFile(path);
    const made = p.analyzeSourceFile(path, kept ? '' : readFileSync(path, 'utf8'), {}, false, kept ? undefined : `given ${path}`, kept);
    return { had: kept !== undefined, made };
  });
  const clean = p.resolveModule === real && !Object.hasOwn(p, 'getCachedFile');
  p.reconcileCache();
  return { looks, read: read.map((f) => f.slice(root.length + 1)), told, trees, clean };
}
const partsOf = (home: string): string[] => readdirSync(home).flatMap((d) => readdirSync(join(home, d)));

test('a reading is used again where it holds, with the paths of the checkout that asks', (t) => {
  const home = makeTmp(t, 'inside-home'), one = makeTmp(t, 'inside-one'), two = join(makeTmp(t, 'inside-two'), 'further');
  for (const r of [one, two]) put(r, { 'a.ts': 'a', 'b.ts': 'b' });
  const makes = (root: string) => (f: string): Record<string, unknown> =>
    ({ of: f, set: new Set([join(root, 'x'), 'left']), map: new Map([[join(root, 'y'), new Set([join(root, 'z')])]]), n: 1, none: null });
  const first = runOf(one, home, ['a.ts', 'b.ts'], { makes: makes(one), asks: [['x']] });
  assert.deepEqual([first.read, first.told, first.clean], [['a.ts', 'b.ts'], ['visitors', 'init', 'reconcile'], true]);
  assert.deepEqual(first.trees, [`given ${join(one, 'a.ts')}`, `given ${join(one, 'b.ts')}`], 'what knip parsed is not parsed again');
  const again = runOf(two, home, ['a.ts', 'b.ts'], { asks: [['x']] });
  assert.deepEqual([again.read, again.looks], [[], ['a.ts', 'b.ts'].map((f) => ({ had: true, made: makes(two)(join(two, f)) }))]);
  assert.equal(partsOf(home).length, 1, 'nothing new, nothing written');
});

test('not kept: a file outside the checkout, one a plugin turns into source, one that asks as another file, one that holds the root', (t) => {
  const home = makeTmp(t, 'inside-home'), base = makeTmp(t, 'inside-out'), root = join(base, 'repo');
  put(base, { 'out.ts': 'o', 'repo/a.vue': 'v', 'repo/b.ts': 'b', 'repo/c.ts': `const c = '${root}/c'` });
  const files = ['../out.ts', 'a.vue', 'c.ts'];
  for (const _ of [1, 2]) assert.deepEqual([runOf(root, home, files).looks.map((l) => l.had), readdirSync(home)], [[false, false, false], []]);
  const other = { asks: [['x', join(root, 'c.ts')]] as const };
  for (const _ of [1, 2]) assert.deepEqual([runOf(root, home, ['b.ts'], other).read, readdirSync(home)], [['b.ts'], []]);
  assert.deepEqual([runOf(root, home, ['b.ts']).read, runOf(root, home, ['b.ts']).read], [['b.ts'], []], 'else it is');
});

test('room is made from more than 24 parts, or three times what a run needs, and for four stores', (t) => {
  const home = makeTmp(t, 'inside-home'), root = makeTmp(t, 'inside-room');
  let clock = Date.now();
  t.mock.method(Date, 'now', () => ++clock); // a part is named after the time and the process, and here all runs are in one
  put(root, { 'a.ts': 'a', 'b.ts': 'b', 'c.ts': 'c', 'd.ts': 'd' });
  runOf(root, home, ['a.ts']);
  const dir = join(home, must(readdirSync(home)[0])), part = readFileSync(join(dir, must(readdirSync(dir)[0])));
  for (let i = 0; i < 22; i++) writeFileSync(join(dir, `0${String(i)}`), part);
  runOf(root, home, ['b.ts']);
  assert.equal(partsOf(home).length, 24, 'as many as may be');
  runOf(root, home, ['c.ts']);
  assert.deepEqual([partsOf(home).length, runOf(root, home, ['a.ts', 'b.ts', 'c.ts']).read], [1, []], 'one that has them all');

  // 26 MB in all: a run that needs 11 of them may leave 33, one that needs less than 8 may leave 24.
  const big = makeTmp(t, 'inside-big'), makes = (mb: number) => (): Record<string, unknown> => ({ x: 'x'.repeat(mb * MB) });
  runOf(root, big, ['a.ts'], { makes: makes(15) });
  runOf(root, big, ['b.ts'], { makes: makes(7) });
  runOf(root, big, ['b.ts', 'c.ts'], { makes: makes(4) });
  assert.equal(partsOf(big).length, 3, 'within three times what is needed');
  runOf(root, big, ['d.ts']);
  assert.deepEqual([partsOf(big).length, runOf(root, big, ['b.ts', 'c.ts', 'd.ts']).read], [1, []], 'the longest unused goes');
  assert.ok(statSync(join(dir, must(readdirSync(dir)[0]))).size < MB);

  for (const [name, age] of [['1', 50], ['2', 20], ['3', 40], ['4', 10], ['5', 30]] as const) {
    put(home, { [`${name}/x`]: '' });
    utimesSync(join(home, name), Date.now() / 1000 - age * 60, Date.now() / 1000 - age * 60);
  }
  runOf(root, home, ['d.ts']);
  assert.deepEqual(readdirSync(home).filter((d) => d.length === 1).toSorted(), ['2', '4', '5'], 'the oldest stores go');
});

const DOOR = 'packages/lint/bin/siso-knip.ts';
/** A knip of the known version that reads one file, says what its environment says, and ends with 1. */
const CLI = `import { P } from './ProjectPrincipal.js'; import { W } from './WorkspaceWorker.js';
new W().registerVisitors({ registeredPlugins: new Set() });
const p = new P(); p.init(); p.analyzeSourceFile(process.cwd() + '/a.ts', 'a', {}, false); p.reconcileCache();
console.log(process.env.TELL ? process.env.SISO_KNIP : 'said'); console.error('beside'); process.exitCode = 1;`;
const KNIP = {
  'knip/package.json': { name: 'knip', version: KNOWN, type: 'module' }, 'knip/dist/cli.js': CLI,
  'knip/dist/ProjectPrincipal.js': `export class P { skipExportsAnalysis = new Set(); fileManager = { getCompiler() {} }; resolveModule = () => undefined;
    init() {} reconcileCache() {} getCachedFile() {} analyzeSourceFile() { return {}; } }; export { P as ProjectPrincipal };`,
  'knip/dist/WorkspaceWorker.js': 'export class W { registerVisitors() {} }; export { W as WorkspaceWorker };',
  'knip/dist/typescript/ast-nodes.js': 'export const _parseFile = 0;', 'knip/dist/typescript/deep/visit.js': '', 'knip/dist/typescript/notes.txt': '',
  'knip/node_modules/oxc-parser/package.json': { version: '1' }, 'oxc-parser/package.json': { version: '1' }, 'oxc-resolver/package.json': { version: '1' },
};

test('other code of knip, its parser or its resolver has a store of its own; what reads no file does not count', (t) => {
  const repo = makeTmp(t, 'inside-code'), mods = join(repo, 'node_modules'), home = join(repo, 'home');
  put(repo, { 'a.ts': 'a' });
  put(mods, KNIP);
  const change = (f: string): void => { appendFileSync(join(mods, f), '\n'); };
  const stores = (): number => {
    const r = runTs(DOOR, [join(mods, 'knip/dist/cli.js')], { cwd: repo, env: { SISO_KNIP: '', SISO_KNIP_HOME: home } });
    assert.deepEqual([r.status, r.stdout, r.stderr], [1, 'said\n', 'beside\n']);
    return readdirSync(home).length;
  };
  assert.equal(stores(), 1);
  for (const f of ['knip/dist/cli.js', 'knip/dist/typescript/notes.txt', 'oxc-parser/package.json']) change(f);
  assert.equal(stores(), 1, 'nor does the parser beside, which is not the one knip loads');
  for (const [i, f] of ['knip/node_modules/oxc-parser/package.json', 'oxc-resolver/package.json', 'knip/dist/typescript/deep/visit.js'].entries()) {
    change(f);
    assert.equal(stores(), i + 2, f);
  }
});

test('a comparison says what knip said, and where the two part; a command that is none says only its own', (t) => {
  const repo = makeTmp(t, 'inside-door'), mods = join(repo, 'node_modules'), home = join(repo, 'home'), knip = join(mods, 'knip/dist/cli.js');
  put(repo, { 'a.ts': 'a' });
  put(mods, KNIP);
  const compare = (TELL: string): readonly unknown[] => {
    const r = runTs(DOOR, ['--compare', knip], { cwd: repo, env: { SISO_KNIP: '', SISO_KNIP_HOME: home, TELL } });
    return [r.status, r.stdout, r.stderr];
  };
  assert.deepEqual(compare(''), [1, 'said\n', 'beside\n']);
  assert.deepEqual(compare('1'), [3, 'plain\n', 'beside\nsiso-knip: with what was kept knip says something else (exit 1, alone 1).\n'
    + 'only knip alone:\n  plain\nonly with what was kept:\n  kept\nbeside\n']);
  const none = runTs(DOOR, [fakeBin(repo, 'fake', 'echo "$@"; exit 4'), '--x'], { cwd: repo });
  assert.deepEqual([none.status, none.stdout, none.stderr], [4, '--x\n', '']);
});

test('the two steps ask knip for what they are named after', (t) => {
  const root = makeTmp(t, 'inside-steps');
  put(root, { 'knip.json': { entry: ['src/main.ts!'] } });
  const env = { ...process.env, KNIP: fakeBin(root, 'knip', 'echo "$@"; exit 1') };
  assert.ok(existsSync(env.KNIP));
  assert.deepEqual([runDeadcode({ root, env }), runProductionDeadcode({ root, env })].map((r) => r.findings.map((f) => f.message)), [
    ['--strict --no-progress --reporter compact'],
    ['--production --include files,dependencies,unlisted,unresolved --no-progress --reporter compact'],
  ]);
});
