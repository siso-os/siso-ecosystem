// First-viewport attention proxy. Clean-room visual-importance physics (eye-tracking and visualization-importance
// studies agree on: area, local contrast, size, isolation and a top-left reading bias); no dataset ships here.
// A fixed 64x64 grid of integer attention weights is built from element geometry, then the hero heading and the
// primary CTA must sit fully above the fold and inside the top-quartile attention region (see topQuartileThreshold).
import type { Rect } from "./uicrit.core.ts";

export const GRID = 64;
/** An isolation gap beyond this many px earns no extra weight. */
const ISOLATION_PX = 48;

export type SalientKind = "heading" | "cta" | "text" | "media" | "control";
/** `lc` is |APCA Lc| of the element against its backdrop (0..108). `focus` marks the hero heading or primary CTA. */
export type SalientElement = Rect & { id: string; kind: SalientKind; fontPx: number; lc: number; focus: boolean };
export type FocusResult = { id: string; aboveFold: boolean; rank: number; pass: boolean };
export type Saliency = { grid: readonly number[]; threshold: number; focus: readonly FocusResult[]; checked: number; pass: boolean;
  failures: readonly string[] };

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const gapBetween = (a: Rect, b: Rect): number => {
  const dx = Math.max(a.left - b.right, b.left - a.right, 0), dy = Math.max(a.top - b.bottom, b.top - a.bottom, 0);
  return Math.hypot(dx, dy);
};

/** Importance of one element, 0..~1. Everything below the fold contributes nothing to first-viewport attention. */
export function importance(e: SalientElement, all: readonly SalientElement[], width: number, height: number): number {
  const visible = Math.max(0, Math.min(e.right, width) - Math.max(e.left, 0)) * Math.max(0, Math.min(e.bottom, height) - Math.max(e.top, 0));
  if (visible <= 0) return 0;
  const contrast = clamp(Math.abs(e.lc), 0, 108) / 108;
  const size = clamp(e.fontPx / 16, 0.5, 4) ** 0.5;
  let nearest = ISOLATION_PX;
  for (const o of all) if (o !== e && !(o.left <= e.left && o.right >= e.right && o.top <= e.top && o.bottom >= e.bottom)) nearest = Math.min(nearest,
    gapBetween(e, o));
  const isolation = 0.6 + 0.4 * (nearest / ISOLATION_PX);
  const cx = clamp(((e.left + e.right) / 2) / width, 0, 1), cy = clamp(((e.top + e.bottom) / 2) / height, 0, 1);
  const position = (1.25 - 0.5 * cy) * (1.1 - 0.2 * cx);
  return Math.sqrt(visible / (width * height)) * (0.25 + contrast) * size * isolation * position;
}

/** 64x64 grid of integer weights (x1e4), each element spread over its footprint then softened by a 3x3 box. */
export function attentionGrid(elements: readonly SalientElement[], width: number, height: number): number[] {
  if (!(width > 0 && height > 0)) throw new Error("Invalid viewport");
  const raw = new Float64Array(GRID * GRID);
  for (const e of elements) {
    const weight = importance(e, elements, width, height);
    if (weight <= 0) continue;
    const { x0, x1, y0, y1 } = cells(e, width, height);
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) raw[y * GRID + x] = (raw[y * GRID + x] ?? 0) + weight;
  }
  const out: number[] = [];
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      let sum = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= GRID || yy >= GRID) continue;
        sum += raw[yy * GRID + xx] ?? 0;
        n++;
      }
      out.push(Math.round(10000 * sum / n));
    }
  }
  return out;
}

function cells(r: Rect, width: number, height: number): { x0: number; x1: number; y0: number; y1: number } {
  return {
    x0: clamp(Math.floor(r.left * GRID / width), 0, GRID), x1: clamp(Math.ceil(r.right * GRID / width), 0, GRID),
    y0: clamp(Math.floor(r.top * GRID / height), 0, GRID), y1: clamp(Math.ceil(r.bottom * GRID / height), 0, GRID),
  };
}

/** Highest grid weight under an element's footprint. */
function peak(grid: readonly number[], r: Rect, width: number, height: number): number {
  const { x0, x1, y0, y1 } = cells(r, width, height);
  let best = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) best = Math.max(best, grid[y * GRID + x] ?? 0);
  return best;
}

/**
 * The top-quartile attention region is the set of cells at or above the weight of the k-th strongest first-viewport
 * element, where k = max(3, ceil(n / 4)): the hero heading, the CTA and the page's lead field must be able to share it.
 */
export function topQuartileThreshold(peaks: readonly number[]): number {
  const live = peaks.filter((v) => v > 0).toSorted((a, b) => b - a);
  return live[Math.max(3, Math.ceil(live.length / 4)) - 1] ?? live.at(-1) ?? 0;
}

export function verifySaliency(elements: readonly SalientElement[], width: number, height: number): Saliency {
  const grid = attentionGrid(elements, width, height);
  const peaks = elements.map((e) => peak(grid, e, width, height));
  const threshold = topQuartileThreshold(peaks);
  const failures: string[] = [];
  const focus = elements.flatMap((e, i): FocusResult[] => {
    if (!e.focus) return [];
    const aboveFold = e.top >= 0 && e.top < height && e.bottom <= height;
    const own = peaks[i] ?? 0;
    const rank = 1 + peaks.filter((v) => v > own).length;
    const pass = aboveFold && own > 0 && own >= threshold;
    if (!aboveFold) failures.push(`${e.id} sits below the fold`);
    else if (!pass) failures.push(`${e.id} ranks ${rank} of ${peaks.filter((v) => v > 0).length} for first-viewport attention;
      it must sit in the top quartile`);
    return [{ id: e.id, aboveFold, rank, pass }];
  });
  return { grid, threshold, focus, checked: focus.length, pass: failures.length === 0, failures };
}

/** Narrows the `salient` list returned by the in-page collector. */
export function readSalient(value: unknown): SalientElement[] {
  const bad = (): never => { throw new Error("SALIENT_INVALID"); };
  if (!Array.isArray(value)) return bad();
  const kinds: readonly SalientKind[] = ["heading", "cta", "text", "media", "control"];
  return value.map((v: unknown): SalientElement => {
    if (typeof v !== "object" || v === null) return bad();
    const o = Object.fromEntries(Object.entries(v));
    const n = (k: string): number => { const x = o[k]; return typeof x === "number" && Number.isFinite(x) ? x : bad(); };
    const id = o["id"], kind = o["kind"];
    const known = kinds.find((k) => k === kind);
    if (typeof id !== "string" || known === undefined || typeof o["focus"] !== "boolean") return bad();
    return { id, kind: known, focus: o["focus"], left: n("left"), top: n("top"), right: n("right"), bottom: n("bottom"), fontPx: n("fontPx"), lc: n("lc") };
  });
}
