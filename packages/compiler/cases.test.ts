import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agree, argumentsFor, caseOf, codesIn, refusedOptions } from './cases.core.ts';
import { EDITS, plant } from './planted.core.ts';
import { quantile, row } from './quantile.core.ts';

test('a case is taken apart the way TypeScript writes them', () => {
  const found = caseOf('one.ts', [
    '// What it is.', '// @Strict: true', '// @target: es2022, esnext', '// @lib: es2022,dom', '// @expect: TS1, TS2',
    '// @filename: /src/../a.ts\r', 'let a;\r',
    '// @filename: ../out.ts', 'let b;', '// @filename: node_modules/x/index.d.ts', 'export {};', '// @filename: b.js', '',
  ].join('\n'));
  assert.deepEqual([...found.options], [['strict', 'true'], ['target', 'es2022'], ['lib', 'es2022,dom']]);
  assert.deepEqual(found.files.map(({ path }) => path), ['a.ts', 'node_modules/x/index.d.ts', 'b.js']);
  assert.equal(found.files[0]?.text, 'let a;');
  assert.deepEqual(found.expect, ['TS1', 'TS2']);
  assert.deepEqual(argumentsFor(found).roots, ['a.ts']);
  assert.deepEqual(argumentsFor(caseOf('a.js', '// @checkJs: true\n// @module: *\nlet a;')).roots, ['a.js']);
  assert.deepEqual([...argumentsFor(caseOf('a.js', '// @checkJs: true\n// @module: *\nlet a;')).flags], [['checkjs', 'true']]);
  // Code above the first file name is a file too, and a case with one file has no other name for it.
  assert.deepEqual(caseOf('top.ts', 'let a;\n// @filename: b.ts\n').files.map(({ path }) => path), ['top.ts', 'b.ts']);
  assert.deepEqual(caseOf('none.ts', '// @expect: none\n').expect, []);
  assert.equal(caseOf('silent.ts', 'let a;').expect, null);
  const config = argumentsFor(caseOf('c.ts', '// @strict: true\n// @filename: p/tsconfig.json\n{}\n// @filename: p/a.ts\n'));
  assert.deepEqual([[...config.flags], config.roots], [[['project', 'p/tsconfig.json']], []]);
});

test('an answer is held against the referee, and a false green is told apart from everything else', () => {
  const [red, fine] = [{ code: 2, text: 'a.ts(1,1): error TS1: x\nb.ts(1,1): error TS2: y\n' }, { code: 0, text: '' }];
  assert.equal(agree(red, red), 'same');
  assert.equal(agree(red, fine), 'false green');
  assert.equal(agree(fine, red), 'false red');
  assert.equal(agree(red, { code: 2, text: 'b.ts(1,1): error TS2: y\na.ts(1,1): error TS1: x\n' }), 'another order');
  assert.equal(agree(red, { code: 2, text: 'a.ts(1,1): error TS1: x\n' }), 'other lines');
  assert.equal(agree(red, { code: 1, text: red.text }), 'other lines');
  assert.equal(agree(red, { code: 101, text: 'panicked' }), 'stopped');
  assert.equal(agree(fine, { code: null, text: '' }), 'stopped');
  assert.deepEqual(codesIn(`${red.text}${red.text}`), ['TS1', 'TS2']);
  const said = "error TS5023: Unknown compiler option '--fooBar'.\nerror TS5108: Option 'target=ES5' has been removed.\na.ts(1,1): error TS2: 'c'\n";
  assert.deepEqual(refusedOptions(said), ['foobar', 'target']);
});

test('the same files give the same planted mistakes, of every kind that fits', () => {
  const text = 'export interface A {\n  readonly a: string;\n  readonly b: number;\n}\nexport function run(a: string): string {\n  return a;\n}\n';
  const files = [{ path: 'none.ts', text: '' }, { path: 'a.ts', text }];
  const planted = plant(files, Object.keys(EDITS).length);
  assert.deepEqual(planted.map(({ kind }) => kind), Object.keys(EDITS));
  assert.deepEqual(plant(files, Object.keys(EDITS).length), planted);
  assert.ok(planted.every((each) => each.text !== files.find(({ path }) => path === each.path)?.text));
  assert.match(planted.find(({ kind }) => kind === 'a member taken out of an interface')?.text ?? '', /interface A \{\n {2}readonly b: number;\n\}/);
  assert.match(planted.find(({ kind }) => kind === 'another return type')?.text ?? '', /run\(a: string\): number \{/);
  assert.deepEqual(plant([], 3), []);
  // Spread evenly over the files, and a file with nothing to break is passed over for the next one.
  const many = Array.from({ length: 6 }, (_, i) => ({ path: `${i}.ts`, text: i === 2 ? '' : text }));
  assert.deepEqual(plant(many, 3).map(({ path }) => path), ['0.ts', '3.ts', '4.ts']);
  assert.deepEqual(plant([{ path: 'none.ts', text: '' }], 2).map(({ kind }) => kind), ['a string where a number goes']);
});

test('the checker is asked about these mistakes, and each is the one its name says', () => {
  const added = (kind: string): string => (EDITS[kind]?.('let a;') ?? '').replace('let a;', '').trim();
  assert.deepEqual(Object.keys(EDITS).filter((kind) => added(kind) === ''), [
    'an exported function renamed', 'the word export taken away', 'another return type', 'one more parameter', 'a member taken out of an interface',
  ]);
  const run = 'export function run(a: string): string { return a; }';
  assert.equal(EDITS['an exported function renamed']?.(run), run.replace('run', 'runPlanted'));
  assert.equal(EDITS['the word export taken away']?.(run), run.replace('export ', ''));
  assert.equal(EDITS['one more parameter']?.(run), run.replace('(', '(planted: symbol, '));
  assert.match(added('a local nobody uses'), /^function plantedAndForgotten/);
  assert.match(added('a possible undefined used at once'), /\[0\]\.length;$/);
});

test('a table line has a wall on both sides', () => {
  assert.equal(row('a', 1, 'b'), '| a | 1 | b |');
});

test('a quantile is always a number that was measured', () => {
  assert.deepEqual([quantile([3, 1, 2, 4], 0.5), quantile([3, 1, 2], 0.95), quantile([5], 0), quantile([], 0.5)], [2, 3, 5, 0]);
});
