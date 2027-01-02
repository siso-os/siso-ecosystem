import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { readJsonFile } from '../../contract/contract.api.ts';
import { must } from '../../contract/index.ts';
import { mapGaps, parseScreenMap, surfacesIn } from './index.ts';

const row = { id: 'home', path: '/', expect: 'Hello', shows: [] as string[] };

test('a map with a hole in it is refused, and says which screen', () => {
  const refused: readonly (readonly [unknown, RegExp])[] = [
    [null, /needs "screens"/], [{ screens: [] }, /at least one/], [{ screens: [row, row] }, /"home" is there twice/],
    [{ screens: [{ ...row, id: 'Home Page' }] }, /lower-case/], [{ screens: [{ ...row, path: 'https://other.example' }] }, /starts with one/],
    [{ screens: [{ ...row, path: '//other.example' }] }, /starts with one/], [{ screens: [{ ...row, path: '/\\other.example' }] }, /starts with one/],
    [{ screens: [{ ...row, expect: ' ' }] }, /an empty page would pass/], [{ screens: [{ ...row, shows: [1] }] }, /list of surface keys/],
    [{ screens: [row], leftOut: { 'popup:a.tsx': 'n/a' } }, /without a reason/], [{ screens: [row], leftOut: [] }, /object of surface/],
  ];
  for (const [raw, says] of refused) { const got = parseScreenMap(raw); assert.ok(!got.ok && says.test(got.error), JSON.stringify([raw, got])); }
  assert.deepEqual(must(parseScreenMap({ screens: [row] })), { screens: [row], leftOut: {} });
  assert.equal(must(parseScreenMap({ screens: [row], leftOut: { 'popup:a.tsx': 'twelve chars' } })).leftOut['popup:a.tsx'], 'twelve chars');
});

const APP = new Map([
  ['pay.tsx', `// <dialog> in a comment is no pop-up
export function Pay() {
  /* role="dialog" */
  return <><div role="dialog" aria-modal="true" /><p role={'alert'}>No</p></>
}
const Sure = () => {
  if (!window.confirm('Sure?')) return null
  return <dialog open><p role="status" /></dialog>
}
export default function Last() { return <div role='alertdialog' /> }
`],
  ['page.html', `<!-- <dialog> -->
<p role="status"></p>
<p role="alert"></p>
<script>document.querySelector('[role="dialog"]'); form.confirm(1)</script>`],
]);

test('every pop-up, notice and browser box is found by a name that survives a moved line', () => {
  const found = surfacesIn(APP);
  assert.deepEqual(found.map((s) => `${s.key}@${s.line}`), [
    'popup:pay.tsx#Pay@4', 'notice:pay.tsx#Pay@4', 'native:pay.tsx#Sure@7', 'popup:pay.tsx#Sure@8', 'notice:pay.tsx#Sure@8', 'popup:pay.tsx#Last@10',
    'notice:page.html@2', 'notice:page.html~2@3',
  ]);
  const moved = new Map([...APP].map(([file, text]) => [file, `\n\n${text}`]));
  assert.deepEqual(surfacesIn(moved).map((s) => s.key), found.map((s) => s.key));
});

test('code and map are held against each other both ways', () => {
  const keys = surfacesIn(APP).map((s) => s.key), [first = '', second = '', third = '', ...rest] = keys;
  const map = (shows: readonly string[], leftOut: Record<string, string> = {}) =>
    must(parseScreenMap({ screens: [{ ...row, shows }, { ...row, id: 'two', shows: [second] }], leftOut }));
  assert.deepEqual(mapGaps(map([first, ...rest], { [third]: 'the browser draws this one itself' }), surfacesIn(APP)), []);
  assert.deepEqual(mapGaps(map([first, third, ...rest.slice(1)]), surfacesIn(APP)).map((g) => [g.kind, g.key]), [['not-on-the-map', rest[0]]]);
  assert.match(mapGaps(map([first, third, ...rest.slice(1)]), surfacesIn(APP))[0]?.line ?? '', /^pay\.tsx:8 /);
  const twice = mapGaps(map([...keys, 'popup:old.tsx'], { [second]: 'left out for a valid reason' }), surfacesIn(APP));
  assert.deepEqual(twice.map((g) => [g.kind, g.key]), [['claimed-twice', second], ['gone', 'popup:old.tsx']]);
  assert.match(twice[0]?.line ?? '', /two/);
  assert.match(twice[0]?.line ?? '', /leftOut/);
  const late = map(keys.filter((k) => k !== second), { 'native:old.tsx': 'it was removed last spring' });
  assert.deepEqual(mapGaps(late, surfacesIn(APP)).map((g) => g.kind), ['gone'], 'a reason does not outlive what it was for');
});

test('the example\'s map has every surface of the example\'s app', () => {
  const dir = join(import.meta.dirname, 'example'), files = readdirSync(join(dir, 'app'));
  const surfaces = surfacesIn(new Map(files.map((name) => [name, readFileSync(join(dir, 'app', name), 'utf8')])));
  assert.deepEqual(mapGaps(must(parseScreenMap(readJsonFile(join(dir, 'map.json')))), surfaces), []);
  assert.equal(surfaces.length, 2);
});
