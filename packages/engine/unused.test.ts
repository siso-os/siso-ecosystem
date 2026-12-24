// What nobody uses, from graphs written by hand: the rules of knip one by one, and when knip itself is asked.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put } from '../../test-support/support.ts';
import type { ModuleGraph } from './graph.api.ts';
import { unusedOrKnip, type UnusedAsk } from './unused-or-knip.ts';
import { readRules, unused, type KnipRules } from './unused.ts';

const RULES: KnipRules = {
  entry: ['main.ts', '**/index.ts'], project: ['**/*.ts'], ignore: ['**/fixtures/**'], ignoreDependencies: ['known'], ignoreBinaries: [],
  ignoreIssues: { 'web/**': ['unlisted'] },
};
/** Files with their facts, a word a column: `x` in `u x name` is a file, by its own path. */
type Tree = Readonly<Record<string, readonly string[]>>;
function made(tree: Tree): { graph: ModuleGraph; names: string } {
  const files = Object.keys(tree), edges = files.flatMap((from) => (tree[from] ?? []).flatMap((l) => {
    const w = l.split(' '), spec = (w[0] === 'r' ? w[2] : w[1]) ?? '';
    return !['f', 'e', 'i', 'c', 'd'].includes(w[0] ?? '') && files.includes(spec)
      ? [{ from, to: spec, spec, kind: w[0] === 'url' ? 'url' as const : 'static' as const, line: 1, idle: false }] : [];
  }));
  const facts = (f: string): string[] => (tree[f] ?? []).filter((l) => !l.startsWith('url '))
    .map((l) => l.startsWith('c ') ? l.replace(' ', '\t') : l.replaceAll(' ', '\t'));
  const names = files.map((f) => [`f\t${f}`, ...facts(f)].join('\n')).join('\n');
  return { graph: { files, edges, broken: [], opaque: [], sizes: new Map() }, names };
}
const found = (tree: Tree, started: string[] = [], hidden: string[] = []): string[] => {
  const { graph, names } = made(tree), r = unused(graph, names, RULES, started, new Set(hidden));
  return [...r.found.map((u) => `${u.type} ${u.file} ${u.names.join('|')}`), ...r.ask.map((a) => `ask ${a}`)].toSorted();
};

const CASES: readonly (readonly [string, Tree, readonly string[]])[] = [
  ['a name taken is used, the one beside it is not, and an entry owes nobody anything',
    { 'main.ts': ['e own v 1 0', 'm a.ts', 'u a.ts one'], 'a.ts': ['e one v 1 0', 'e two t 9 0', 'e Three e 20 0'] },
    ['enumMembers a.ts Three', 'types a.ts two']],
  ['a name kept by its comment is no finding', { 'main.ts': ['m a.ts'], 'a.ts': ['e one v 1 1'] }, []],
  ['a file nobody reaches is one finding; one in a folder left out is none',
    { 'main.ts': [], 'a.ts': ['e one v 1 0'], 'x/fixtures/b.ts': [] }, ['files a.ts a.ts']],
  ['a type is used through the used value that shows it, and not through an unused one',
    { 'main.ts': ['m a.ts', 'u a.ts f'], 'a.ts': ['e f v 1 0', 'e g v 2 0', 'e T t 3 0', 'e U t 4 0', 'i T f', 'i U g'] },
    ['exports a.ts g', 'types a.ts U']],
  ['names given on by a file that is no entry have to be taken; an entry gives them to the outside',
    { 'main.ts': ['m b.ts', 'm index.ts', 'u b.ts one'], 'b.ts': ['m a.ts', 'r one a.ts one', 'r two a.ts two'],
      'index.ts': ['m c.ts', 's c.ts'], 'a.ts': ['e one v 1 0', 'e two v 2 0'], 'c.ts': ['e three v 1 0'] },
    ['exports a.ts two']],
  ['an entry that gives a name on does not keep the types it shows',
    { 'index.ts': ['m a.ts', 'r f a.ts f'], 'a.ts': ['e f v 1 0', 'e T t 2 0', 'i T f'] }, ['types a.ts T']],
  ['a file outside the project gives nothing on',
    { 'main.ts': ['m x/fixtures/b.ts', 'u x/fixtures/b.ts one'], 'x/fixtures/b.ts': ['m a.ts', 'r one a.ts one'], 'a.ts': ['e one v 1 0'] },
    ['exports a.ts one']],
  ['all of it, by star, reaches through',
    { 'main.ts': ['m b.ts', 'u b.ts one'], 'b.ts': ['m a.ts', 's a.ts'], 'a.ts': ['e one v 1 0', 'e two v 2 0'] },
    ['exports a.ts two']],
  ['a module handed on whole says nothing about its names; one opened does',
    { 'main.ts': ['m a.ts', 'm b.ts', 'n a.ts A', 'p a.ts A', 'n b.ts B', 'q b.ts B', 'u b.ts one'], 'a.ts': ['e x v 1 0'],
      'b.ts': ['e one v 1 0', 'e two v 2 0'] },
    ['exports b.ts two']],
  ['a module loaded late is used for its default, or for all of it without one',
    { 'main.ts': ['m a.ts', 'l a.ts', 'm b.ts', 'l b.ts'], 'a.ts': ['e default v 1 0', 'e x v 2 0'], 'b.ts': ['e y v 1 0'] }, ['exports a.ts x']],
  ['a URL starts a file: what it exports is not held against it, what it reaches is',
    { 'main.ts': ['url w.ts'], 'w.ts': ['e a v 1 0', 'm a.ts'], 'a.ts': ['e b v 1 0'] },
    ['exports a.ts b']],
  ['a URL may name a folder or leave the ending out: the packages of what it starts count, those of files beyond do not',
    { 'main.ts': ['w ./web', 'w deep/x.js', 'w ../..'], 'web/index.ts': [], 'deep/x.tsx': ['e a v 1 0', 'm far', 'm lib/y.tsx'], 'lib/y.tsx': ['m farther'] },
    ['unlisted deep/x.tsx far']],
  ['packages: listed, built in, by the name of the package; and files that are not there',
    { 'main.ts': ['m known/x', 'm node:fs', 'm fs', 'm @a/b/c', 'm d/e', 'm ./gone.ts', 'm ./gone.css', 'm https://x.y/z.ts', 'm web/w.ts'],
      'web/w.ts': ['m other'] },
    ['unlisted main.ts @a/b', 'unlisted main.ts d', 'unresolved main.ts ./gone.ts']],
  ['two names of one thing',
    { 'main.ts': ['m a.ts', 'u a.ts b', 'u a.ts c'], 'a.ts': ['e b v 1 0', 'e c v 2 0', 'd b|c'] }, ['duplicates a.ts b|c']],
  ['a use that is not told apart, or a module given on whole by a file that is no entry: knip is asked',
    { 'main.ts': ['m a.ts', 'z a.ts', 'm b.ts'], 'b.ts': ['m a.ts', 'r A a.ts *'], 'a.ts': ['e x v 1 0'] },
    ['ask b.ts gives a.ts on as A', 'ask main.ts uses a.ts in a way not told apart', 'exports a.ts x']],
];
for (const [name, tree, want] of CASES) test(name, () => { assert.deepEqual(found(tree), want); });

test('a script starts a file as an entry would, and a file git leaves out is nobody\'s finding', () => {
  const tree: Tree = { 'main.ts': [], 'tool.ts': ['e a v 1 0', 'm b.ts'], 'b.ts': ['e c v 1 0'], 'out.ts': [] };
  assert.deepEqual(found(tree), ['files b.ts b.ts', 'files out.ts out.ts', 'files tool.ts tool.ts']);
  assert.deepEqual(found(tree, ['tool.ts', 'not/there.ts'], ['out.ts']), ['exports b.ts c']);
});

test('a command is another one when a file it names comes or goes', () => {
  const key = (more: Tree): string | undefined => {
    const { graph, names } = made({ 'app/main.ts': ["c fork './job.ts' 'tools/x' bin"], ...more });
    return unused(graph, names, { ...RULES, entry: ['app/main.ts'] }, []).commands.get('app/main.ts');
  };
  const alone = key({});
  assert.equal(key({ 'app/other.ts': [], 'job.ts.ts': [] }), alone);
  assert.equal(new Set([alone, key({ 'app/job.ts': [] }), key({ 'job.ts': [] }), key({ 'tools/x.ts': [] }), key({ 'app/tools/x/index.ts': [] })]).size, 5);
});

test('names in another shape, or of other files, are refused', () => {
  const { graph, names } = made({ 'main.ts': ['e a v 1 0'] });
  for (const bad of ['', 'e\ta\tv\t1\t0', `${names}\ny\tx`, `${names}\nf\tother.ts`, `${names}\nu`]) {
    assert.throws(() => unused(graph, bad, RULES, []), /names/, bad);
  }
});

test('rules that are not known here are not guessed at', () => {
  assert.deepEqual(readRules(JSON.stringify({ $schema: 'x', ...RULES })), RULES);
  assert.ok('entry' in readRules('{}'));
  const odd = [{ workspaces: {} }, { entry: ['{a,b}.ts'] }, { project: ['!a.ts'] }, { ignoreDependencies: ['/x.*/'] },
    { ignoreIssues: { 'a.ts': 'types' } }, { ignoreIssues: 1 }];
  for (const v of odd) assert.ok('why' in readRules(JSON.stringify(v)), JSON.stringify(v));
  assert.ok('why' in readRules('[]'));
});

const TREE: Tree = { 'main.ts': ['m a.ts', 'u a.ts one'], 'a.ts': ['e one v 1 0', 'e two v 12 0', 'c spawn tool'] };
const report = (issues: readonly unknown[]): string => JSON.stringify({ issues });
const TWO = { file: 'a.ts', owners: [{ name: 'x' }], exports: [{ name: 'two', line: 2 }], types: [] };
const SAID = report([{ ...TWO, binaries: [{ name: 'tool' }] }, { file: 'package.json', binaries: [{ name: 'make' }] }]);

test('knip is asked until it was seen to agree, then its answer comes without it; what is new is asked again', (t) => {
  const root = makeTmp(t), keptIn = join(root, 'kept'), files = ['main.ts', 'a.ts', 'package.json', 'knip.json', '.github/workflows/ci.yml'];
  put(root, { 'a.ts': 'let one = 1\nlet two = 2\n' });
  put(root, { 'package.json': '{"scripts":{"x":"node ./tool.ts"}}' });
  put(root, { 'knip.json': JSON.stringify(RULES) });
  put(root, { '.github/workflows/ci.yml': 'run: node --flag deep/start.ts' });
  const code = 1;
  let tree = TREE, said = SAID, asked = 0, why = '', about = 'v1';
  const go = (): string => {
    const o: UnusedAsk = { root, config: 'knip.json', files, about, keptIn, named: () => made(tree),
      knip: () => { asked++; return { code, out: said, err: '' }; }, say: (l) => { why = l; } };
    asked = 0;
    why = '';
    const r = unusedOrKnip(o);
    assert.equal(asked, r.by === 'knip' ? 1 : 0);
    assert.equal(r.code, code);
    if (r.by === 'knip') assert.equal(r.out, said);
    else {
      const [a, make] = [{ file: 'a.ts', binaries: [{ name: 'tool' }], exports: [{ name: 'two', line: 2 }] },
        { file: 'package.json', binaries: [{ name: 'make' }] }];
      assert.deepEqual(JSON.parse(r.out), { issues: [a, make] });
    }
    return r.by;
  };
  const learned = (): void => { assert.equal(go(), 'knip'); assert.equal(go(), 'engine'); assert.equal(why, ''); };
  learned();
  for (const [f, text] of [['package.json', '{}'], ['.github/workflows/ci.yml', 'run: x'], ['knip.json', `${JSON.stringify(RULES)} `]] as const) {
    writeFileSync(join(root, f), text);
    learned();
    assert.match(why, /^$/);
  }
  about = 'v2';
  learned();

  tree = { ...TREE, 'a.ts': ['e one v 1 0', 'e two v 12 0', 'c spawn tool --more'] };
  learned();
  tree = { ...tree, 'main.ts': ['m a.ts'] };
  said = report([{ ...TWO, exports: [{ name: 'two' }, { name: 'one' }], binaries: [{ name: 'tool' }] },
    { file: 'package.json', binaries: [{ name: 'make' }] }]);
  assert.equal(go(), 'knip', 'nobody is accused of something knip never said');
  assert.match(why, /is this so: exports a\.ts one/);
  tree = { ...TREE, 'main.ts': ['m a.ts', 'z a.ts', 'u a.ts one'] };
  assert.equal(go(), 'knip');
  assert.match(why, /not told apart/);

  tree = TREE;
  said = SAID;
  let by = 'engine', n = 0;
  while (by === 'engine' && n++ < 60) by = go();
  assert.match(why, /to compare/);
  assert.ok(n <= 50 && n > 1, String(n));
  assert.equal(go(), 'engine');

  for (const f of readdirSync(keptIn)) writeFileSync(join(keptIn, f), 'x');
  learned();
  rmSync(keptIn, { recursive: true });
  learned();
  assert.ok(readFileSync(join(keptIn, readdirSync(keptIn)[0] ?? ''), 'utf8').startsWith('{'));
});

test('where the two differ knip stays, however often it is asked; so it does when it fails or says something unknown', (t) => {
  const root = makeTmp(t), knipSays: readonly (readonly [number, string])[] = [
    [1, report([])], [1, report([{ ...TWO, types: [{ name: 'T' }] }])], [1, report([{ ...TWO, file: 'main.ts', binaries: [{ name: 'tool' }] }])],
    [1, report([TWO, { file: 'main.ts', binaries: [{ name: 'tool' }] }])], [1, report([{ ...TWO, dependencies: [{ name: 'd' }] }])],
    [1, 'Usage: knip'], [1, '{}'], [2, report([TWO])],
  ];
  put(root, { 'knip.json': JSON.stringify(RULES) });
  put(root, { 'a.ts': 'let one = 1\nlet two = 2\n' });
  for (const [i, [code, out]] of knipSays.entries()) {
    const o: UnusedAsk = { root, config: 'knip.json', files: ['main.ts', 'a.ts'], about: String(i), keptIn: join(root, 'kept'),
      named: () => made(TREE), knip: () => ({ code, out, err: '' }), say: () => undefined };
    for (let n = 0; n < 3; n++) assert.deepEqual(unusedOrKnip(o), { code, out, err: '', by: 'knip' }, `${out} ${n}`);
  }
  const none: UnusedAsk = { root, config: 'knip.json', files: [], about: '', keptIn: join(root, 'kept'),
    named: () => { throw new Error('no engine'); }, knip: () => ({ code: 0, out: 'k', err: '' }), say: () => undefined };
  assert.equal(unusedOrKnip(none).by, 'knip');
});
