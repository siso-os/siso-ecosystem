// kpi-telemetry-strip core: series, floor-vs-measured, deltas in basis points, anomaly flags and integer SVG
// sparkline geometry. All arithmetic is bigint; the same rows always give the same strip.
import { deltaBasisPoints, toMinor } from "../../contract/index.ts";
import type { FieldDef, Row } from "../../contract/index.ts";
import type { MetricInput } from "../shared.core.ts";

export interface Kpi {
  readonly key: string;
  readonly label: string;
  readonly field: FieldDef;
  readonly series: readonly bigint[];
  /** The row each value of `series` came from, in the same order. */
  readonly rows: readonly Row[];
  readonly measured: bigint | null;
  readonly previous: bigint | null;
  readonly delta: bigint | null;
  readonly deltaBp: bigint | null;
  readonly floor: bigint | null;
  /** "meets" / "below" (the wrong side of the floor for this metric's direction) / "none". */
  readonly better: MetricInput["better"];
  readonly floorStatus: "meets" | "breach" | "none";
  readonly trend: "improving" | "worsening" | "flat";
  readonly anomaly: boolean;
}

const valueOf = (f: FieldDef, row: Row): bigint | null => {
  const v = row.values[f.key];
  if (v === null || v === undefined) return null;
  if (f.kind === "money_minor") return toMinor(v);
  if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
  throw new TypeError(`${f.key}: KPI metrics must be int or money_minor`);
};

const abs = (n: bigint): bigint => (n < 0n ? -n : n);

/** Computes each metric over rows ordered by `dateKey` (oldest first). */
export function computeKpis(rows: readonly Row[], metrics: readonly MetricInput[], dateKey: string): Kpi[] {
  const ordered = rows.map((row, i) => ({ row, i })).toSorted((a, b) => {
    const da = String(a.row.values[dateKey] ?? ""), db = String(b.row.values[dateKey] ?? "");
    return da === db ? a.i - b.i : da < db ? -1 : 1;
  }).map((x) => x.row);
  return metrics.map((m) => {
    const told = ordered.flatMap((row) => { const v = valueOf(m.field, row); return v === null ? [] : [{ row, v }]; });
    const series = told.map((t) => t.v);
    const measured = series.at(-1) ?? null;
    const previous = series.length >= 2 ? (series.at(-2) ?? null) : null;
    const delta = measured !== null && previous !== null ? measured - previous : null;
    const deltaBp = measured !== null && previous !== null ? deltaBasisPoints(previous, measured) : null;
    const floorStatus = m.floor === null || measured === null ? "none" : (m.better === "higher" ? measured >= m.floor : measured <= m.floor) ? "meets" :
      "breach";
    const good = delta === null || delta === 0n ? null : (delta > 0n) === (m.better === "higher");
    const trend = good === null ? "flat" : good ? "improving" : "worsening";
    const anomaly = floorStatus === "breach" || (deltaBp !== null && m.alertBp > 0n && abs(deltaBp) >= m.alertBp);
    return { key: m.field.key, label: m.label, field: m.field, series, rows: told.map((t) => t.row), measured, previous, delta, deltaBp, better: m.better,
      floor: m.floor, floorStatus, trend, anomaly };
  });
}

export interface Spark {
  readonly width: number;
  readonly height: number;
  readonly path: string;
  readonly last: { readonly x: number; readonly y: number } | null;
  readonly floorY: number | null;
}

/** Integer-coordinate polyline for an inline SVG sparkline. A flat or single-point series draws mid-height. */
export function sparkline(series: readonly bigint[], floor: bigint | null, width = 120, height = 32, pad = 3): Spark {
  if (series.length === 0) return { width, height, path: "", last: null, floorY: null };
  let lo = series[0] ?? 0n, hi = lo;
  for (const v of series) { if (v < lo) lo = v; if (v > hi) hi = v; }
  if (floor !== null) { if (floor < lo) lo = floor; if (floor > hi) hi = floor; }
  const spanX = BigInt(width - pad * 2), spanY = BigInt(height - pad * 2), range = hi - lo;
  const y = (v: bigint): number => (range === 0n ? Math.round(height / 2) : pad + Number(spanY - ((v - lo) * spanY + range / 2n) / range));
  const n = BigInt(Math.max(1, series.length - 1));
  const pts = series.map((v, i) => ({ x: series.length === 1 ? Math.round(width / 2) : pad + Number((BigInt(i) * spanX + n / 2n) / n), y: y(v) }));
  const path = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x} ${p.y}`).join(" ");
  return { width, height, path, last: pts.at(-1) ?? null, floorY: floor === null ? null : y(floor) };
}

export interface ChartPoint {
  /** Where it is, in hundredths of a percent of the plot. */
  readonly x: number;
  readonly y: number;
}

export interface Chart {
  readonly width: number;
  readonly height: number;
  /** A curve that passes through every point and never overshoots one. */
  readonly line: string;
  readonly area: string;
  readonly points: readonly ChartPoint[];
  readonly ticks: readonly { readonly value: bigint; readonly y: number }[];
  readonly floorY: number | null;
}

/** 1, 2 or 5 with noughts after it: the smallest that covers `range` in four steps. */
function tidyStep(range: bigint): bigint {
  const minimum = (range + 3n) / 4n;
  const decade = 10n ** BigInt(minimum.toString().length - 1);
  if (minimum <= decade) return decade;
  if (minimum <= 2n * decade) return 2n * decade;
  if (minimum <= 5n * decade) return 5n * decade;
  return 10n * decade;
}

/** The big chart of one metric: tidy lines behind it, every period on it. All positions come from whole numbers. */
export function chart(series: readonly bigint[], floor: bigint | null, width = 1000, height = 300): Chart {
  const all = floor === null ? series : [...series, floor], first = all[0];
  if (first === undefined || series.length === 0) return { width, height, line: "", area: "", points: [], ticks: [], floorY: null };
  let lo = first, hi = first;
  for (const v of all) { if (v < lo) lo = v; if (v > hi) hi = v; }
  const step = tidyStep(hi - lo), down = ((lo % step) + step) % step, up = ((hi % step) + step) % step;
  const from = lo - down, to = up === 0n && hi !== from ? hi : hi - up + step, span = to - from;
  const y = (v: bigint): number => Number(((to - v) * 10_000n) / span);
  const points = series.map((v, i) => ({ x: series.length === 1 ? 5_000 : Math.round((i * 10_000) / (series.length - 1)), y: y(v) }));
  const ticks: { value: bigint; y: number }[] = [];
  for (let v = from; v <= to; v += step) ticks.push({ value: v, y: y(v) });
  const px = (p: ChartPoint): { x: number; y: number } => ({ x: (p.x * width) / 10_000, y: (p.y * height) / 10_000 });
  const at = points.map(px), one = (n: number): string => String(Math.round(n * 10) / 10);
  const rise = at.slice(1).map((p, i) => { const q = at[i] ?? p; return (p.y - q.y) / (p.x - q.x); });
  // the slope at a point is flat where the line turns, so the curve never dips past a real value
  const slope = at.map((_, i) => {
    const a = rise[i - 1], b = rise[i];
    if (a === undefined || b === undefined) return a ?? b ?? 0;
    return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
  });
  let line = "";
  for (const [i, p] of at.entries()) {
    const q = at[i - 1];
    if (q === undefined) { line = `M${one(p.x)} ${one(p.y)}`; continue; }
    const third = (p.x - q.x) / 3;
    line += ` C${one(q.x + third)} ${one(q.y + third * (slope[i - 1] ?? 0))} ${one(p.x - third)} ${one(p.y - third * (slope[i] ?? 0))} ${one(p.x)} ${
      one(p.y)}`;
  }
  const start = at[0], end = at.at(-1);
  return { width, height, line, area: start === undefined || end === undefined ? "" : `${line} L${one(end.x)} ${height} L${one(start.x)} ${
    height} Z`, points, ticks, floorY: floor === null ? null : y(floor) };
}

/** Which periods get a name under the chart: the first, the last, and up to three between, evenly spaced when they can be. */
export function namedPeriods(count: number): number[] {
  if (count < 2) return count === 1 ? [0] : [];
  const k = [5, 4, 3].find((n) => (count - 1) % (n - 1) === 0) ?? Math.min(count, 5);
  return Array.from({ length: k }, (_, i) => Math.round((i * (count - 1)) / (k - 1)));
}
