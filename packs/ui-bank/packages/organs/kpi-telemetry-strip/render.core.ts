// kpi-telemetry-strip HTML: the figures side by side and one large chart under them, of whichever figure is chosen. Each figure
// says its change and its aim; a figure to look at says why (role="alert" only when there is one). The chart is plain SVG, and
// each period on it answers to the pointer without a script. Laid out after hyperblur's dashboard-analytics-compact (MIT).
import { formatBasisPoints, formatCell, showCell } from "../../contract/index.ts";
import type { FieldDef, Row } from "../../contract/index.ts";
import { attrs, esc } from "../shared.core.ts";
import type { OrganInput } from "../shared.core.ts";
import { chart, computeKpis, namedPeriods } from "./kpi.core.ts";
import type { Kpi } from "./kpi.core.ts";

const text = (f: FieldDef, v: bigint): string => formatCell(f, f.kind === "money_minor" ? v : Number(v));
/** A figure beside a line of the chart: money without its noughts. */
export const axisValue = (f: FieldDef, v: bigint): string => (f.kind === "money_minor" ? text(f, v).replace(/\.0+(?=\D|$)/, "") : text(f, v));
/** The periods as a chart names them: day and month, and the year only when the chart crosses one. */
export function dayLabels(date: FieldDef, rows: readonly Row[]): string[] {
  const one = new Set(rows.map((r) => String(r.values[date.key] ?? "").slice(0, 4))).size === 1;
  return rows.map((r) => (one ? showCell(date, r).replace(/ \d{4}$/, "") : showCell(date, r)));
}

const percent = (n: number): string => `${n / 100}%`;

function plot(k: Kpi, date: FieldDef): string {
  const c = chart(k.series, k.floor), last = c.points.at(-1);
  if (last === undefined) return `<p class="ui-state">Nothing measured yet.</p>`;
  const days = dayLabels(date, k.rows), day = (i: number): string => esc(days[i] ?? "");
  const line = (y: number, cls: string): string => `<line x1="0" x2="${c.width}" y1="${(y * c.height) / 10_000}" y2="${(y * c.height) / 10_000}" class="${
    cls}"/>`;
  return `<div class="ui-chart">
<div class="ui-chart-y" aria-hidden="true">\
${c.ticks.map((t) => `<span style="top:${percent(t.y)}">${esc(axisValue(k.field, t.value))}</span>`).join("")}</div>
<div class="ui-chart-plot"><svg class="ui-spark" viewBox="0 0 ${c.width} ${c.height}" preserveAspectRatio="none" role="img" \
aria-label="${esc(`${k.label} trend over ${k.series.length} periods`)}" focusable="false">${c.ticks.map((t) => line(t.y, "ui-spark-grid")).join("")}<path \
d="${c.area}" class="ui-spark-area"/>${c.floorY === null ? "" : line(c.floorY, "ui-spark-floor")}<path d="${c.line}" class="ui-spark-line"/></svg>
<ol class="ui-chart-points" aria-label="${esc(k.label)}" style="--n:${Math.max(1, c.points.length - 1)}">\
${c.points.map((p, i) =>
  `<li style="--x:${percent(p.x)};--y:${percent(p.y)}">` +
  `<span><strong class="ui-num">${esc(text(k.field, k.series[i] ?? 0n))}</strong> ${day(i)}</span></li>`
).join("")}</ol></div>
<div class="ui-chart-x" aria-hidden="true">\
${namedPeriods(c.points.length).map((i) => `<span style="left:${percent(c.points[i]?.x ?? 0)}">${day(i)}</span>`).join("")}</div>
</div>`;
}

export function renderKpiStrip(input: OrganInput): string {
  const id = input.screenId;
  const date = input.bind["date"];
  if (date === undefined) throw new TypeError("kpi-telemetry-strip needs a date binding");
  const kpis = computeKpis(input.rows, input.metrics, date.key);
  const anomalies = kpis.filter((k) => k.anomaly).length;
  const tiles = kpis.map((k, i) => {
    const deltaText = k.deltaBp === null ? "—" : formatBasisPoints(k.deltaBp, true);
    const tone = k.trend === "improving" ? "positive" : k.trend === "worsening" ? "negative" : "muted";
    return `<li><button type="button" class="ui-kpi" ${attrs({
      "data-kpi": k.key,
      "data-anomaly": k.anomaly ? "true" : "false",
      "data-floor-status": k.floorStatus,
      "data-testid": `${id}-kpi-${k.key}`,
      "aria-pressed": i === 0 ? "true" : "false",
      "aria-controls": `${id}-chart-${k.key}`,
    })}>
<span class="ui-kpi-label">${esc(k.label)}</span>
<span class="ui-kpi-value ui-num" data-measured="${k.measured === null ? "" : k.measured.toString()}">\
${k.measured === null ? "—" : esc(text(k.field, k.measured))}</span>
<span class="ui-row"><span class="ui-chip ui-chip--${tone} ui-chip--plain" data-delta-bp="${k.deltaBp === null ? "" : k.deltaBp.toString()}"><span \
aria-hidden="true">${k.deltaBp === null || k.deltaBp === 0n ? "■" : k.deltaBp > 0n ? "▲" : "▼"}</span> ${esc(deltaText)}</span>\
${k.floor === null ? "" : `<span class="ui-hint">${k.better === "higher" ? "aim for" : "keep under"} ${esc(axisValue(k.field, k.floor))}</span>`}</span>
${k.anomaly
  ? `<span class="ui-kpi-alert ui-tone-negative" data-alert>${
    k.floorStatus === "breach" ? (k.better === "higher" ? "Below the floor" : "Over the limit") : "An unusual swing"
  }</span>`
  : ""}
</button></li>`;
  }).join("");
  return `<section class="ui-card ui-kpis" ${attrs({
    "data-organ": "kpi-telemetry-strip", "data-testid": "organ-kpi-telemetry-strip", "aria-labelledby": `${id}-title`,
  })}>
<div class="ui-toolbar"><h2 id="${esc(id)}-title">${esc(input.entityLabel)}</h2>\
${anomalies > 0
  ? `<p class="ui-chip ui-chip--negative" role="alert" data-testid="${esc(id)}-anomalies">${anomalies} to look at</p>`
  : `<p class="ui-chip ui-chip--positive">All within range</p>`}</div>
<div class="ui-frame">
<ul class="ui-kpi-grid" role="list">${tiles}</ul>
${kpis.map((k, i) =>
  `<div class="ui-kpi-chart" ${attrs({ id: `${id}-chart-${k.key}`, "data-chart": k.key, hidden: i !== 0 })}>${plot(k, date)}</div>`
).join("\n")}
</div>
</section>`;
}

export const KPI_CSS = `.ui-kpis .ui-frame { margin-top: var(--ui-space-3); }
/* The figures share one row and fill it; the hairlines between them are the ground showing through. */
.ui-kpi-grid { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 1px; background: var(--ui-line); border-bottom: 1px solid \
var(--ui-line); }
.ui-kpi-grid > li { flex: 1 1 200px; display: grid; }
.ui-kpi { all: unset; box-sizing: border-box; display: grid; gap: var(--ui-space-1); align-content: start; padding: var(--ui-space-4); background: \
var(--ui-surface); cursor: pointer; transition: background-color var(--ui-micro-hover); }
.ui-kpi:hover { background: var(--ui-raised); }
.ui-kpi[aria-pressed="true"] { box-shadow: inset 0 -2px 0 var(--ui-accent); }
.ui-kpi:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: -2px; }
.ui-kpi-label { color: var(--ui-muted); }
.ui-kpi-value { font-size: var(--ui-step-3); font-weight: 600; letter-spacing: -0.02em; line-height: 1.2; }
.ui-kpi-alert { font-size: var(--ui-step-n1); font-weight: 500; }
.ui-kpi-chart { padding: var(--ui-space-5) var(--ui-space-5) var(--ui-space-4) var(--ui-space-4); }
.ui-chart { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: var(--ui-space-2) var(--ui-space-3); color: var(--ui-muted); font-size: \
var(--ui-step-n1); font-variant-numeric: tabular-nums; }
.ui-chart-y { display: grid; text-align: right; }
.ui-chart-y span { grid-area: 1 / 1; position: relative; height: 0; line-height: 0; white-space: nowrap; }
.ui-chart-plot { position: relative; height: clamp(200px, 42vh, 420px); }
.ui-chart-x { grid-column: 2; position: relative; height: 20px; }
.ui-chart-x span { position: absolute; transform: translateX(-50%); white-space: nowrap; }
.ui-chart-x span:first-child { transform: none; } .ui-chart-x span:last-child:not(:first-child) { transform: translateX(-100%); }
.ui-spark { display: block; width: 100%; height: 100%; overflow: visible; }
.ui-spark-line { fill: none; stroke: var(--ui-accent); stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; vector-effect: non-scaling-stroke; }
.ui-spark-area { fill: var(--ui-accent); opacity: 0.1; }
.ui-spark-grid { stroke: var(--ui-line); stroke-width: 1; vector-effect: non-scaling-stroke; }
.ui-spark-floor { stroke: var(--ui-line-strong); stroke-width: 1; stroke-dasharray: 4 4; vector-effect: non-scaling-stroke; }
/* Every period owns a slice of the plot. Point at it and it says its figure and its day. */
.ui-chart-points { list-style: none; margin: 0; padding: 0; position: absolute; inset: 0; }
.ui-chart-points li { position: absolute; inset: 0 auto 0 var(--x); width: calc(100% / var(--n)); transform: translateX(-50%); }
.ui-chart-points li::before { content: ""; position: absolute; inset: 0 auto 0 50%; width: 1px; background: var(--ui-line-strong); opacity: 0; }
.ui-chart-points li::after { content: ""; position: absolute; left: 50%; top: var(--y); width: 9px; height: 9px; margin: -4.5px; border-radius: 50%; \
background: var(--ui-accent); box-shadow: 0 0 0 3px var(--ui-surface); opacity: 0; }
.ui-chart-points li > span { position: absolute; left: 50%; top: var(--y); z-index: 1; padding: var(--ui-space-1) var(--ui-space-2); transform: \
translate(-50%, calc(-100% - 12px)); border-radius: min(var(--ui-radius-control), 8px); background: var(--ui-ink); color: var(--ui-canvas); white-space: \
nowrap; visibility: hidden; pointer-events: none; }
.ui-chart-points li:first-child > span { transform: translate(0, calc(-100% - 12px)); } .ui-chart-points li:last-child > span { transform: \
translate(-100%, calc(-100% - 12px)); }
.ui-chart-points li:hover::before, .ui-chart-points li:hover::after, .ui-chart-points:not(:hover) li:last-child::after { opacity: 1; }
.ui-chart-points li:hover > span { visibility: visible; }
@media (max-width: 640px) {
  .ui-kpi-grid > li { flex-basis: 40%; }
  .ui-kpi { padding: var(--ui-space-3); }
  .ui-kpi-value { font-size: var(--ui-step-2); }
  .ui-kpi-chart { padding: var(--ui-space-4) var(--ui-space-3) var(--ui-space-3); }
  .ui-chart-plot { height: 200px; }
}
`;
