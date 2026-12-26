// What the bench writes down when it draws a component, and the stand-ins it hands to code whose app is not there. React and jsdom are the small
// ones of fixtures/bench; esbuild and the parser are the real ones.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { babel, call, filesIn, forgetReact, load, oxc, parser, read } from './bench/contenders.ts';
import { say, stub } from './bench/stubs.ts';
import { Hung, plain, World, type Entry, type Import, type Story } from './bench/world.ts';
import { installStandIns } from './fixtures/bench/small-brc.ts';

const box = mkdtempSync(join(tmpdir(), 'world-test-'));
after(() => { rmSync(box, { recursive: true, force: true }); });
process.env['COMPILER_STAND_INS'] = installStandIns(box);
createRequire(import.meta.url)('./fixtures/bench/preload.cjs');

const nobody: Import = (name) => { throw new Error(`no ${name} here`); };
const world = new World();
function story(code: string, renders: Entry['renders'], clicks: readonly string[] = [], others: Import = nobody, strange = false): Promise<Story> {
  return world.tell({ fn: world.open('one.tsx', code, others, strange)['One'], renders, clicks });
}

test('a story holds what is on the page after each drawing, each press and the end', async () => {
  const code = `import { useEffect, useState } from 'react';
export function One({ step }: { step: number }) {
  const [n, set] = useState(0);
  useEffect(() => { console.log('on', step); return () => console.info('off', { step }); }, [step]);
  return <button id="go" onClick={() => set(n + step)}>{n}</button>;
}`;
  assert.deepEqual(await story(code, [[{ step: 1 }], [{ step: 5 }]], ['#go', '#nowhere', 'button']), {
    threw: false, draws: 0,
    lines: ['log "on" 1', '<button id="go">0</button>', '<button id="go">2</button>',
      'log "off" {step:1}', 'log "on" 5', '<button id="go">2</button>', '<button id="go">12</button>', 'log "off" {step:5}'],
  });
});

test('a drawing or a press that throws is part of the story, and nothing is drawn after a drawing that threw', async () => {
  const code = `export function One({ n }) {
  if (n > 1) throw new TypeError('too many');
  return <i id="bad" onClick={() => { throw { odd: n }; }}>{n}</i>;
}`;
  assert.deepEqual(await story(code, [[{ n: 1 }], [{ n: 2 }], [{ n: 1 }]], ['#bad']), {
    threw: true, draws: 0,
    lines: ['<i id="bad">1</i>', 'click #bad threw {odd:1}', '<i id="bad">1</i>', 'render threw TypeError: too many', ''],
  });
  assert.equal((await story('export const One = () => <p />;', [[{}]])).threw, false);
});

test('what Node says of a mistake is kept without the names a compiler may change, and what an author says is kept whole', async () => {
  for (const [said, kept] of [
    ['(intermediate value).filter is not a function', 'something is not a function'],
    ['t2.filter is not a function', 'something is not a function'],
    ["Cannot read properties of undefined (reading 'share')", 'Cannot read properties of undefined'],
    ["Cannot read properties of null (reading 'share')", 'Cannot read properties of null'],
    ['x is not a function, said the author', 'x is not a function, said the author'],
    ["Oh: Cannot read properties of null (reading 'a')", "Oh: Cannot read properties of null (reading 'a')"],
    ["Cannot read properties of null (reading 'a') again", "Cannot read properties of null (reading 'a') again"],
  ] as const) assert.equal(plain(said), kept);
  const { lines } = await story('export const One = ({ a }) => <p>{a.b.c}</p>;', [[{ a: {} }]]);
  assert.equal(lines[0], 'render threw TypeError: Cannot read properties of undefined');
});

test('what is not a component is told about too: whatever it gives back is written down', async () => {
  const lines = async (code: string, ...args: readonly unknown[]): Promise<readonly string[]> => (await story(code, [args])).lines.slice(0, 1);
  assert.deepEqual(await lines('export const One = (a, b) => [a, b, { sum: a + b }];', 1, 2), ['[1,2,{sum:3}]']);
  assert.deepEqual(await lines('export const One = () => [];'), ['[]']);
  assert.deepEqual(await lines('export const One = () => null;'), ['']);
  assert.deepEqual(await lines('export const One = () => [<b key="1" />, <i key="2" />];'), ['<b></b><i></i>']);
  assert.deepEqual(await lines('export const One = () => [<b key="1" />, 2];'), ['[&lt;&quot;b&quot; {}>,2]']);
  assert.deepEqual(await lines("import { memo } from 'react';\nexport const One = memo(({ a }) => <p>{a}</p>);", { a: 1 }), ['<p>1</p>']);
});

test('nothing outside the component moves: the same clock, the same chance, no timers, and ids that do not depend on what came before', async () => {
  const code = `export function One() {
  const later = [setTimeout(() => {}, 0), setInterval(() => {}, 0), requestAnimationFrame(() => {})];
  console.warn('quiet'); console.error('quiet');
  return [Date.now(), new Date(), new Date(5), new Date() instanceof Date, Math.random(), Math.max(1, 2), later, fetch('/') instanceof Promise];
}`;
  assert.deepEqual((await story(code, [[]])).lines, Array.from({ length: 2 }, () => '[1767268800000,Date(1767268800000),Date(5),true,0.5,2,[0,0,0],true]'));
  assert.deepEqual((await story('export const One = ({ id }) => <p id={id}><b id="_r_9_" title={id} /></p>;', [[{ id: '_r_1a_' }]])).lines.at(0),
    '<p id="id0"><b id="id1" title="id0"></b></p>');
});

test('an imported component shows what it is given, is counted, and has its handlers pressed', async () => {
  const code = `import { Box } from 'x';
export const One = ({ n }) => <Box n={n} onPick={(event, i) => event + i + n} onNothing={1}>
  {(arg, i) => <Box.Item at={i}>{String(arg)}</Box.Item>}
</Box>;`;
  const others: Import = (name) => (name === 'x' ? { Box: world.part('Box') } : nobody(name));
  const drawn = (n: number): string => `<x-stub name="Box" data-props="{n:${n},onPick:fn,onNothing:1}">`
    + `<x-stub name="Box.Item" data-props="{at:0}">arg</x-stub></x-stub>`;
  assert.deepEqual(await story(code, [[{ n: 1 }], [{ n: 2 }]], [], others), {
    threw: false, draws: 4, lines: [drawn(1), 'Box.onPick -> "event11"', drawn(1), drawn(2), 'Box.onPick -> "event12"', drawn(2)],
  });
  // The next story starts from nothing: no draws, and nobody left to press.
  assert.deepEqual(await story('export const One = () => <p />;', [[]]), { threw: false, draws: 0, lines: ['<p></p>', '<p></p>'] });
  assert.equal(world.part('Box'), world.part('Box'));
  assert.notEqual(world.part('Box'), world.part('Menu'));
});

test('a component nobody declared is a stand-in only in code that is said to be strange', async () => {
  const code = 'export const One = () => <Gone at={typeof gone} own={String([1])} />;';
  assert.deepEqual((await story(code, [[]], [], nobody, true)).lines.slice(0, 1),
    ['<x-stub name="Gone" data-props="{at:&quot;undefined&quot;,own:&quot;1&quot;}"></x-stub>']);
  assert.deepEqual((await story(code, [[]])).lines, ['render threw ReferenceError: Gone is not defined', '']);
  assert.throws(() => world.open('a.tsx', "import 'elsewhere';", nobody), /^Error: no elsewhere here$/);
  assert.throws(() => world.open('a.tsx', 'let a = ;', nobody), /a\.tsx:1:8: ERROR/);
});

test('code that never comes back is given up on, and forgetting React makes room for a new world', async () => {
  const old = load('react');
  const hanging = new World(100);
  const never = hanging.open('a.tsx', 'export const One = () => { for (;;); };', nobody)['One'];
  await assert.rejects(hanging.tell({ fn: never, renders: [[]], clicks: [] }), (error) => error instanceof Hung && error.message === 'it never comes back');
  forgetReact();
  assert.notEqual(load('react'), old);
  assert.equal(load('jsdom'), load('jsdom'));
});

test('a value is written down the same way every time, and never without end', () => {
  const circle: Record<string, unknown> = { recentlyCreatedOwnerStacks: 1 };
  circle['self'] = circle;
  for (const [value, said] of [
    ['a"b', '"a\\"b"'], [1, '1'], [null, 'null'], [undefined, 'undefined'], [(): void => undefined, 'fn'], [[1, ['a']], '[1,["a"]]'],
    [new Map([[1, 2]]), 'Map[[1,2]]'],
    [new Set(['a']), 'Set["a"]'], [new Date(7), 'Date(7)'], [{ nodeType: 1 }, 'node'], [circle, '{self:{self:{self:{self:..}}}}'], [[[[[[1]]]]], '[[[[..]]]]'],
    [{ $$typeof: 1, type: 'p', props: { a: [[[1]]] } }, '<"p" {a:[[..]]}>'],
  ] as const) assert.equal(say(value), said);
});

test('a stand-in answers to every name, and says where it came from', () => {
  assert.equal(Reflect.get(stub('lib.Chart'), 'displayName'), 'lib.Chart', 'React copies this name, and a function cannot be copied');
  const app = stub('app');
  const get = (path: readonly string[]): unknown => path.reduce((from: unknown, key) => (typeof from === 'function' ? Reflect.get(from, key) : null), app);
  assert.equal(stub('app'), app);
  assert.equal(get(['a', 'b']), stub('app.a.b'));
  assert.equal(say(get(['a', 'b'])), 'app.a.b');
  assert.equal(`${String(app)} ${Number(get(['length'])) + Number(get(['size']))}`, 'app 4');
  assert.deepEqual([...Object(app)], [stub('app[0]'), stub('app[1]')]);
  assert.deepEqual(['then', 'prototype', '$$typeof', 'toJSON', 'nodeType', 'current'].map((key) => get([key])), Array.from({ length: 6 }, () => undefined));
  assert.equal(Reflect.get(app, Symbol.toStringTag), undefined);
  assert.ok('anything' in app);
  assert.equal(app('a', 1), 'app("a",1)');
  assert.equal(stub('app.useThing')(1), stub('app.useThing()'));
  assert.equal(stub('useThing')(), stub('useThing()'));
  assert.equal(app('x'.repeat(394)), `app("${'x'.repeat(394)}")`.length > 400 ? stub('app()') : `app("${'x'.repeat(394)}")`);
  assert.equal(app('x'.repeat(393)), `app("${'x'.repeat(393)}")`);
  const [map, join, text, value, made] = [get(['map']), get(['join']), get(['toString']), get(['valueOf']), get(['constructor'])];
  assert.ok(typeof map === 'function' && typeof join === 'function' && typeof text === 'function' && typeof value === 'function');
  assert.deepEqual(Reflect.apply(map, undefined, [String]), ['app[0]', 'app[1]']);
  assert.equal(Reflect.apply(join, undefined, ['+']), 'app[0]+app[1]');
  assert.deepEqual([Reflect.apply(text, undefined, []), Reflect.apply(value, undefined, [])], ['app', 'app']);
  assert.equal(made, stub('app.constructor'));
});

test('a compiler that gives no code, or half of it with an error, has not taken the file', () => {
  assert.deepEqual([babel().name, oxc().name], ['babel', 'oxc']);
  assert.equal(babel().compile('a.tsx', '// babel: 1 => 2\nlet a = 1;'), '// babel: 1 => 2\nlet a = 2;');
  assert.throws(() => babel().compile('a.tsx', '// babel: refuse'), /babel would not take it/);
  assert.equal(oxc().compile('a.js', '// babel, oxc: 1 => 2\nlet a = 1;'), '// babel, oxc: 1 => 2\nlet a = 2;');
  assert.throws(() => oxc().compile('a.tsx', '// oxc: nothing'), /^Error: oxc gave no code$/);
  assert.throws(() => oxc().compile('a.tsx', '// oxc: half'), /^Error: oxc: \{"message":"half of it"\}$/);
  assert.throws(() => call('react', 'gone'), /^Error: react has no gone\(\)$/);
});

test('a module is always an object, and one that is nothing but a value is not a module', () => {
  const put = (name: string, code: string): void => {
    mkdirSync(join(box, 'node_modules', name), { recursive: true });
    writeFileSync(join(box, 'node_modules', name, 'index.js'), code);
  };
  put('is-function', 'module.exports = Object.assign(() => 1, { more: 2 });');
  put('is-nothing', 'module.exports = 5;');
  const found = load('is-function');
  assert.deepEqual([Object.keys(found), found['more'], typeof found['default']], [['more', 'default'], 2, 'function']);
  assert.throws(() => load('is-nothing'), /^Error: is-nothing exports nothing$/);
});

test('the parser reads JSX in a .js file, leaves no brackets, and says null to what is not a program', () => {
  const parse = parser();
  const tree = parse('a.js', 'const a = (<p />);');
  assert.equal(tree?.type, 'Program');
  assert.match(JSON.stringify(tree), /"init":\{"type":"JSXElement"/);
  assert.equal(parse('a.tsx', 'const = 1;'), null);
});

test('files are found in every folder, in order, but not among what is installed or hidden', () => {
  for (const path of ['b.ts', 'a/z.ts', 'a/y.js', 'node_modules/n.ts', '.git/g.ts', 'c.ts']) {
    mkdirSync(join(box, 'found', path, '..'), { recursive: true });
    writeFileSync(join(box, 'found', path), path);
  }
  const files = filesIn(join(box, 'found'), /\.ts$/);
  assert.deepEqual(files.map((file) => read(file)), ['a/z.ts', 'b.ts', 'c.ts']);
});
