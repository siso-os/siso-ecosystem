// entity-detail-drawer HTML: a list of records whose buttons open an accessible slide-over dialog.
// Each record's detail is server-rendered into a <template>; a host app clones it into the dialog. A record has a tile with its
// initials; its sheet is a list of facts, name on the left and value on the right. Laid out after hyperblur's modal-side-sheet (MIT).
import { actionBar, actionStates, attrs, cell, esc, initials, isFigure, show } from "../shared.core.ts";
import type { OrganInput } from "../shared.core.ts";
import { showCell } from "../../contract/index.ts";
import type { FieldDef, Row } from "../../contract/index.ts";
import { relatedRows } from "./drawer.core.ts";

/** The record's name first, then words, then figures at the right, where they line up. */
export const recordColumns = (columns: readonly FieldDef[]): { readonly title: FieldDef | undefined; readonly words: readonly FieldDef[];
  readonly figures: readonly FieldDef[] } => {
  const [title, ...rest] = columns;
  return { title, words: rest.filter((f) => !isFigure(f)), figures: rest.filter(isFigure) };
};

function detail(input: OrganInput, row: Row): string {
  const id = input.screenId;
  const tabs = [{ id: "fields", label: "Details" }, ...input.relations.map((r) => ({ id: r.id, label: r.label }))];
  const tabList = tabs.map((t, i) => `<button type="button" role="tab" ${attrs({ id: `${id}-${row.id}-tab-${
    t.id}`, "aria-selected": i === 0 ? "true" : "false", "aria-controls": `${id}-${row.id}-panel-${
      t.id}`, tabindex: i === 0 ? 0 : -1, "data-tab": t.id })}>${esc(t.label)}</button>`).join("");
  const groups = input.sections.map((sec) => `<section class="ui-field-group" aria-labelledby="${esc(`${id}-${row.id}-sec-${
    sec.id}`)}"><h3 id="${esc(`${id}-${row.id}-sec-${sec.id}`)}">${esc(sec.title)}</h3><dl>${sec.fields.map((f) =>
      `<div><dt>${esc(f.label)}</dt><dd class="${isFigure(f) ? "ui-num" : ""}">${cell(f, row)}</dd></div>`).join("")}</dl></section>`).join("");
  const panels = [
    `<div role="tabpanel" ${attrs({ id: `${id}-${row.id}-panel-fields`, "aria-labelledby": `${id}-${
      row.id}-tab-fields`, "data-panel": "fields" })}>${groups}</div>`,
    ...input.relations.map((rel) => {
      const rows = relatedRows(rel.rows, rel.via.key, row.id);
      const body = rows.length === 0
        ? `<p class="ui-state" data-state="empty">No ${esc(rel.label.toLowerCase())} yet.</p>`
        : `<table class="ui-table"><thead><tr>${rel.columns.map((f) =>
          `<th scope="col" class="${isFigure(f) ? "ui-cell-num" :
            ""}">${esc(f.label)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${rel.columns.map((f) => `<td class="${
              isFigure(f) ? "ui-num ui-cell-num" : ""}">${cell(f, r)}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
      return `<div role="tabpanel" hidden ${attrs({ id: `${id}-${row.id}-panel-${rel.id}`, "aria-labelledby": `${id}-${row.id}-tab-${
        rel.id}`, "data-panel": rel.id })}>${body}</div>`;
    }),
  ].join("");
  return `<template data-detail-for="${esc(row.id)}"><div class="ui-tabs" role="tablist" aria-label="Record sections">${tabList}</div>${panels}</template>`;
}

export function renderDrawer(input: OrganInput): string {
  const id = input.screenId;
  const { title, words, figures } = recordColumns(input.columns);
  const line = (row: Row): string => `<span class="ui-record-lead"><span class="ui-tile" aria-hidden="true">${title === undefined ? "" : esc(initials(
    showCell(title, row)))}</span><span class="ui-record-title">${title === undefined ? "" : show(title, row)}</span></span><span class="ui-record-words">${
      words.map((f) => `<span>${cell(f, row)}</span>`).join("")}</span>${figures.map((f) => `<span class="ui-num">${show(f, row)}</span>`).join("")}`;
  const list = input.rows.length === 0
    ? `<p class="ui-state" data-state="empty">No ${esc(input.entityLabel.toLowerCase())} yet.</p>`
    : `<div class="ui-frame"><div class="ui-record ui-record-head" aria-hidden="true"><span>${esc(title?.label ?? "")}</span><span class=
      "ui-record-words">${words.map((f) => `<span>${esc(f.label)}</span>`).join("")}</span>${figures.map((f) =>
        `<span class="ui-num">${esc(f.label)}</span>`).join("")}</div><ul class="ui-record-list" role="list">${input.rows.map((row) =>
          `<li><button type="button" class="ui-record" ${attrs({ "data-open": row.id, "data-testid": `${id}-open-${
            row.id}`, "aria-haspopup": "dialog", "aria-controls": `${id}-drawer` })}>${line(row)}</button></li>`).join("")}</ul></div>`;
  return `<section class="ui-card ui-drawer-organ" ${attrs({
    "data-organ": "entity-detail-drawer", "data-testid": "organ-entity-detail-drawer", "aria-labelledby": `${id}-title`,
  })}>
<h2 id="${esc(id)}-title">${esc(input.entityLabel)}</h2>
${list}
${input.rows.map((r) => detail(input, r)).join("\n")}
<div class="ui-scrim" data-scrim hidden></div>
<div class="ui-drawer" role="dialog" aria-modal="true" hidden \
${attrs({
  id: `${id}-drawer`,
  "aria-labelledby": `${id}-drawer-title`,
  "data-drawer": "true",
  "data-state": "closed",
  "data-testid": `${id}-drawer`,
  "data-title-field": title?.key ?? "",
})}>
<header class="ui-drawer-head"><span class="ui-record-lead"><span class="ui-tile" data-drawer-tile aria-hidden="true"></span><h2 \
id="${esc(id)}-drawer-title" data-drawer-title>${esc(input.entityLabel)}</h2></span><button type="button" class="ui-btn ui-btn--quiet" data-close \
aria-label="Close details">✕</button></header>
<div class="ui-drawer-body" data-drawer-body>
<p class="ui-state" data-state="loading" hidden role="status">Loading…</p>
<p class="ui-state" data-state="empty" hidden>This record is empty.</p>
<p class="ui-state ui-tone-negative" data-state="error" hidden role="alert">Could not load this record.</p>
<div data-drawer-content></div>
</div>
<footer class="ui-drawer-foot">${actionBar(actionStates(input.actions, input.grants), id)}</footer>
</div>
<div class="ui-live" role="status" aria-live="polite" data-live></div>
</section>`;
}

export const DRAWER_CSS = `.ui-record-list { list-style: none; margin: 0; padding: 0; display: grid; }
.ui-record { all: unset; box-sizing: border-box; width: 100%; display: grid; grid-template-columns: minmax(0, 1.6fr); grid-auto-flow: column; \
grid-auto-columns: minmax(0, 1fr); gap: var(--ui-space-3); align-items: center; min-height: calc(var(--ui-row) + 12px); padding: var(--ui-space-2) \
var(--ui-space-4); cursor: pointer; transition: background-color var(--ui-micro-hover); }
.ui-record-list > li { border-top: 1px solid var(--ui-line); }
.ui-record-lead { display: flex; align-items: center; gap: var(--ui-space-3); min-width: 0; }
.ui-record-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; font-weight: 500; }
.ui-record-words { display: contents; } .ui-record-words > span { color: var(--ui-muted); }
.ui-record-head { min-height: var(--ui-control); padding: 0 var(--ui-space-4); color: var(--ui-muted); font-size: var(--ui-step-n1); cursor: default; }
.ui-record > .ui-num { text-align: right; }
.ui-record:not(.ui-record-head):hover { background: var(--ui-raised); }
.ui-record:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: -2px; }
.ui-btn--quiet { width: var(--ui-control); padding: 0; border-color: transparent; background: transparent; color: var(--ui-muted); } .ui-btn--quiet:hover \
{ color: var(--ui-ink); }
.ui-scrim { position: fixed; inset: 0; background: var(--ui-scrim); opacity: 0.55; z-index: 40; }
.ui-drawer { position: fixed; top: 0; right: 0; bottom: 0; width: min(560px, 100vw); background: var(--ui-surface); color: var(--ui-ink); box-shadow: \
var(--ui-shadow-overlay); z-index: 50; display: grid; grid-template-rows: auto 1fr auto; animation: ui-slide var(--ui-duration) var(--ui-easing); }
@keyframes ui-slide { from { transform: translateX(24px); opacity: 0; } to { transform: none; opacity: 1; } }
.ui-drawer-head, .ui-drawer-foot { display: flex; align-items: center; justify-content: space-between; gap: var(--ui-space-2); padding: var(--ui-space-3) \
var(--ui-space-4); border-bottom: 1px solid var(--ui-line); }
.ui-drawer-foot { border-top: 1px solid var(--ui-line); border-bottom: 0; }
.ui-drawer-body { overflow-y: auto; padding: var(--ui-space-4); display: grid; gap: var(--ui-space-4); align-content: start; }
.ui-tabs { display: flex; gap: var(--ui-space-1); border-bottom: 1px solid var(--ui-line); margin-bottom: var(--ui-space-3); }
.ui-tabs [role="tab"] { all: unset; padding: var(--ui-space-2) var(--ui-space-3); cursor: pointer; border-bottom: 2px solid transparent; font-weight: 500;\
 color: var(--ui-muted); }
.ui-tabs [role="tab"][aria-selected="true"] { border-bottom-color: var(--ui-accent); color: var(--ui-ink); }
.ui-tabs [role="tab"]:focus-visible { outline: 3px solid var(--ui-focus); }
.ui-field-group { display: grid; gap: var(--ui-space-2); margin-bottom: var(--ui-space-4); }
.ui-field-group dl { display: grid; }
.ui-field-group dl > div { display: flex; align-items: baseline; justify-content: space-between; gap: var(--ui-space-4); padding: var(--ui-space-2) 0; \
border-top: 1px solid var(--ui-line); }
.ui-field-group dt { flex: none; color: var(--ui-muted); }
.ui-field-group dd { min-width: 0; font-weight: 500; text-align: right; overflow-wrap: anywhere; }
@media (max-width: 640px) {
  .ui-drawer { top: auto; width: 100vw; max-height: 88vh; border-radius: var(--ui-radius-card) var(--ui-radius-card) 0 0; }
  .ui-record { grid-template-columns: minmax(0, 1fr) auto; grid-auto-flow: row; gap: 2px var(--ui-space-3); padding: var(--ui-space-3) var(--ui-space-4); }
  .ui-record > .ui-num { grid-column: 2; } .ui-record > .ui-num:not(:last-child) { display: none; } /* the sheet has them, with their names */
  .ui-record-words { grid-area: 2 / 1 / 3 / 3; display: flex; flex-wrap: wrap; gap: 0 var(--ui-space-3); padding-left: calc(32px + var(--ui-space-3)); \
font-size: var(--ui-step-n1); }
  .ui-record-head { display: none; } .ui-record-list > li:first-child { border-top: 0; }
}
`;
