import assert from 'node:assert/strict';
import test from 'node:test';
import { lookFaults, parseLook } from './index.ts';
import type { Look, Popup, Words } from './index.ts';

const word = (text: string, x: number, y: number, w = 100, h = 20): Words => ({ text, x, y, w, h });
const popup = (over: Partial<Popup> = {}): Popup => ({ name: 'Sure?', x: 45, y: 322, w: 300, h: 200, inside: [{ x: 60, y: 330, w: 200, h: 170 }], ...over });
const phone = (over: Partial<Look> = {}): Look => ({ width: 390, height: 844, words: [word('Hello', 20, 20)], popups: [], ...over });
const kinds = (look: Look): string[] => lookFaults(look).map((f) => f.kind);

test('a page as it should be has no fault', () => {
  assert.deepEqual(lookFaults(phone({ words: [word('one', 20, 20), word('two', 20, 38), word('three', 125, 20)], popups: [popup()] })), []);
});

test('each thing the eye catches is caught, and named', () => {
  assert.deepEqual(kinds(phone({ words: [] })), ['blank']);
  assert.deepEqual(lookFaults(phone({ words: [word('Price', 20, 20), word('Note', 60, 25)] })),
    [{ kind: 'words-on-words', line: '"Price" and "Note" are drawn in one place' }]);
  assert.deepEqual(kinds(phone({ words: [word('long', 320, 20)] })), ['cut-off']);
  assert.deepEqual(kinds(phone({ words: [word('left', -30, 20)] })), ['cut-off']);
  assert.deepEqual(kinds(phone({ popups: [popup({ x: 70 })] })), ['off-centre']);
  assert.deepEqual(kinds(phone({ popups: [popup({ y: 400, inside: [{ x: 60, y: 405, w: 200, h: 190 }] })] })), ['off-centre']);
  assert.deepEqual(lookFaults(phone({ popups: [popup({ inside: [{ x: 60, y: 330, w: 10, h: 50 }] })] })),
    [{ kind: 'mostly-empty', line: '"Sure?": 75% of its height has nothing in it' }]);
});

test('a sheet at the bottom, a panel at the side and a small box are as they were meant', () => {
  const full = (p: Popup): Popup => ({ ...p, inside: [p] });
  assert.deepEqual(kinds(phone({ popups: [full(popup({ x: 0, y: 544, w: 390, h: 300 }))] })), [], 'a sheet');
  assert.deepEqual(kinds(phone({ width: 1280, height: 800, popups: [full(popup({ x: 980, y: 0, w: 300, h: 800 }))] })), [], 'a panel');
  assert.deepEqual(kinds(phone({ popups: [popup({ y: 372, h: 100, inside: [] })] })), [], 'a small box');
  assert.deepEqual(kinds(phone({ popups: [popup({ y: 342, h: 160, inside: [] })] })), ['mostly-empty'], '160 px is not small');
  assert.deepEqual(kinds(phone({ popups: [popup({ x: 51, y: 322, w: 300 })] })), [], '6 px off is within tolerance');
  assert.deepEqual(kinds(phone({ popups: [popup({ x: 6, y: 322, w: 378 })] })), [], '378 px wide is exact full-width');
  const exact40 = 'a'.repeat(40);
  const longCut = lookFaults(phone({ words: [word(exact40, 400, 10)] }))[0]?.line ?? '';
  assert.ok(longCut.includes(`"${exact40}"`), longCut);
});

test('overlapping things in a pop-up are not counted twice, nor what hangs out of it', () => {
  const inside = [{ x: 60, y: 200, w: 10, h: 172 }, { x: 60, y: 330, w: 10, h: 42 }, { x: 80, y: 340, w: 10, h: 32 }, { x: 60, y: 500, w: 10, h: 500 }];
  assert.deepEqual(lookFaults(phone({ popups: [popup({ inside })] })).map((f) => f.line), ['"Sure?": 64% of its height has nothing in it']);
});

test('what comes back from a page is checked before it is believed', () => {
  for (const raw of [null, undefined, 'x', {}, { width: 0, height: 5 }, { width: '390', height: 844 }]) assert.equal(parseLook(raw), null);
  const good = phone({ popups: [popup()] });
  assert.deepEqual(parseLook({ ...good, words: [...good.words, { text: 'no box' }, 7], popups: [...good.popups, null] }), good);
  assert.deepEqual(parseLook({ width: 1, height: 1 }), { width: 1, height: 1, words: [], popups: [] });
});
