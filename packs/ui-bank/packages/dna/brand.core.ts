// Brand DNA: a compact spec (brand.json) compiled into a full, contrast-proven design system.
// Every derived value is computed with integer or fixed-precision math, so the output is byte-stable.
import { isRecord, isSlug, isSafeLabel } from "../contract/index.ts";
import { AA_LARGE_OR_UI, AA_TEXT, ContrastViolationError, DnaError, assertContrast, bestOn, check, contrastRatio, apcaContrast, mix, mixOklch, parseHex,
  toOklch, fromOklch } from "./contrast.core.ts";
import type { ContrastCheck, Hex } from "./contrast.core.ts";

export const POLARITIES = ["light", "dark"] as const;
export const DENSITIES = ["compact", "comfortable", "balanced", "airy"] as const;
export const RADII = ["sharp", "soft", "pill"] as const;
export const BORDERS = ["hairline", "solid", "none"] as const;
export const ELEVATIONS = ["flat", "soft", "deep"] as const;
export const MOTIONS = ["snappy", "smooth", "still"] as const;
export const SCALE_RATIOS = ["minor-third", "major-third", "perfect-fourth", "golden"] as const;
const TRACKINGS = ["tight", "normal", "wide"] as const;

export type Polarity = (typeof POLARITIES)[number];
export type Density = (typeof DENSITIES)[number];
export type RadiusPhysics = (typeof RADII)[number];
export type BorderStyle = (typeof BORDERS)[number];
export type Elevation = (typeof ELEVATIONS)[number];
export type Motion = (typeof MOTIONS)[number];
export type ScaleRatio = (typeof SCALE_RATIOS)[number];
export type Tracking = (typeof TRACKINGS)[number];

export interface BrandSeeds {
  readonly canvas: Hex;
  readonly ink: Hex;
  readonly accent: Hex;
  readonly positive: Hex;
  readonly negative: Hex;
  readonly caution: Hex;
  readonly focus: Hex;
  /** Optional: a brand's own card, raised ground, line and button colour. Left out, they are worked out from the seeds. */
  readonly surface?: Hex;
  readonly raised?: Hex;
  readonly line?: Hex;
  readonly fill?: Hex;
}

/** A brand's own corners in px, for brands that do not sit on one of the three named settings. */
export interface RadiusPx {
  readonly control: number;
  readonly card: number;
}

export interface BrandDnaSpec {
  readonly id: string;
  readonly name: string;
  readonly polarity: Polarity;
  readonly seeds: BrandSeeds;
  readonly typography: { readonly display: string; readonly body: string; readonly mono: string; readonly displayWeight: number;
    readonly tracking: Tracking; readonly labelCase: "none" | "upper" };
  readonly typeScale: { readonly basePx: number; readonly ratio: ScaleRatio };
  readonly density: Density;
  readonly radius: RadiusPhysics | RadiusPx;
  readonly border: BorderStyle;
  readonly elevation: Elevation;
  readonly motion: Motion;
}

export const COLOR_TOKENS = [
  "canvas", "surface", "raised", "ink", "muted", "line", "line-strong", "accent", "on-accent", "accent-soft", "fill", "on-fill",
  "positive", "negative", "caution", "positive-soft", "negative-soft", "caution-soft", "focus", "scrim",
] as const;
export type ColorToken = (typeof COLOR_TOKENS)[number];

export interface DesignDna {
  readonly id: string;
  readonly name: string;
  readonly polarity: Polarity;
  readonly colors: Readonly<Record<ColorToken, Hex>>;
  readonly fonts: { readonly display: string; readonly body: string; readonly mono: string; readonly displayWeight: number; readonly tracking: string;
    readonly labelCase: "none" | "uppercase" };
  /** Type steps -1..5 as rem strings. */
  readonly type: readonly string[];
  readonly space: readonly string[];
  readonly control: string;
  readonly rowHeight: string;
  readonly gutter: string;
  readonly radius: { readonly control: string; readonly card: string; readonly inner: string; readonly chip: string };
  readonly borderWidth: string;
  readonly cardBorder: "line" | "line-strong" | "none";
  readonly shadow: { readonly card: string; readonly overlay: string };
  readonly motion: { readonly duration: string; readonly easing: string; readonly microHover: string;
    readonly tactilePress: string; readonly popoverEnter: string; readonly frequentAction: "0ms" };
  readonly apcaChecks: readonly { pair: string; lc: number; min: number; pass: boolean }[];
  readonly contrast: readonly ContrastCheck[];
}

const readEnum = <T extends string>(v: unknown, options: readonly T[], path: string): T => {
  const hit = options.find((o) => o === v);
  if (hit === undefined) throw new DnaError(`${path}: expected one of ${options.join("|")}, got ${String(v)}`);
  return hit;
};
const FONT_STACK = /^[A-Za-z0-9 ,"'-]{1,160}$/;
const readFont = (v: unknown, path: string): string => {
  if (typeof v !== "string" || !FONT_STACK.test(v)) throw new DnaError(`${path}: font stack must be plain names, commas and quotes`);
  return v;
};
const readIntIn = (v: unknown, lo: number, hi: number, path: string): number => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < lo || v > hi) throw new DnaError(`${path}: expected an integer in ${lo}..${hi}`);
  return v;
};

const OWN = ["surface", "raised", "line", "fill"] as const;
const readRadius = (v: unknown): RadiusPhysics | RadiusPx =>
  isRecord(v) ? { control: readIntIn(v["control"], 0, 999, "brand.radius.control"), card: readIntIn(v["card"], 0, 999, "brand.radius.card") } : readEnum(v,
    RADII, "brand.radius");

/** Validates untrusted brand.json into a BrandDnaSpec. Unknown values fail closed. */
export function parseBrandDna(v: unknown): BrandDnaSpec {
  if (!isRecord(v)) throw new DnaError("brand: expected an object");
  const id = v["id"], name = v["name"];
  if (!isSlug(id)) throw new DnaError("brand.id: expected a slug");
  if (typeof name !== "string" || !isSafeLabel(name)) throw new DnaError("brand.name: expected safe plain text");
  const seeds = v["seeds"], typo = v["typography"], scale = v["typeScale"];
  if (!isRecord(seeds) || !isRecord(typo) || !isRecord(scale)) throw new DnaError("brand: seeds, typography and typeScale are required objects");
  const accent = parseHex(seeds["accent"], "brand.seeds.accent");
  return {
    id,
    name,
    polarity: readEnum(v["polarity"], POLARITIES, "brand.polarity"),
    seeds: {
      canvas: parseHex(seeds["canvas"], "brand.seeds.canvas"),
      ink: parseHex(seeds["ink"], "brand.seeds.ink"),
      accent,
      positive: parseHex(seeds["positive"], "brand.seeds.positive"),
      negative: parseHex(seeds["negative"], "brand.seeds.negative"),
      caution: parseHex(seeds["caution"], "brand.seeds.caution"),
      focus: seeds["focus"] === undefined ? accent : parseHex(seeds["focus"], "brand.seeds.focus"),
      ...Object.fromEntries(OWN.flatMap((k) => (seeds[k] === undefined ? [] : [[k, parseHex(seeds[k], `brand.seeds.${k}`)]]))),
    },
    typography: {
      display: readFont(typo["display"], "brand.typography.display"),
      body: readFont(typo["body"], "brand.typography.body"),
      mono: readFont(typo["mono"], "brand.typography.mono"),
      displayWeight: readIntIn(typo["displayWeight"], 300, 900, "brand.typography.displayWeight"),
      tracking: readEnum(typo["tracking"], TRACKINGS, "brand.typography.tracking"),
      labelCase: readEnum(typo["labelCase"], ["none", "upper"] as const, "brand.typography.labelCase"),
    },
    typeScale: { basePx: readIntIn(scale["basePx"], 12, 20, "brand.typeScale.basePx"), ratio: readEnum(scale["ratio"], SCALE_RATIOS,
      "brand.typeScale.ratio") },
    density: readEnum(v["density"], DENSITIES, "brand.density"),
    radius: readRadius(v["radius"]),
    border: readEnum(v["border"], BORDERS, "brand.border"),
    elevation: readEnum(v["elevation"], ELEVATIONS, "brand.elevation"),
    motion: readEnum(v["motion"], MOTIONS, "brand.motion"),
  };
}

export const RATIO: Readonly<Record<ScaleRatio, readonly [number, number]>> = {
  "minor-third": [6, 5], "major-third": [5, 4], "perfect-fourth": [4, 3], golden: [1618, 1000],
};
const DENSITY: Readonly<Record<Density, { unit: number; control: number; row: number; gutter: number }>> = {
  compact: { unit: 4, control: 30, row: 34, gutter: 12 },
  comfortable: { unit: 4, control: 36, row: 44, gutter: 24 },
  balanced: { unit: 6, control: 40, row: 46, gutter: 20 },
  airy: { unit: 8, control: 48, row: 58, gutter: 32 },
};
const RADIUS: Readonly<Record<RadiusPhysics, { control: number; card: number; chip: number }>> = {
  sharp: { control: 0, card: 2, chip: 2 },
  soft: { control: 8, card: 14, chip: 999 },
  pill: { control: 999, card: 24, chip: 999 },
};
const MOTION: Readonly<Record<Motion, { duration: string; easing: string }>> = {
  snappy: { duration: "120ms", easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
  smooth: { duration: "260ms", easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
  still: { duration: "0ms", easing: "linear" },
};
const TRACK: Readonly<Record<Tracking, string>> = { tight: "-0.02em", normal: "0em", wide: "0.06em" };

/** Fixed-precision rem text: px / 16 to 4 decimals, trailing zeros trimmed. */
const rem = (px: number): string => `${Number((px / 16).toFixed(4))}rem`;

/** Nothing is set smaller than this, whatever the scale works out to. */
const MIN_PX = 12;

function typeSteps(basePx: number, ratio: ScaleRatio): string[] {
  const [num, den] = RATIO[ratio];
  const out: string[] = [];
  for (let step = -1; step <= 5; step++) {
    const px = step >= 0 ? basePx * (num / den) ** step : basePx * (den / num) ** -step;
    out.push(rem(Math.max(MIN_PX, Math.round(px * 100) / 100)));
  }
  return out;
}

/** Steps a blend until every listed background clears `min`; fails closed if even the far end does not. */
function solve(dnaId: string, token: string, from: Hex, to: Hex, startPermille: number, stepPermille: number, against: readonly Hex[], min: number): Hex {
  for (let p = startPermille; p >= 0 && p <= 1000; p += stepPermille) {
    const c = mixOklch(from, to, p);
    if (against.every((bg) => contrastRatio(c, bg) >= min)) return c;
  }
  const end = mixOklch(from, to, stepPermille < 0 ? 0 : 1000);
  throw new ContrastViolationError(dnaId, against.map((bg) => check(`${token}/${bg}`, end, bg, min)).filter((c) => !c.pass));
}

export function concentricRadius(card: number, padding: number): number {
  if (![card, padding].every((n) => Number.isFinite(n) && n >= 0)) throw new DnaError("Invalid radius or padding");
  return Math.max(0, card - padding);
}

/** Compiles a spec into a DesignDna. Throws ContrastViolationError when any text, UI or focus pair misses WCAG AA. */
export function compileDna(spec: BrandDnaSpec): DesignDna {
  const dark = spec.polarity === "dark";
  const { canvas, ink } = spec.seeds;
  const surface = spec.seeds.surface ?? mixOklch(canvas, ink, dark ? 55 : 30);
  const raised = spec.seeds.raised ?? mixOklch(canvas, ink, dark ? 105 : 60);
  const line = spec.seeds.line ?? mixOklch(canvas, ink, dark ? 170 : 130);
  const backgrounds = [canvas, surface, raised];
  const boundary = solve(spec.id, "line-strong", canvas, ink, 300, 20, backgrounds, AA_LARGE_OR_UI);
  const secondary = solve(spec.id, "muted", ink, canvas, 460, -20, backgrounds, AA_TEXT);
  const endpoint = parseHex(dark ? "#ffffff" : "#000000", "endpoint");
  const tune = (seed: Hex, target: number, also: readonly Hex[] = []): Hex => {
    for (let p = 0; p <= 1000; p += 10) {
      const candidate = mixOklch(seed, endpoint, p);
      if ([...backgrounds, ...also].every((bg) => Math.abs(apcaContrast(candidate, bg)) >= target)) return candidate;
    }
    return seed;
  };
  /** A status colour and the tint behind its chip, chosen together so the words read on the tint as well as on the page. */
  const status = (seed: Hex): { readonly words: Hex; readonly tint: Hex } => {
    for (let p = dark ? 200 : 130; p > 0; p -= 10) {
      const tint = mix(canvas, seed, p), words = tune(seed, 75, [tint]);
      if (Math.abs(apcaContrast(words, tint)) >= 75 && contrastRatio(words, tint) >= AA_TEXT) return { words, tint };
    }
    return { words: tune(seed, 75), tint: canvas };
  };
  /** A button's colour and its words: black or white, whichever changes the colour least before it reads. */
  const button = (seed: Hex): { readonly fill: Hex; readonly words: Hex } => {
    const white = "#ffffff" as Hex, black = "#000000" as Hex, from = toOklch(seed);
    let best = { fill: seed, words: bestOn(seed, [white, black]), moved: Infinity };
    for (const [words, step] of [[white, -5], [black, 5]] as const) {
      for (let p = 0; p <= 1000; p += 5) {
        const l = from.l + (p === 0 ? 0 : step * p) / 5000; // brightness only, so a strong colour stays strong
        if (l < 0 || l > 1) break;
        const fill = p === 0 ? seed : fromOklch({ ...from, l });
        if (contrastRatio(words, fill) < AA_TEXT || Math.abs(apcaContrast(words, fill)) < 75) continue;
        const to = toOklch(fill), moved = Math.abs(to.l - from.l) + Math.abs(to.c - from.c);
        if (moved < best.moved) best = { fill, words, moved };
        break;
      }
    }
    return best;
  };
  const primary = spec.seeds.fill === undefined ? null : button(spec.seeds.fill);
  const chips = { positive: status(spec.seeds.positive), negative: status(spec.seeds.negative), caution: status(spec.seeds.caution) };

  function verify(s: BrandSeeds, muted: Hex, lineStrong: Hex, final: boolean) {
    const onAccent = bestOn(s.accent, [s.canvas, s.ink, "#ffffff" as Hex, "#000000" as Hex]);
    const accentSoft = mixOklch(s.canvas, s.accent, dark ? 160 : 110);
    const fill = primary?.fill ?? s.accent, onFill = primary?.words ?? onAccent;

    const checks: ContrastCheck[] = [];
    const text = (fg: string, fgHex: Hex, bgs: readonly [string, Hex][], min: number): void => {
      for (const [bg, bgHex] of bgs) checks.push(check(`${fg}/${bg}`, fgHex, bgHex, min));
    };
    const panes: [string, Hex][] = [["canvas", s.canvas], ["surface", surface], ["raised", raised]];
    text("ink", s.ink, [...panes, ["accent-soft", accentSoft]], AA_TEXT);
    text("muted", muted, panes, AA_TEXT);
    text("accent", s.accent, [["canvas", s.canvas], ["surface", surface]], AA_TEXT);
    text("on-accent", onAccent, [["accent", s.accent]], AA_TEXT);
    text("positive", s.positive, [["canvas", s.canvas], ["surface", surface]], AA_TEXT);
    text("negative", s.negative, [["canvas", s.canvas], ["surface", surface]], AA_TEXT);
    text("caution", s.caution, [["canvas", s.canvas], ["surface", surface]], AA_TEXT);
    text("on-fill", onFill, [["fill", fill]], AA_TEXT);
    if (final) for (const k of ["positive", "negative", "caution"] as const) text(k, s[k], [[`${k}-soft`, chips[k].tint]], AA_TEXT);
    text("focus", s.focus, panes, AA_LARGE_OR_UI);
    text("line-strong", lineStrong, panes, AA_LARGE_OR_UI);
    assertContrast(spec.id, checks);
    return { checks, onAccent, accentSoft, fill, onFill };
  }

  // Never let perceptual tuning rescue a WCAG violation in the input, or introduce one in the output.
  verify(spec.seeds, secondary, boundary, false);
  const s = {
    canvas, ink, accent: tune(spec.seeds.accent, 75), positive: chips.positive.words,
    negative: chips.negative.words, caution: chips.caution.words, focus: tune(spec.seeds.focus, 45),
  };
  const muted = tune(secondary, 75), lineStrong = tune(boundary, 45);
  const { checks, onAccent, accentSoft, fill, onFill } = verify(s, muted, lineStrong, true);
  const scrim = dark ? ("#000000" as Hex) : mixOklch(ink, "#000000" as Hex, 500);

  const d = DENSITY[spec.density], r = typeof spec.radius === "string" ? RADIUS[spec.radius] : { ...spec.radius, chip: 999 };
  const px = (n: number): string => (n >= 999 ? "999px" : `${n}px`);
  const shadowRgb = dark ? "0 0 0" : rgbText(s.ink);
  const shadow = spec.elevation === "flat"
    ? { card: "none", overlay: `0 0 0 1px rgb(${shadowRgb} / 18%)` }
    : spec.elevation === "soft"
      ? { card: `0 1px 2px rgb(${shadowRgb} / 8%), 0 2px 8px rgb(${shadowRgb} / 6%)`, overlay: `0 12px 32px rgb(${shadowRgb} / 18%)` }
      : { card: `0 2px 4px rgb(${shadowRgb} / ${dark ? 40 : 10}%), 0 12px 28px rgb(${shadowRgb} / ${dark ? 45 : 14}%)`, overlay: `0 24px 64px rgb(${
        shadowRgb} / ${dark ? 60 : 28}%)` };

  return {
    id: spec.id,
    name: spec.name,
    polarity: spec.polarity,
    colors: {
      canvas: s.canvas, surface, raised, ink: s.ink, muted, line, "line-strong": lineStrong, accent: s.accent,
      "on-accent": onAccent, "accent-soft": accentSoft, fill, "on-fill": onFill,
      positive: s.positive, negative: s.negative, caution: s.caution, "positive-soft": chips.positive.tint, "negative-soft": chips.negative.tint,
        "caution-soft": chips.caution.tint, focus: s.focus, scrim,
    },
    fonts: {
      display: spec.typography.display, body: spec.typography.body, mono: spec.typography.mono,
      displayWeight: spec.typography.displayWeight, tracking: TRACK[spec.typography.tracking],
      labelCase: spec.typography.labelCase === "upper" ? "uppercase" : "none",
    },
    type: typeSteps(spec.typeScale.basePx, spec.typeScale.ratio),
    space: [1, 2, 3, 4, 6, 8].map((k) => px(k * d.unit)),
    control: px(d.control),
    rowHeight: px(d.row),
    gutter: px(d.gutter),
    radius: { control: px(r.control), card: px(r.card), inner: px(concentricRadius(r.card, d.unit * 4)), chip: px(r.chip) },
    borderWidth: spec.border === "none" ? "0px" : "1px",
    cardBorder: spec.border === "none" ? "none" : spec.border === "solid" ? "line-strong" : "line",
    shadow,
    motion: {
      ...MOTION[spec.motion],
      microHover: spec.motion === "still" ? "0ms" : "90ms cubic-bezier(0.2, 0, 0, 1)",
      tactilePress: spec.motion === "still" ? "0ms" : "80ms ease-out",
      popoverEnter: spec.motion === "still" ? "0ms" : "180ms cubic-bezier(0.16, 1, 0.3, 1)",
      frequentAction: "0ms",
    },
    apcaChecks: checks.map(({ pair, fg, bg, min }) => {
      const lc = apcaContrast(fg, bg), target = min === AA_TEXT ? 75 : 45;
      return { pair, lc, min: target, pass: Math.abs(lc) >= target };
    }),
    contrast: checks,
  };
}

function rgbText(hex: Hex): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255}`;
}
