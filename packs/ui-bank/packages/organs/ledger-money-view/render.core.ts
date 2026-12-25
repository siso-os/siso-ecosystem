// ledger-money-view HTML: summary strip, status pills, entries with sealed-receipt badges, the reconciliation delta, and beside
// them what came in and went out in each period, drawn as two bars. Laid out after hyperblur's transaction-list and orders-dashboard (MIT). Every amount
// carries its exact minor units in data-minor, so a host never re-parses formatted text.
import { formatMinor, formatPeriod, minorDigits, titleCase } from "../../contract/index.ts";
import type { MinorUnits } from "../../contract/index.ts";
import { actionBar, actionStates, attrs, cell, esc, show } from "../shared.core.ts";
import type { OrganInput } from "../shared.core.ts";
import { amountOf, barsOf, createLedger, currencyOf, isSealed, reconcile, rollup, statusCounts, totals, visibleEntries } from "./ledger.core.ts";
import type { LedgerBinding, LedgerState } from "./ledger.core.ts";

const LOCK = `<svg class="ui-i" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 ` +
  `11V7a4 4 0 0 1 8 0v4"/></svg>`;

export function ledgerBinding(input: OrganInput): LedgerBinding {
  const amount = input.bind["amount"], status = input.bind["status"], date = input.bind["date"];
  if (amount === undefined || status === undefined || date === undefined) throw new TypeError("ledger needs amount, status and date bindings");
  return { amount, status, date, txn: input.bind["txn"] ?? null, receipt: input.bind["receipt"] ?? null };
}

/** Money in is marked; money out is ordinary, so it stays in ink. */
const entryTone = (m: bigint): string => (m > 0n ? "ui-tone-positive" : "");
const tone = (m: bigint): string => (m > 0n ? "positive" : m < 0n ? "negative" : "muted");

export function renderLedger(input: OrganInput): string {
  const id = input.screenId;
  const s: LedgerState = createLedger(ledgerBinding(input), input.rows);
  const cur = currencyOf(s);
  const money = (m: MinorUnits, extra = ""): string => `<span class="ui-num ${extra}" data-minor="${m.toString()}">${esc(formatMinor(m, cur))}</span>`;
  const t = totals(s);
  const rec = reconcile(s);
  const strip = `<dl class="ui-ledger-strip" data-strip>
<div><dt>Inflow</dt><dd data-total="inflow">${money(t.inflow)}</dd></div>
<div><dt>Outflow</dt><dd data-total="outflow">${money(t.outflow)}</dd></div>
<div><dt>Net</dt><dd data-total="net">${money(t.net, `ui-tone-${tone(t.net)}`)}</dd></div>
<div><dt>Entries</dt><dd data-total="count"><span class="ui-num">${t.count}</span></dd></div>
</dl>`;
  const pills = statusCounts(s).map(({ status, count }) => `<button type="button" class="ui-pill" ${attrs({ "aria-pressed": "false",
    "data-status-pill": status, "data-testid": `${id}-status-${status}` })}>${esc(titleCase(status))} <span class="ui-num">${
      count}</span></button>`).join("");
  const periods = (["day", "month", "year"] as const).map((p) => `<button type="button" class="ui-pill" ${attrs({
    "aria-pressed": p === s.period ? "true" : "false", "data-period": p })}>${titleCase(p)}</button>`).join("");
  const rolled = rollup(s), bars = barsOf(rolled);
  const rollRows = rolled.map((r, i) => `<tr><th scope="row">${esc(formatPeriod(r.period))}</th><td data-label="In" style="--bar:${bars[i]?.in ?? 0}%">${
    money(r.inflow)}</td><td data-label="Out" style="--bar:${bars[i]?.out ?? 0}%">${money(r.outflow)}</td><td>${money(r.net,
      `ui-tone-${tone(r.net)}`)}</td><td class="ui-num">${r.count}</td></tr>`).join("");
  const cols = input.columns;
  // on a phone an entry is what it was for and how much, then who and how it stands, then when; `data-part` says which is which
  const words = cols.filter((f) => ![s.bind.amount.key, s.bind.status.key, s.bind.date.key, s.bind.receipt?.key, s.bind.txn?.key].includes(f.key));
  const part = (key: string): string | null => (key === s.bind.date.key ? "date" : words[0]?.key === key ? "what" : words[1]?.key === key ? "who" : null);
  const entries = visibleEntries(s).map((r) => {
    const a = amountOf(s, r);
    const sealed = isSealed(s, r);
    const receiptKey = s.bind.receipt?.key ?? "";
    const cells = cols.map((f) => {
      if (f.key === s.bind.amount.key) return `<td data-label="${esc(f.label)}" data-part="amount" class="ui-cell-num">${money(a, entryTone(a))}</td>`;
      if (f.key === s.bind.status.key) return `<td data-label="${esc(f.label)}" data-part="status">${cell(f, r)}</td>`;
      if (f.key === receiptKey) return `<td data-label="${esc(f.label)}" data-part="receipt">${sealed ? `<span class="ui-sealed" data-testid="${
        esc(id)}-sealed-${esc(r.id)}" title="Sealed:
          this receipt cannot be changed">${LOCK}${show(f, r)}</span>` : `<span class="ui-tone-muted">Not sealed</span>`}</td>`;
      return `<td ${attrs({ "data-label": f.label, "data-part": part(f.key) })}>${show(f, r)}</td>`;
    }).join("");
    return `<tr ${attrs({ "data-row-id": r.id, "data-status": String(r.values[s.bind.status.key] ?? ""),
      "data-date": String(r.values[s.bind.date.key] ?? ""), "data-minor": a.toString(), "data-sealed": sealed ? "true" : null,
        "data-testid": `${id}-entry-${r.id}` })}>${cells}</tr>`;
  }).join("");
  const recon = s.bind.txn === null
    ? ""
    : `<div class="ui-recon ui-recon--${rec.balanced ? "positive" : "negative"}" role="status" ` +
      `data-recon data-balanced="${rec.balanced ? "true" : "false"}" data-testid="${esc(id)}-recon">
<strong>${rec.balanced ? "Balanced" : "Out of balance"}</strong>\
${rec.balanced ? "" : ` by ${money(rec.delta)}`}${
  rec.unbalanced.length > 0
    ? `<span class="ui-recon-from">From ${rec.unbalanced.map((u) => `${esc(u.txn)} (${esc(formatMinor(u.delta, cur))})`).join(", ")}</span>`
    : ""
}
</div>`;
  return `<section class="ui-card ui-ledger" ${attrs({
    "data-organ": "ledger-money-view",
    "data-testid": "organ-ledger-money-view",
    "data-currency": cur,
    "data-digits": minorDigits(cur),
    "aria-labelledby": `${id}-title`,
  })}>
<h2 id="${esc(id)}-title">${esc(input.entityLabel)}</h2>
${strip}
${recon}
<div class="ui-ledger-grid">
<div class="ui-ledger-main"><div class="ui-band"><h3>Entries</h3><div class="ui-row"><div class="ui-row" role="group" aria-label="Filter by status">\
<button type="button" class="ui-pill" aria-pressed="true" data-status-clear>All</button>${pills}</div>\
${actionBar(actionStates(input.actions, input.grants), id)}</div></div>
<div class="ui-frame"><div class="ui-table-wrap"><table class="ui-table ui-entries" data-entries><caption class="ui-sr">Entries</caption><thead><tr>\
${cols.map((f) => `<th scope="col"${f.key === s.bind.amount.key ? ` class="ui-cell-num"` : ""}>${esc(f.label)}</th>`).join("")}</tr></thead><tbody>\
${entries}</tbody></table></div></div></div>
<div class="ui-ledger-side"><div class="ui-band"><h3>By period</h3><div class="ui-seg" role="group" aria-label="Rollup period">${periods}</div></div>
<div class="ui-frame"><table class="ui-table ui-rollup" data-rollup><caption class="ui-sr">By period</caption><thead><tr><th scope="col">Period</th><th \
scope="col">In</th><th scope="col">Out</th><th scope="col">Net</th><th scope="col">Entries</th></tr></thead><tbody>${rollRows}</tbody></table></div></div>
</div>
<div class="ui-live" role="status" aria-live="polite" data-live></div>
</section>`;
}

export const LEDGER_CSS = `.ui-ledger-strip { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); \
margin: var(--ui-space-4) 0; border: 1px solid var(--ui-line); border-radius: var(--ui-radius-card); overflow: hidden; }
.ui-ledger-strip > div { padding: var(--ui-space-3) var(--ui-space-4); border-left: 1px solid var(--ui-line); margin-left: -1px; }
.ui-ledger-strip dt { font-size: var(--ui-step-n1); color: var(--ui-muted); }
.ui-ledger-strip dd { font-size: var(--ui-step-2); font-weight: 600; letter-spacing: -0.01em; overflow-wrap: anywhere; }
.ui-ledger-strip dd .ui-num { white-space: normal; }
.ui-recon { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--ui-space-1); padding: var(--ui-space-2) var(--ui-space-3); border-radius: \
min(var(--ui-radius-control), 12px); margin-bottom: var(--ui-space-4); }
.ui-recon--positive { background: var(--ui-positive-soft); color: var(--ui-positive); }
.ui-recon--negative { background: var(--ui-negative-soft); color: var(--ui-negative); }
.ui-recon-from { margin-left: auto; }
.ui-ledger-strip { background: var(--ui-surface); }
.ui-ledger-grid { display: flex; flex-wrap: wrap; gap: var(--ui-space-6) var(--ui-space-5); margin-top: var(--ui-space-5); align-items: flex-start; }
.ui-ledger-grid > * { min-width: 0; } .ui-ledger-main { flex: 999 1 max-content; } .ui-ledger-side { flex: 1 1 320px; }
.ui-ledger .ui-table th.ui-cell-num, .ui-ledger td.ui-cell-num { text-align: right; }
/* A period is a line of its own: its name and what was left, then in and out as two bars to one scale. */
.ui-rollup, .ui-rollup tbody { display: block; }
.ui-rollup thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
.ui-rollup tbody tr { display: grid; grid-template-columns: 1fr 1fr; gap: var(--ui-space-2) var(--ui-space-4); padding: var(--ui-space-3) \
var(--ui-space-4); }
.ui-rollup tbody tr + tr { border-top: 1px solid var(--ui-line); }
.ui-ledger .ui-table.ui-rollup tbody tr :is(th, td):nth-child(n) { display: block; height: auto; max-width: none; padding: 0; border: 0; background: \
transparent; color: var(--ui-ink); font-size: var(--ui-step-0); font-weight: 500; text-align: left; }
.ui-ledger .ui-rollup tr:hover td { background: transparent; }
.ui-ledger .ui-table.ui-rollup tbody tr td:nth-of-type(3) { grid-area: 1 / 2; text-align: right; }
.ui-ledger .ui-table.ui-rollup tbody tr td:nth-of-type(4) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
.ui-ledger .ui-table.ui-rollup tbody tr td[data-label]:nth-child(n) { grid-row: 2; display: grid; font-size: var(--ui-step-n1); font-weight: 400; }
.ui-ledger .ui-rollup td[data-label]::before { content: attr(data-label); color: var(--ui-muted); }
.ui-rollup td[data-label]::after { content: ""; width: var(--bar); min-width: 2px; height: 6px; margin-top: var(--ui-space-1); border-radius: 3px; \
background: var(--ui-positive); }
.ui-rollup td[data-label="Out"]::after { background: var(--ui-line-strong); }
.ui-sealed { display: inline-flex; align-items: center; gap: var(--ui-space-1); color: var(--ui-muted); white-space: nowrap; }
@media (max-width: 640px) {
  .ui-ledger-strip { grid-template-columns: 1fr 1fr; }
  .ui-ledger-strip > div { margin-top: -1px; border-top: 1px solid var(--ui-line); padding: var(--ui-space-3); }
  .ui-ledger-strip dd { font-size: var(--ui-step-1); }
  .ui-recon-from { margin-left: 0; flex-basis: 100%; }
  .ui-entries thead { display: block; position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .ui-entries, .ui-entries tbody { display: block; width: 100%; }
  .ui-entries tbody tr { display: grid; grid-template-columns: minmax(0, 1fr) auto; grid-auto-flow: dense; gap: 2px var(--ui-space-3); align-items: \
center; padding: var(--ui-space-3) var(--ui-space-4); }
  .ui-entries tbody tr + tr { border-top: 1px solid var(--ui-line); }
  .ui-ledger .ui-table.ui-entries tbody td:nth-child(n) { grid-column: 1 / -1; max-width: none; height: auto; padding: 0; border: 0; color: \
var(--ui-muted); font-size: var(--ui-step-n1); font-weight: 400; }
  .ui-entries td:not([data-part])::before { content: attr(data-label) ": "; }
  .ui-ledger .ui-table.ui-entries td[data-part="what"]:nth-child(n) { order: 1; grid-column: 1; color: var(--ui-ink); font-size: var(--ui-step-0); \
font-weight: 500; }
  .ui-ledger .ui-table.ui-entries td[data-part="amount"]:nth-child(n) { order: 2; grid-column: 2; color: var(--ui-ink); font-size: var(--ui-step-0); \
font-weight: 500; }
  .ui-ledger .ui-table.ui-entries td[data-part="who"]:nth-child(n) { order: 3; grid-column: 1; } .ui-ledger .ui-table.ui-entries \
td[data-part="status"]:nth-child(n) { order: 4; grid-column: 2; text-align: right; }
  .ui-ledger .ui-table.ui-entries td[data-part="date"]:nth-child(n) { order: 5; grid-column: 1; } .ui-ledger .ui-table.ui-entries \
td[data-part="receipt"]:nth-child(n) { order: 6; grid-column: 2; text-align: right; }
  .ui-ledger .ui-table.ui-entries td:not([data-part]):nth-child(n) { order: 7; }
}
`;
