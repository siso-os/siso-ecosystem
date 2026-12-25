// Inverse rendering from computed style samples. No markup, font assets or page text are needed.
import { isList, isRecord } from "../contract/index.ts";
import { compileDna, parseBrandDna, RATIO, SCALE_RATIOS } from "./brand.core.ts";
import type { BrandDnaSpec, DesignDna } from "./brand.core.ts";
import { ContrastViolationError, DnaError, mixOklch, parseHex, toOklch } from "./contrast.core.ts";
import type { Hex } from "./contrast.core.ts";
import { presetSpec } from "./presets.core.ts";

type Paint = { hex: Hex; weight: number };
export type Extraction = {
  brand: BrandDnaSpec;
  dna: DesignDna;
  ladder: { canvas: Hex; surface: Hex; ink: Hex; accent: Hex };
};

function color(value: unknown): Hex | null {
  if (value === undefined || value === "transparent") return null;
  if (typeof value !== "string") throw new DnaError("Expected a computed colour");
  if (value.startsWith("#")) return parseHex(value, "sample");
  const match = /^rgba?\(([^()]+)\)$/i.exec(value);
  const parts = match?.[1]?.trim().split(/[\s,/]+/).map(Number) ?? [];
  if ((parts.length !== 3 && parts.length !== 4) || parts.slice(0, 3).some((n) => !Number.isInteger(n) || n < 0 ||
    n > 255)) throw new DnaError("Expected sRGB channels");
  const alpha = parts[3] ?? 1;
  if (!(alpha >= 0 && alpha <= 1)) throw new DnaError("Invalid alpha");
  if (alpha < 1) return null; // A translucent layer alone cannot identify a paint.
  return parseHex("#" + parts.slice(0, 3).map((n) => n.toString(16).padStart(2, "0")).join(""), "sample");
}

function dimension(value: unknown): number | undefined {
  if (value === undefined || value === "normal" || value === "auto") return undefined;
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+(\.\d+)?px$/.test(value) ? Number.parseFloat(value) : NaN;
  if (!Number.isFinite(n) || n < 0 || n > 1e6) throw new DnaError("Expected a non-negative pixel measurement");
  return n;
}

function sample(raw: unknown) {
  if (!isRecord(raw)) throw new DnaError("Invalid style sample");
  const style = raw["style"] ?? raw["computedStyle"] ?? raw;
  if (!isRecord(style)) throw new DnaError("Expected computed styles");
  const tagRaw = raw["tag"] ?? raw["tagName"] ?? raw["role"];
  const tag = typeof tagRaw === "string" ? tagRaw.toLowerCase() : "";
  const height = dimension(raw["height"] ?? style["height"]);
  const duration = style["transitionDuration"];
  const durationStr = typeof duration === "string" ? duration : typeof duration === "number" ? String(duration) : "";
  const durations = duration === undefined ? [] : durationStr.split(",").map((v) => {
    const m = /^(\d*\.?\d+)(ms|s)$/.exec(v.trim());
    if (!m) throw new DnaError("Expected a CSS duration");
    return Number(m[1]) * (m[2] === "s" ? 1000 : 1);
  });
  const weight = dimension(raw["area"]) ?? (dimension(raw["width"]) ?? 1) * (height ?? 1);
  return {
    tag, height, weight, control: raw["interactive"] === true || /^(button|a|link|input|select|accent)$/.test(tag),
    bg: color(style["backgroundColor"]), fg: color(style["color"]),
    radius: dimension(style["borderRadius"]), size: dimension(style["fontSize"]),
    family: style["fontFamily"], bold: Number(style["fontWeight"]), durations,
    shadow: typeof style["boxShadow"] === "string" && style["boxShadow"] !== "none",
  };
}

const median = (values: (number | undefined)[], fallback: number): number => {
  const sorted = values.filter((n): n is number => n !== undefined).toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? fallback;
};

// Greedy, area-ordered clustering in cylindrical OKLCH. Cartesian distance handles hue wrap and greys.
function clusters(paints: Paint[]): Paint[] {
  const weights = new Map<Hex, number>();
  for (const { hex, weight } of paints) weights.set(hex, (weights.get(hex) ?? 0) + weight);
  const byWeight = (a: Paint, b: Paint): number => b.weight - a.weight || (a.hex < b.hex ? -1 : 1);
  const groups: Paint[] = [];
  for (const paint of [...weights].map(([hex, weight]) => ({ hex, weight })).toSorted(byWeight)) {
    const a = toOklch(paint.hex);
    const near = groups.find(({ hex }) => {
      const b = toOklch(hex);
      return (a.l - b.l) ** 2 + (a.c - b.c) ** 2 + 2 * a.c * b.c * (1 - Math.cos((a.h - b.h) * Math.PI / 180)) < 0.015 ** 2;
    });
    if (near) near.weight += paint.weight;
    else groups.push(paint);
  }
  return groups.toSorted(byWeight);
}

type Sample = ReturnType<typeof sample>;
function fitScale(samples: Sample[]): BrandDnaSpec["typeScale"] {
  const body = samples.filter((s) => /^(body|p|td|span|main)$/.test(s.tag));
  const basePx = Math.max(12, Math.min(20, Math.round(median(body.map((s) => s.size), median(samples.map((s) => s.size), 16)))));
  const sizes = [...new Set(samples.flatMap((s) => s.size && s.size > basePx ? [s.size] : []))].toSorted((a, b) => a - b);
  // Least squares on log sizes, with the body intercept fixed.
  const error = (ratio: keyof typeof RATIO): number => {
    const [num, den] = RATIO[ratio];
    return sizes.reduce((sum, size, i) => sum + (Math.log(size / basePx) - (i + 1) * Math.log(num / den)) ** 2, 0);
  };
  return { basePx, ratio: SCALE_RATIOS.reduce((a, b) => error(a) <= error(b) ? a : b) };
}

export function extractDna(input: unknown): Extraction {
  const raw = isRecord(input) ? input["samples"] : input;
  if (!isList(raw) || !raw.length || raw.length > 10000) throw new DnaError("Expected 1..10000 samples");
  const samples = raw.map(sample).filter((s) => s.weight > 0);
  const controls = samples.filter((s) => s.control);
  const planes = samples.filter((s) => !s.control);
  const palette = (items: Sample[], key: "fg" | "bg"): Paint[] =>
    clusters(items.flatMap((s) => s[key] ? [{ hex: s[key], weight: s.weight }] : []));
  const backgrounds = palette(planes, "bg");
  const body = planes.find((s) => s.tag === "body");
  const canvas = body?.bg ?? backgrounds[0]?.hex, ink = body?.fg ?? palette(planes, "fg")[0]?.hex;
  if (!canvas || !ink || canvas === ink) throw new DnaError("Distinct opaque canvas and ink required");
  const surface = backgrounds.find((p) => p.hex !== canvas)?.hex ?? canvas;
  const dark = toOklch(canvas).l < toOklch(ink).l;
  const base = presetSpec(dark ? "obsidian-studio" : "clinical-grid");
  const interactive = [...palette(controls, "bg"), ...palette(controls, "fg")];
  const candidates = interactive.length ? interactive : [...backgrounds, ...palette(planes, "fg")];
  const accent = candidates.filter((p) => p.hex !== ink && p.hex !== canvas && toOklch(p.hex).c > 0.025)
    .toSorted((a, b) => toOklch(b.hex).c - toOklch(a.hex).c)[0]?.hex ?? base.seeds.accent;
  const heading = samples.filter((s) => /^h[1-6]$/.test(s.tag)).toSorted((a, b) => (b.size ?? 0) - (a.size ?? 0))[0];
  const radius = median(samples.map((s) => s.radius).filter((n) => n !== 0), 0);
  const height = median(controls.map((s) => s.height), median(samples.filter((s) => s.tag === "tr").map((s) => s.height), 40));
  const duration = median(samples.flatMap((s) => s.durations).filter((ms) => ms > 0), 0);
  const typography = {
    ...base.typography, body: body?.family ?? planes.find((s) => s.family)?.family ?? base.typography.body,
    display: heading?.family ?? body?.family ?? base.typography.display,
    displayWeight: heading && Number.isFinite(heading.bold) ? heading.bold : base.typography.displayWeight,
  };
  // Keep measured paints in the report. Move weak foregrounds toward the contrast endpoint only as needed.
  const endpoint = parseHex(dark ? "#ffffff" : "#000000", "endpoint");
  const seeds = { ...base.seeds, canvas, ink, accent, focus: accent };
  const initial = { ...seeds };
  const typeScale = fitScale(samples);
  for (let p = 0; p <= 1000; p += 20) {
    const brand = parseBrandDna({
      ...base, id: "extracted", name: "Extracted", seeds, typography, typeScale,
      density: height < 36 ? "compact" : height > 44 ? "airy" : "balanced",
      radius: radius < 4 ? "sharp" : radius >= 20 ? "pill" : "soft",
      motion: !duration ? "still" : duration <= 180 ? "snappy" : "smooth",
      elevation: samples.some((s) => s.shadow) ? "soft" : "flat",
    });
    try {
      const dna = compileDna(brand);
      if (p < 1000 && dna.apcaChecks.some((check) => check.pair.startsWith("ink/") && !check.pass)) {
        seeds.ink = mixOklch(initial.ink, endpoint, p + 20);
        continue;
      }
      return { brand, dna, ladder: { canvas, surface, ink, accent } };
    } catch (error) {
      if (!(error instanceof ContrastViolationError) || p === 1000) throw error;
      for (const key of ["ink", "accent", "focus", "negative", "positive", "caution"] as const) {
        if (error.violations.some((v) => v.pair.startsWith(key + "/") || v.pair.startsWith("on-accent/") && key === "accent" ||
          /^(muted|line-strong)\//.test(v.pair) && key === "ink")) {
          seeds[key] = mixOklch(initial[key], endpoint, p + 20);
        }
      }
    }
  }
  throw new DnaError("No accessible palette");
}
