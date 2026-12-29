// Two pictures of the same text, with and without its glyphs: contrast is judged only where there was ink.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RgbaImage } from '../ui-verify/index.ts';
import type { RgbaColor } from './a11y-check.ts';
import { evaluateBackdropContrast, HIDE_GLYPHS_CSS, sampleGlyphBackdrop } from './backdrop-contrast.ts';

const SIZE = 20;
const WHITE: RgbaColor = { r: 255, g: 255, b: 255, a: 1 };
const paint = (at: (x: number, y: number) => number): RgbaImage => ({
  width: SIZE, height: SIZE,
  data: Uint8Array.from({ length: SIZE * SIZE * 4 }, (_, i) => (i % 4 === 3 ? 255 : at(((i - i % 4) / 4) % SIZE, Math.floor(i / 4 / SIZE)))),
});
const BOX = { x: 0, y: 0, width: SIZE, height: SIZE };
/** The marked picture: every other column is ink, in magenta. */
const inked = (behind: (x: number, y: number) => number): RgbaImage => {
  const image = paint(behind);
  for (let i = 0; i < image.data.length; i += 8) image.data.set([255, 0, 255], i);
  return image;
};
const judge = (behind: (x: number, y: number) => number, foreground = WHITE, extra = {}): ReturnType<typeof evaluateBackdropContrast> =>
  evaluateBackdropContrast({ selector: 'h1', foreground, backdrop: sampleGlyphBackdrop(inked(behind), paint(behind), BOX), ...extra });

test('white text that fades into a light end of a gradient fails, though it starts out fine', () => {
  const verdict = judge((x) => x * 10);
  assert.equal(verdict.status, 'fail');
  assert.ok(verdict.ratio !== null && verdict.ratio < 4.5);
  assert.ok(verdict.failingShare > 0.1 && verdict.failingShare < 0.9);
});

test('white text over dark glass passes, and over pale glass fails', () => {
  assert.equal(judge((x, y) => 20 + (x + y) % 5).status, 'pass');
  assert.equal(judge(() => 200).status, 'fail');
});

test('white words over a pure white half fail: invisible ink is still ink', () => {
  const verdict = judge((x) => (x < SIZE / 2 ? 0 : 255));
  assert.equal(verdict.status, 'fail');
  assert.equal(verdict.ratio, 1);
  assert.equal(verdict.failingShare, 0.5);
});

test('only the backdrop under the ink counts', () => {
  // The odd columns are white, and no letter touches them.
  assert.equal(judge((x) => (x % 2 === 0 ? 10 : 255)).status, 'pass');
});

test('the text alpha and the large-text limit both count', () => {
  assert.equal(judge(() => 0, { ...WHITE, a: 0.3 }).status, 'fail');
  assert.equal(judge(() => 130).status, 'fail');
  assert.equal(judge(() => 130, WHITE, { fontSizePx: 32 }).status, 'pass');
});

test('no ink is not measured, never a pass', () => {
  const same = paint(() => 40);
  const backdrop = sampleGlyphBackdrop(same, same, BOX);
  assert.deepEqual(backdrop, []);
  assert.equal(evaluateBackdropContrast({ selector: 'p', foreground: WHITE, backdrop }).status, 'not-measured');
});

test('a few stray pixels are forgiven, and only as many as allowed', () => {
  const dark = Array.from({ length: 98 }, () => ({ r: 0, g: 0, b: 0, a: 1 }));
  const sample = { selector: 'p', foreground: WHITE, backdrop: [...dark, WHITE, WHITE] };
  assert.equal(evaluateBackdropContrast(sample).status, 'pass');
  assert.equal(evaluateBackdropContrast(sample, 0).status, 'fail');
  assert.throws(() => evaluateBackdropContrast(sample, 1), RangeError);
});

test('the box is clipped to the picture, pictures must match, and the sheet hides SVG text too', () => {
  assert.equal(sampleGlyphBackdrop(inked(() => 0), paint(() => 0), { x: -5, y: 18, width: 100, height: 100 }).length, SIZE);
  assert.throws(() => sampleGlyphBackdrop(paint(() => 0), { width: 1, height: 1, data: new Uint8Array(4) }, BOX), RangeError);
  assert.match(HIDE_GLYPHS_CSS, /text, tspan \{ fill: transparent/);
});
