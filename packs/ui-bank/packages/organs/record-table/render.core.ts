// record-table HTML: a real <table> grid with sortable headers, roving focus, edit affordances and a 390px card stack
// (headers become visible, wrapping sort chips at 390px so sorting stays reachable and focus stays visible). The status is
// a row of tabs with their counts, and money adds up along the foot. Laid out after reui's c-data-grid-34 and -24 (MIT).
import { formatMinor, minorDigits, plainCell, readCell, titleCase } from "../../contract/index.ts";
import { actionBar, actionStates, attrs, cell, esc, fieldDataAttrs, isFigure } from "../shared.core.ts";
import type { OrganInput } from "../shared.core.ts";
import { columnTotals, tabField } from "./table.core.ts";

export function renderRecordTable(input: OrganInput): string {
  const id = input.screenId;
  const editWrites = input.actions.filter((a) => a.kind === "write");
  const canEdit = actionStates(editWrites, input.grants).some((s) => s.enabled);
  const editable = canEdit ? input.editable : [];
  const head = input.columns.map((f) => `<th scope="col" ${attrs({ "aria-sort": "none", "data-key": f.key, "data-kind": f.kind,
    class: isFigure(f) ? "ui-cell-num" : null })}><button type="button" class="ui-th-btn" ${attrs({ "data-sort": f.key, "data-testid": `${id}-sort-${
      f.key}` })}>${esc(f.label)}<span class="ui-sort-ind" aria-hidden="true"></span></button></th>`).join("");
  const body = input.rows.map((row, r) => {
    const cells = input.columns.map((f, c) => {
      const v = readCell(f, row);
      const sortValue = v === null ? "" : typeof v === "bigint" ? v.toString() : String(v);
      const num = isFigure(f);
      return `<td ${attrs({
        ...fieldDataAttrs(f),
        "data-col": c,
        "data-sort-value": sortValue,
        "data-plain": plainCell(f, v),
        "data-editable": editable.includes(f.key) ? "true" : null,
        class: num ? "ui-num ui-cell-num" : null,
        tabindex: r === 0 && c === 0 ? 0 : -1,
      })}>${cell(f, row)}</td>`;
    }).join("");
    return `<tr ${attrs({ "data-row-id": row.id, "data-testid": `${id}-row-${row.id}` })}>${cells}</tr>`;
  }).join("");
  const tab = tabField(input.columns), count = input.rows.length;
  const filters = input.columns.filter((f) => f.kind === "enum").map((f) =>
    `<label class="ui-filter${f === tab ? " ui-filter--tabbed" :
      ""}">${esc(f.label)}<select class="ui-select" ${attrs({
        "data-filter": f.key, "data-testid": `${id}-filter-${f.key}`,
      })}><option value="">All</option>${f.values.map((v) =>
        `<option value="${esc(v)}">${esc(titleCase(v))}</option>`
      ).join("")}</select></label>`).join("");
  const tabs = tab === null ? "" : `<div class="ui-seg ui-table-tabs" role="group" aria-label="${esc(
    tab.label)}">${["", ...tab.values].map((v) =>
      `<button type="button" class="ui-pill" ${attrs({
        "data-tab-of": tab.key, "data-tab-value": v, "aria-pressed": v === "" ? "true" : "false",
      })}>${v === "" ? "All" : esc(titleCase(v))} <span class="ui-num ui-hint">${
        v === "" ? count : input.rows.filter((r) => r.values[tab.key] === v).length
      }</span></button>`
    ).join("")}</div>`;
  const totals = columnTotals(input.columns, input.rows), firstTotal = Math.max(1, totals.findIndex((t) =>
    t !== null) === -1 ? input.columns.length : totals.findIndex((t) => t !== null));
  const foot = count === 0 ? "" :
    `<tfoot><tr><td colspan="${firstTotal}"><span class="ui-num" data-shown-count>${count}</span> ` +
    `<span data-shown-word>${count === 1 ? "row" : "rows"}</span></td>${input.columns.slice(firstTotal).map((f, i) => {
    const t = totals[firstTotal + i] ?? null;
    return t === null || f.currency === null ? "<td></td>" : `<td class="ui-num ui-cell-num" data-label="${esc(f.label)}" \
${attrs({ "data-total-of": f.key, "data-minor": t.toString(), "data-digits": minorDigits(f.currency) })}>${esc(formatMinor(t, f.currency))}</td>`;
  }).join("")}</tr></tfoot>`;
  return `<section class="ui-card ui-table-organ" ${attrs({
    "data-organ": "record-table", "data-testid": `organ-record-table`, "aria-labelledby": `${id}-title`,
  })}>
<div class="ui-toolbar">
<h2 id="${esc(id)}-title">${esc(input.entityLabel)}</h2>
<div class="ui-row">
${tabs}
<label class="ui-label ui-search"><span class="ui-sr">Search ${esc(input.entityLabel)}</span><input type="search" class="ui-input" placeholder="Search" \
${attrs({ "data-search": "true", "data-testid": `${id}-search`, "aria-controls": `${id}-grid` })}></label>
${filters}
<button type="button" class="ui-btn ui-push" ${attrs({ "data-export": "csv", "data-filename": `${id}.csv`, "data-testid": `${id}-export` })}>Export \
CSV</button>
</div>
</div>
${actionBar(actionStates(input.actions.filter((a) => a.kind === "read"), input.grants), id)}
<div class="ui-frame">
<div class="ui-table-wrap">
<table class="ui-table" role="grid" ${attrs({
  id: `${id}-grid`,
  "aria-labelledby": `${id}-title`,
  "aria-describedby": `${id}-keys`,
  "aria-rowcount": input.rows.length,
  "data-entity": input.entityLabel,
})}>
<thead><tr>${head}</tr></thead>
<tbody>${body}</tbody>
${foot}
</table>
</div>
<p class="ui-state" data-empty hidden>No ${esc(input.entityLabel.toLowerCase())} match this search.</p>
</div>
<p class="ui-sr" id="${esc(id)}-keys">Arrow keys move between cells. \
${editable.length > 0 ? "Enter edits a highlighted cell; Enter saves, Escape cancels. " : ""}Shift-click a header to sort by more than one column.</p>
<div class="ui-live" role="status" aria-live="polite" data-live data-testid="${esc(id)}-live"></div>
<ol class="ui-outbox" data-outbox aria-label="Pending saves"></ol>
</section>`;
}

export const RECORD_TABLE_CSS = `.ui-table-organ .ui-table th { position: sticky; top: 0; z-index: 1; padding: 0; }
.ui-table th { overflow-wrap: normal; white-space: normal; vertical-align: bottom; }
.ui-th-btn { all: unset; box-sizing: border-box; display: flex; gap: var(--ui-space-1); align-items: center; width: 100%; min-height: var(--ui-control); \
padding: 0 var(--ui-space-3); cursor: pointer; }
.ui-th-btn:hover { color: var(--ui-ink); }
.ui-cell-num .ui-th-btn { justify-content: flex-end; }
.ui-th-btn:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: -2px; }
th[aria-sort="ascending"] .ui-sort-ind::after { content: "▲"; } th[aria-sort="descending"] .ui-sort-ind::after { content: "▼"; }
.ui-sort-ind { color: var(--ui-accent); font-size: 0.7em; }
.ui-table td:focus { outline: 2px solid var(--ui-focus); outline-offset: -2px; }
.ui-table td[data-editable="true"] { cursor: text; }
.ui-table td[data-editable="true"]:hover { box-shadow: inset 0 0 0 1px var(--ui-line-strong); }
.ui-table td .ui-input { min-height: calc(var(--ui-row) - 8px); }
.ui-table tr.ui-saved td { background: var(--ui-positive-soft); }
.ui-search { flex: 1 1 200px; max-width: 280px; }
.ui-table-organ .ui-frame .ui-table th { padding: 0; }
.ui-table-organ .ui-frame th:first-child .ui-th-btn { padding-left: var(--ui-space-4); } .ui-table-organ .ui-frame th:last-child .ui-th-btn { \
padding-right: var(--ui-space-4); }
.ui-table-organ > .ui-frame { margin-top: var(--ui-space-3); }
.ui-table-tabs .ui-pill { gap: 6px; padding: 0 var(--ui-space-2); }
.ui-table-tabs .ui-pill:hover { background: transparent; }
.ui-table-tabs .ui-pill[aria-pressed="true"] { background: var(--ui-canvas); }
.ui-filter--tabbed { display: none; }
.ui-table tfoot td { border-top: 1px solid var(--ui-line); border-bottom: 0; color: var(--ui-muted); font-weight: 400; }
.ui-table tfoot td.ui-num { color: var(--ui-ink); font-weight: 600; }
.ui-outbox { margin: 0; padding-left: var(--ui-space-4); color: var(--ui-muted); font-size: var(--ui-step-n1); }
@media (max-width: 820px) {
  .ui-table-tabs { display: none; } .ui-filter--tabbed { display: inline-flex; }
  .ui-table-organ .ui-frame { padding: var(--ui-space-2) var(--ui-space-4) 0; }
  .ui-table-organ .ui-frame .ui-table :is(th, td) { padding: 0; } .ui-table-organ .ui-frame .ui-table th .ui-th-btn { padding: 0 var(--ui-space-2); }
  .ui-table tfoot { display: block; } .ui-table tfoot tr { display: grid; padding: var(--ui-space-2) 0; border-top: 1px solid var(--ui-line); } .ui-table \
tfoot td { border: 0; } .ui-table tfoot td:empty { display: none; }
  .ui-table tfoot td:first-child { font-size: var(--ui-step-0); font-weight: 400; }
  .ui-table, .ui-table thead, .ui-table tbody, .ui-table tbody tr, .ui-table td { display: block; width: 100%; }
  .ui-table thead tr { display: flex; flex-wrap: wrap; align-items: center; margin-bottom: var(--ui-space-2); color: var(--ui-muted); }
  .ui-table thead tr::before { content: "Sort by"; padding-right: var(--ui-space-1); font-size: var(--ui-step-n1); }
  .ui-table th { position: static; display: block; height: auto; border: 0; white-space: normal; }
  .ui-th-btn { width: auto; padding: 0 var(--ui-space-2); text-decoration: underline; text-decoration-color: var(--ui-line-strong); \
text-underline-offset: 4px; }
  .ui-table tbody tr { border-top: 1px solid var(--ui-line); padding: var(--ui-space-2) 0; }
  .ui-table td { display: flex; max-width: none; justify-content: space-between; gap: var(--ui-space-3); height: auto; min-height: 32px; align-items: \
center; border-bottom: 0; padding: 0; }
  .ui-table td:first-child { font-size: var(--ui-step-1); font-weight: 600; }
  .ui-table td.ui-cell-num { text-align: right; }
  .ui-table td::before { content: attr(data-label); font-size: var(--ui-step-n1); color: var(--ui-muted); font-weight: 400; }
  .ui-table td:first-child::before { content: none; }
  .ui-table tbody tr:hover td { background: transparent; }
  .ui-search { flex-basis: 100%; max-width: none; }
}
`;
