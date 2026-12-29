// Contrast against what is really behind the words. A gradient, a photo or frosted glass has no one background colour to read from the CSS,
// so take two pictures, one with the glyphs marked and one with them hidden: where they differ is ink, and the second shows what it sits on.
// Marked, not as shown: white words on a white patch look the same with and without the words, and that is the patch that must fail.
import type { RgbaImage } from '../ui-verify/index.ts';
import { contrastRatio, isLargeText, type RgbaColor } from './a11y-check.ts';

/** For the first picture: every glyph in a colour few pages use, whatever its own. */
export const MARK_GLYPHS_CSS = `*, *::before, *::after, ::placeholder {
  color: #f0f !important; -webkit-text-fill-color: #f0f !important; text-shadow: none !important; transition: none !important;
}
text, tspan { fill: #f0f !important; }`;

/** For the second picture, in place of the first sheet. Only the letters go: boxes, pictures and blur stay, so the backdrop is the one the reader sees. */
export const HIDE_GLYPHS_CSS = `*, *::before, *::after, ::placeholder {
  color: transparent !important; -webkit-text-fill-color: transparent !important; -webkit-text-stroke-color: transparent !important;
  text-shadow: none !important; text-decoration-color: transparent !important; caret-color: transparent !important; transition: none !important;
}
text, tspan { fill: transparent !important; stroke: transparent !important; }`;

/** In image pixels: multiply CSS pixels by the device scale first. */
export interface PixelBox { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
export interface BackdropSample {
  readonly selector: string;
  /** The text's computed colour. Its alpha counts. */
  readonly foreground: RgbaColor;
  /** Pixels behind the glyphs, from `sampleGlyphBackdrop`. */
  readonly backdrop: readonly RgbaColor[];
  readonly fontSizePx?: number;
  readonly fontWeight?: number;
}
export interface BackdropVerdict {
  readonly selector: string;
  /** `not-measured` when there was no pixel to judge: hidden or missing text is never a pass. */
  readonly status: 'pass' | 'fail' | 'not-measured';
  /** WCAG AA: 4.5, or 3 for large text. */
  readonly required: number;
  /** The worst ratio once the allowed share of pixels is set aside; null when not measured. */
  readonly ratio: number | null;
  /** The share of pixels below `required`. */
  readonly failingShare: number;
}

/** Less than this per channel is compression or dithering, not ink. */
const INK_STEP = 8;

const pixel = (image: RgbaImage, at: number): RgbaColor => ({
  r: image.data[at] ?? 0, g: image.data[at + 1] ?? 0, b: image.data[at + 2] ?? 0, a: (image.data[at + 3] ?? 255) / 255,
});

/** The pixels of `hidden` in `box` where `marked` had ink. Empty when no glyph was drawn there. */
export function sampleGlyphBackdrop(marked: RgbaImage, hidden: RgbaImage, box: PixelBox): RgbaColor[] {
  if (marked.width !== hidden.width || marked.height !== hidden.height) throw new RangeError('the two pictures are not the same size');
  const left = Math.max(0, Math.floor(box.x)), right = Math.min(marked.width, Math.ceil(box.x + box.width));
  const top = Math.max(0, Math.floor(box.y)), bottom = Math.min(marked.height, Math.ceil(box.y + box.height));
  const out: RgbaColor[] = [];
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const at = (y * marked.width + x) * 4;
      const ink = [0, 1, 2].some((c) => Math.abs((marked.data[at + c] ?? 0) - (hidden.data[at + c] ?? 0)) >= INK_STEP);
      if (ink) out.push(pixel(hidden, at));
    }
  }
  return out;
}

/** WCAG AA for one text over its measured backdrop. Up to `allowedShare` of the pixels may fall short, 5% unless you say otherwise. */
export function evaluateBackdropContrast(sample: BackdropSample, allowedShare = 0.05): BackdropVerdict {
  if (!(allowedShare >= 0 && allowedShare < 1)) throw new RangeError('allowedShare must be from 0 up to, not including, 1');
  const { selector, foreground, backdrop } = sample;
  const required = isLargeText(sample.fontSizePx, sample.fontWeight) ? 3 : 4.5;
  const ratios = backdrop.map((behind) => contrastRatio(foreground, behind)).toSorted((a, b) => a - b);
  const ratio = ratios[Math.floor(ratios.length * allowedShare)];
  if (ratio === undefined) return { selector, status: 'not-measured', required, ratio: null, failingShare: 0 };
  const failingShare = ratios.filter((r) => r < required).length / ratios.length;
  return { selector, status: ratio < required ? 'fail' : 'pass', required, ratio, failingShare };
}
