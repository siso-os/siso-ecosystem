// WCAG 2.1 relative luminance and contrast ratio, computed from the sRGB definition. Fails closed.

declare const hexBrand: unique symbol;
export type Hex = string & { readonly [hexBrand]: "Hex" };

export class DnaError extends Error {
  override readonly name: string = "DnaError";
}

export interface ContrastCheck {
  readonly pair: string;
  readonly fg: Hex;
  readonly bg: Hex;
  /** Ratio floored to two decimals (never rounded up into a pass). */
  readonly ratio: number;
  readonly min: number;
  readonly pass: boolean;
}

export class ContrastViolationError extends DnaError {
  override readonly name = "ContrastViolationError";
  readonly dnaId: string;
  readonly violations: readonly ContrastCheck[];
  constructor(dnaId: string, violations: readonly ContrastCheck[]) {
    super(`${dnaId}: ${violations.length} WCAG AA contrast violation(s): ${violations.map((v) => `${v.pair} ${v.ratio}:1 < ${v.min}:1`).join("; ")}`);
    this.dnaId = dnaId;
    this.violations = violations;
  }
}

/** WCAG 2.1 thresholds: 4.5:1 for normal text, 3:1 for large text and UI components (1.4.3, 1.4.11). */
export const AA_TEXT = 4.5;
export const AA_LARGE_OR_UI = 3;

export function isHex(v: unknown): v is Hex {
  return typeof v === "string" && /^#[0-9a-f]{6}$/.test(v);
}

export function parseHex(v: unknown, path: string): Hex {
  if (typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v)) return v.toLowerCase() as Hex;
  throw new DnaError(`${path}: expected a #rrggbb colour, got ${String(v)}`);
}

function rgbOf(hex: Hex): readonly [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const toHex = (r: number, g: number, b: number): Hex =>
  `#${[r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("")}` as Hex;

/** sRGB channel to linear light, per the WCAG 2.1 definition. */
function linear(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(hex: Hex): number {
  const [r, g, b] = rgbOf(hex);
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

export function contrastRatio(a: Hex, b: Hex): number {
  const la = relativeLuminance(a), lb = relativeLuminance(b);
  const hi = Math.max(la, lb), lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/** Integer blend of two colours: `permille` of `b` into `a` (0 = a, 1000 = b), rounded half up. */
export function mix(a: Hex, b: Hex, permille: number): Hex {
  if (!Number.isInteger(permille) || permille < 0 || permille > 1000) throw new DnaError(`mix: permille out of range: ${permille}`);
  const ca = rgbOf(a), cb = rgbOf(b);
  const ch = (i: 0 | 1 | 2): number => Math.floor((ca[i] * (1000 - permille) + cb[i] * permille + 500) / 1000);
  return toHex(ch(0), ch(1), ch(2));
}

export function check(pair: string, fg: Hex, bg: Hex, min: number): ContrastCheck {
  const raw = contrastRatio(fg, bg);
  return { pair, fg, bg, ratio: Math.floor(raw * 100) / 100, min, pass: raw >= min };
}

/** Throws ContrastViolationError when any check fails; returns the checks otherwise. */
export function assertContrast(dnaId: string, checks: readonly ContrastCheck[]): readonly ContrastCheck[] {
  const bad = checks.filter((c) => !c.pass);
  if (bad.length > 0) throw new ContrastViolationError(dnaId, bad);
  return checks;
}

/** The colour from `candidates` with the highest contrast against `bg` (first wins ties). */
export function bestOn(bg: Hex, candidates: readonly Hex[]): Hex {
  let best: Hex | null = null, bestRatio = -1;
  for (const c of candidates) {
    const r = contrastRatio(c, bg);
    if (r > bestRatio) { best = c; bestRatio = r; }
  }
  if (best === null) throw new DnaError("bestOn: no candidates");
  return best;
}

/** CSS Color 4 OKLCH, D65. Quantise before interpolation, then clip to the sRGB cube. */
export type Oklch = { readonly l: number; readonly c: number; readonly h: number };
const fixed = (n: number): number => Math.round(n * 1e6) / 1e6;

export function toOklch(hex: Hex): Oklch {
  const [red, green, blue] = rgbOf(hex);
  const r = linear(red), g = linear(green), b = linear(blue);
  const x = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const y = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const z = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const a = 1.9779984951 * x - 2.428592205 * y + 0.4505937099 * z;
  const bStar = 0.0259040371 * x + 0.7827717662 * y - 0.808675766 * z;
  const c = fixed(Math.hypot(a, bStar));
  return {
    l: fixed(0.2104542553 * x + 0.793617785 * y - 0.0040720468 * z),
    c, h: c === 0 ? 0 : fixed((Math.atan2(bStar, a) * 180 / Math.PI + 360) % 360),
  };
}

export function fromOklch({ l, c, h }: Oklch): Hex {
  if (![l, c, h].every(Number.isFinite) || l < 0 || l > 1 || c < 0 || c > 1) throw new DnaError("Invalid OKLCH");
  const rad = (h % 360) * Math.PI / 180;
  const a = c * Math.cos(rad), b = c * Math.sin(rad);
  const x = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const y = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const z = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const byte = (v: number): number => Math.round(255 * Math.min(1, Math.max(0, v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055)));
  return toHex(byte(4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z),
    byte(-1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z),
    byte(-0.0041960863 * x - 0.7034186147 * y + 1.707614701 * z));
}

/** Same permille convention as mix. Neutral endpoints inherit hue, chromatic ones take the short arc. */
export function mixOklch(a: Hex, b: Hex, permille: number): Hex {
  if (!Number.isInteger(permille) || permille < 0 || permille > 1000) throw new DnaError("mixOklch: invalid permille");
  const p = toOklch(a), q = toOklch(b);
  const lerp = (x: number, y: number): number => fixed(x + (y - x) * permille / 1000);
  const start = p.c === 0 ? q.h : p.h;
  const arc = q.c === 0 ? 0 : ((q.h - start + 540) % 360) - 180;
  return fromOklch({ l: lerp(p.l, q.l), c: lerp(p.c, q.c), h: lerp(start, start + arc) });
}

/** Signed APCA Lc (SA98G). Self-contained so the Chrome probe uses the same coefficients and clamps. */
export function apcaRgb(text: readonly [number, number, number], background: readonly [number, number, number]): number {
  const blackClampExponent = 1414 / 1000; // SA98G blkClmp, exactly 1.414
  const light = ([r, g, b]: readonly [number, number, number]): number => {
    const y = 0.2126729 * (r / 255) ** 2.4 + 0.7151522 * (g / 255) ** 2.4 + 0.072175 * (b / 255) ** 2.4;
    return y < 0.022 ? y + (0.022 - y) ** blackClampExponent : y;
  };
  const fg = light(text), bg = light(background);
  if (Math.abs(bg - fg) < 0.0005) return 0;
  const raw = 1.14 * (bg > fg ? bg ** 0.56 - fg ** 0.57 : bg ** 0.65 - fg ** 0.62);
  return Math.abs(raw) < 0.1 ? 0 : Math.trunc((raw - Math.sign(raw) * 0.027) * 10000) / 100;
}

export const apcaContrast = (fg: Hex, bg: Hex): number => apcaRgb(rgbOf(fg), rgbOf(bg));
