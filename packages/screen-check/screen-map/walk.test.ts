// The walk and the plant gate on a pretend browser. bin/siso-screen-map.ts runs the walk in a real one.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { must } from '../../contract/index.ts';
import type { Browser, PageRequest } from '../../ui-verify/index.ts';
import { LOOK, parseScreenMap, parseScreenPlants, provePlants, walkScreens } from './index.ts';
import type { Known, Look, ScreenPlant, WalkOptions } from './index.ts';

const map = must(parseScreenMap({ screens: ['one', 'two', 'three'].map((id) => ({ id, path: `/${id}`, expect: `This is ${id}` })) }));
const ORIGIN = 'http://127.0.0.1:4999';
const word = (text: string, x = 20): Look['words'][number] => ({ text, x, y: 20, w: 100, h: 20 });
const look = (...words: Look['words']): Look => ({ width: 390, height: 844, words, popups: [] });

/** `at` answers each visit to a screen: its words, how it looks, or why it did not open. */
interface Answer { readonly says?: string; readonly looks?: readonly Look[]; readonly fails?: string }
function pretend(at: (id: string, visit: number) => Answer) {
  const seen = { open: 0, most: 0, closed: 0, visits: new Map<string, number>(), passes: [] as boolean[] };
  const browser: Browser = {
    close: () => Promise.resolve(),
    newPage: () => {
      seen.most = Math.max(seen.most, ++seen.open);
      let answer: Answer = {}, looks = 0, id = '';
      return Promise.resolve({
        guard(pass: (r: PageRequest) => boolean) {
          seen.passes.push(...['GET', 'HEAD', 'POST', 'DELETE'].map((method) => pass({ url: ORIGIN, method, kind: 'fetch' })));
          return Promise.resolve();
        },
        open(url: string) {
          id = new URL(url).pathname.slice(1);
          const n = (seen.visits.get(id) ?? 0) + 1;
          seen.visits.set(id, n);
          answer = at(id, n);
          return Promise.resolve(answer.fails ?? null);
        },
        wait: () => Promise.resolve(),
        read(expression: string) {
          const all = answer.looks ?? [look(word(id))];
          if (expression === LOOK) return Promise.resolve(all[Math.min(looks++, all.length - 1)]);
          return Promise.resolve(expression.includes(JSON.stringify((answer.says ?? `This is ${id}`).toLowerCase())));
        },
        close() { seen.open--; seen.closed++; return Promise.resolve(); },
      });
    },
  };
  return { browser, seen };
}
const walked = async (at: (id: string, visit: number) => Answer, over: Partial<WalkOptions> = {}) => {
  const { browser, seen } = pretend(at), report = await walkScreens({ map, origin: ORIGIN, browser, limitMs: 200, ...over });
  return { seen, report, faults: Object.fromEntries(report.screens.filter((s) => s.faults.length > 0).map((s) => [s.id, s.faults.map((f) => f.kind)])) };
};

test('every screen is opened once, a few at a time, read only, and each page is closed', async () => {
  const { report, seen } = await walked(() => ({}), { atOnce: 2 });
  assert.ok(report.ok && report.screens.length === 3);
  assert.deepEqual([[...seen.visits.values()], seen.most, seen.open, seen.closed], [[1, 1, 1], 2, 0, 3]);
  assert.deepEqual(seen.passes.slice(0, 4), [true, true, false, false], 'nothing is sent, only read');
});

test('a screen that does not open, never says its words, or looks wrong fails for that', async () => {
  const bad: Readonly<Record<string, Answer>> = { one: { fails: 'refused' }, two: { says: 'Something else' }, three: { looks: [look(word('a'), word('b'))] } };
  const { report, faults } = await walked((id) => bad[id] ?? {});
  assert.equal(report.ok, false);
  assert.deepEqual(faults, { one: ['not-opened'], two: ['never-came'], three: ['words-on-words'] });
});

test('a page is judged when it has stopped moving, and one that never stops is judged at the limit', async () => {
  const piled = look(word('a'), word('b'));
  assert.ok((await walked(() => ({ looks: [piled, look(word('a')), look(word('a'))] }))).report.ok, 'styles came late');
  const moving = Array.from({ length: 50 }, (_, i) => look(word('a', i)));
  assert.ok((await walked(() => ({ looks: moving }))).report.ok);
});

test('a fault that is gone the second time is told, not hidden, and one that stays fails', async () => {
  const { report, seen } = await walked((id, n) => (id === 'two' && n === 1 ? { looks: [look()] } : {}));
  assert.deepEqual([report.ok, report.screens.map((s) => s.unsteady), [...seen.visits.values()]], [true, [false, true, false], [1, 2, 1]]);
});

test('a known fault is let by only while it is there', async () => {
  const known: readonly Known[] = [{ screen: 'one', kind: 'blank', why: 'the banner is being redrawn' }];
  assert.ok((await walked((id) => (id === 'one' ? { looks: [look()] } : {}), { known })).report.ok);
  const gone = await walked(() => ({}), { known });
  assert.deepEqual(gone.faults, { one: ['known-is-gone'] });
  assert.match(gone.report.screens[0]?.faults[0]?.line ?? '', /^blank is mended:/);
  const other = await walked((id) => (id === 'one' ? { looks: [look(word('a'), word('b'))] } : {}), { known });
  assert.deepEqual(other.faults, { one: ['words-on-words', 'known-is-gone'] });
});

test('a walk of nothing, of a screen that is not there, or of a site it may not visit is an error', async () => {
  await assert.rejects(walked(() => ({}), { only: [] }), /a walk of none proves nothing/);
  await assert.rejects(walked(() => ({}), { only: ['nine'] }), /"nine" is not on the map/);
  await assert.rejects(walked(() => ({}), { known: [{ screen: 'nine', kind: 'blank', why: '' }] }), /"nine" is not on the map/);
  await assert.rejects(walked(() => ({}), { origin: 'https://shop.example' }), /screen-map: /);
});

function app(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'screen-map-test-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(join(dir, 'node_modules'));
  for (const { id } of map.screens) writeFileSync(join(dir, `${id}.txt`), 'good good\nfine\n');
  return dir;
}
const plant = (screen: string, over: Partial<ScreenPlant> = {}): ScreenPlant =>
  ({ id: `${screen}-bare`, screen, file: `${screen}.txt`, search: 'fine', replace: 'bare', fault: 'blank', ...over });
const all = [plant('one'), plant('two'), plant('three')];
/** A screen is as good as its file: "bare" shows nothing, "piled" has words on words. */
const walkFiles = async (dir: string, only: readonly string[]) => {
  const { browser } = pretend((id) => {
    const text = readFileSync(join(dir, `${id}.txt`), 'utf8');
    return { looks: [text.includes('bare') ? look() : text.includes('piled') ? look(word('a'), word('b')) : look(word('a'))] };
  });
  return walkScreens({ map, origin: ORIGIN, browser, only });
};

test('a planted mistake counts only when its own screen fails for its own reason', async (t) => {
  const dir = app(t), prove = async (plants: readonly ScreenPlant[], walk = walkFiles) => provePlants({ app: dir, map, plants, walk });
  const good = await prove(all);
  assert.ok(good.ok, JSON.stringify(good));
  assert.equal(readFileSync(join(dir, 'one.txt'), 'utf8'), 'good good\nfine\n', 'your own files are never changed');
  const status = async (odd: ScreenPlant): Promise<unknown[]> => { const r = await prove([...all.slice(1), odd]); return [r.ok, r.rows.at(-1)?.status]; };
  assert.deepEqual(await status(plant('one', { replace: 'still fine' })), [false, 'missed']);
  assert.deepEqual(await status(plant('one', { replace: 'piled' })), [false, 'wrong-reason']);
  const wrongReason = await prove([...all.slice(1), plant('one', { replace: 'piled' })]);
  assert.match(wrongReason.rows.at(-1)?.detail ?? '', /wanted blank, got words-on-words/);
  assert.deepEqual(await status(plant('one', { search: 'good' })), [false, 'unfit'], 'there twice');
  assert.deepEqual(await status(plant('one', { search: 'gone' })), [false, 'unfit'], 'not there');
  assert.deepEqual(await status(plant('nine', { file: 'one.txt' })), [false, 'unfit']);
  assert.deepEqual(await status(plant('one', { file: 'two.txt' })), [false, 'missed'], 'another screen going bad is not this one caught');
});

test('a screen with no plant fails the gate, and so does an app that was already wrong', async (t) => {
  const dir = app(t);
  const short = await provePlants({ app: dir, map, plants: all.slice(1), walk: walkFiles });
  assert.deepEqual([short.ok, short.unplanted], [false, ['one']]);
  writeFileSync(join(dir, 'two.txt'), 'bare fine\n');
  const sick = await provePlants({ app: dir, map, plants: all, walk: walkFiles });
  assert.deepEqual([sick.ok, sick.rows], [false, []]);
});

test('plants are read strictly', () => {
  for (const [raw, says] of [
    [[], /an empty one proves nothing/], [[{ ...plant('one'), search: 3 }], /are all text/], [[{ ...plant('one'), fault: 'ugly' }], /is one of/],
    [[{ ...plant('one'), replace: 'fine' }], /changes nothing/], [[{ ...plant('one'), search: '' }], /changes nothing/],
    [[plant('one'), plant('one')], /is there twice/], [[{ ...plant('one'), file: '../x' }], /inside the app/],
    [[{ ...plant('one'), file: '/etc/hosts' }], /inside the app/],
  ] as const) { const got = parseScreenPlants(raw); assert.ok(!got.ok && says.test(got.error), JSON.stringify(got)); }
  assert.deepEqual(must(parseScreenPlants(all)), all);
});
