import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { defineField } from "../../packages/contract/index.ts";
import { axisValue, chart, computeKpis, dayLabels, namedPeriods, renderKpiStrip, sparkline } from "../../packages/organs/index.ts";
import type { MetricInput } from "../../packages/organs/index.ts";
import { USD, organInput, row } from "../../test-support/fixtures.ts";

const day = defineField("day", "date");
const revenue = defineField("revenue", "money_minor", { currency: USD });
const wait = defineField("wait", "int", { unit: "minutes" });
const noShow = defineField("noShow", "int", { unit: "bp" });
const ROWS = [
  row("r3", { day: "2026-12-03", revenue: 500000n, wait: 12, noShow: 600 }),
  row("r1", { day: "2026-12-01", revenue: 400000n, wait: 10, noShow: 500 }),
  row("r2", { day: "2026-12-02", revenue: 450000n, wait: 11, noShow: 550 }),
  row("r4", { day: "2026-12-04", revenue: 300000n, wait: 25, noShow: null }),
];
const METRICS: readonly MetricInput[] = [
  { field: revenue, label: "Revenue", floor: 350000n, better: "higher", alertBp: 3000n },
  { field: wait, label: "Wait", floor: 15n, better: "lower", alertBp: 0n },
  { field: noShow, label: "No-show", floor: null, better: "lower", alertBp: 0n },
];

describe("kpi-telemetry-strip: core", () => {
  it("rounds four-step tick intervals exactly across decades of arbitrary size", () => {
    for (const scale of [1n, 10n ** 120n]) {
      for (const [limit, next] of [[1n, 2n], [2n, 5n], [5n, 10n]] as const) {
        const span = 4n * limit * scale;
        assert.equal(chart([0n, span], null).ticks[1]?.value, limit * scale);
        assert.equal(chart([0n, span + 1n], null).ticks[1]?.value, next * scale);
      }
    }
  });
  const [rev, w, ns] = computeKpis(ROWS, METRICS, "day");
  it("orders by date and measures last vs previous with integer deltas", () => {
    assert.ok(rev !== undefined && w !== undefined && ns !== undefined);
    assert.deepEqual(rev.series, [400000n, 450000n, 500000n, 300000n]);
    assert.equal(rev.measured, 300000n);
    assert.equal(rev.delta, -200000n);
    assert.equal(rev.deltaBp, -4000n);
    assert.equal(rev.trend, "worsening");
  });
  it("floor-vs-measured respects direction; anomalies fire on breach or swing", () => {
    assert.ok(rev !== undefined && w !== undefined && ns !== undefined);
    assert.equal(rev.floorStatus, "breach");
    assert.equal(rev.anomaly, true);
    assert.equal(w.floorStatus, "breach", "lower is better: 25 > 15");
    assert.equal(w.trend, "worsening");
    assert.equal(ns.floorStatus, "none");
    assert.deepEqual(ns.series, [500n, 550n, 600n], "nulls are skipped");
    assert.equal(ns.trend, "worsening");
    assert.equal(ns.anomaly, false);
  });
  it("a healthy metric is not anomalous", () => {
    const [k] = computeKpis(ROWS.slice(0, 3), [{ field: revenue, label: "Revenue", floor: 100000n, better: "higher", alertBp: 5000n }], "day");
    assert.equal(k?.anomaly, false);
    assert.equal(k?.trend, "improving");
    assert.equal(k?.floorStatus, "meets");
  });
  it("rejects non-integer metric values", () => {
    assert.throws(() => computeKpis([row("x", { day: "2026-01-01", wait: 1.5 })], [{ field: wait, label: "w", floor: null, better: "lower", alertBp: 0n }],
      "day"), TypeError);
  });
});

describe("kpi-telemetry-strip: sparkline geometry", () => {
  it("uses integer coordinates spanning the box, floor included in the range", () => {
    const sp = sparkline([0n, 10n, 5n], null, 100, 20, 0);
    assert.equal(sp.path, "M0 20 L50 0 L100 10");
    assert.deepEqual(sp.last, { x: 100, y: 10 });
    const withFloor = sparkline([10n, 10n], 0n, 100, 20, 0);
    assert.equal(withFloor.floorY, 20);
    assert.match(withFloor.path, /^M0 0 L100 0$/);
  });
  it("handles flat, single and empty series", () => {
    assert.equal(sparkline([7n, 7n, 7n], null, 60, 20, 0).path, "M0 10 L30 10 L60 10");
    assert.equal(sparkline([7n], null, 60, 20, 0).path, "M30 10");
    assert.equal(sparkline([], null).path, "");
  });
  it("stays exact for values far beyond 2^53", () => {
    const big = 10n ** 30n;
    assert.equal(sparkline([big, big + 1n], null, 10, 10, 0).path, "M0 10 L10 0");
  });
});

describe("kpi-telemetry-strip: HTML", () => {
  it("renders tiles with SVG sparklines, delta badges and anomaly alerts", () => {
    const html = renderKpiStrip(organInput({ rows: ROWS, metrics: METRICS, bind: { date: day } }));
    assert.match(html, /data-organ="kpi-telemetry-strip"/);
    assert.match(html, /<svg class="ui-spark"[^>]*role="img"/);
    assert.match(html, /data-kpi="revenue" data-anomaly="true" data-floor-status="breach"/);
    assert.match(html, /\$3,000\.00/);
    assert.match(html, /-40\.00%/);
    assert.match(html, /25 min/);
    assert.match(html, /\b6%/);
    assert.match(html, /role="alert"[^>]*>2 to look at</);
    assert.match(html, /grid-template-columns: repeat\(auto-fit|ui-kpi-grid/);
  });
});

describe("kpi-telemetry-strip: the change", () => {
  it("points the arrow the way the figure moved, and lets colour say whether that is good", () => {
    const html = renderKpiStrip(organInput({ rows: ROWS, metrics: METRICS, bind: { date: day } }));
    assert.match(html, /ui-chip--negative[^>]*data-delta-bp="-4000"><span aria-hidden="true">▼/, "revenue fell, which is bad");
    assert.match(html, /ui-chip--negative[^>]*data-delta-bp="10833"><span aria-hidden="true">▲/, "the wait grew, which is bad");
  });
});

describe("kpi-telemetry-strip: the chart", () => {
  it("puts tidy lines behind the figures and every period on the plot", () => {
    const c = chart([84n, 86n, 112n], 90n);
    assert.deepEqual(c.ticks.map((t) => t.value), [80n, 90n, 100n, 110n, 120n]);
    assert.deepEqual(c.ticks.map((t) => t.y), [10_000, 7_500, 5_000, 2_500, 0], "highest at the top");
    assert.deepEqual(c.points.map((p) => p.x), [0, 5_000, 10_000]);
    assert.equal(c.floorY, 7_500);
  });
  it("holds a flat series, a single period, figures below nought and amounts past a double", () => {
    assert.ok(chart([5n, 5n], null).ticks.length >= 2, "a flat series still has a scale");
    assert.deepEqual(chart([7n], null).points.map((p) => p.x), [5_000]);
    assert.deepEqual(chart([-30n, 10n], null).ticks.map((t) => t.value), [-30n, -20n, -10n, 0n, 10n]);
    assert.equal(chart([9007199254740993n, 9007199254740995n], null).points.length, 2);
    assert.deepEqual(chart([], 5n), { width: 1000, height: 300, line: "", area: "", points: [], ticks: [], floorY: null });
  });
  it("never draws the curve past a real figure", () => {
    const c = chart([10n, 50n, 48n, 90n, 20n], null);
    const curve = c.line.slice(1).split(" C").flatMap((part) => part.split(" ").filter((_, i) => i % 2 === 1).map(Number));
    const real = c.points.map((p) => (p.y * c.height) / 10_000), lo = Math.min(...real), hi = Math.max(...real);
    assert.ok(curve.length === 13 && curve.every((y) => y >= lo - 0.1 && y <= hi + 0.1), c.line);
  });
  it("names the first and last period, evenly when it can, and the year only when it changes", () => {
    assert.deepEqual([0, 1, 2, 10, 9, 12].map(namedPeriods), [[], [0], [0, 1], [0, 3, 6, 9], [0, 2, 4, 6, 8], [0, 3, 6, 8, 11]]);
    assert.deepEqual(dayLabels(day, ROWS.slice(1, 3)), ["1 Dec", "2 Dec"]);
    assert.deepEqual(dayLabels(day, [row("a", { day: "2026-12-31" }), row("b", { day: "2027-01-01" })]), ["31 Dec 2026", "1 Jan 2027"]);
    assert.deepEqual([axisValue(revenue, 350000n), axisValue(revenue, 1250n), axisValue(wait, 15n)], ["$3,500", "$12.50", "15 min"]);
  });
  it("shows one chart, the first, and keeps the others ready", () => {
    const html = renderKpiStrip(organInput({ rows: ROWS, metrics: METRICS, bind: { date: day } }));
    assert.deepEqual([...html.matchAll(/data-chart="(\w+)"( hidden)?/g)].map((m) => [m[1], m[2] !== undefined]), [["revenue", false], ["wait", true],
      ["noShow", true]]);
    assert.equal([...html.matchAll(/aria-pressed="true"/g)].length, 1);
  });
});
