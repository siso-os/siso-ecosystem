// approval-queue HTML: what is waiting down the left and the decision itself beside it, with reversibility badge, side-by-side
// diff, approve (confirm for one-way doors) and reject (mandatory reason), plus a live queue counter. Without a script the list
// jumps to each decision; with one, only the chosen decision shows. Laid out after hyperblur's app-notifications-center (MIT).
import { actionStates, attrs, cellOf, esc, isFigure, show, toneOfReversibility } from "../shared.core.ts";
import type { OrganInput } from "../shared.core.ts";
import { MIN_REASON, counts, createQueue, diffLines, toItem } from "./approval.core.ts";
import type { ApprovalItem } from "./approval.core.ts";

const BADGE: Readonly<Record<ApprovalItem["reversibility"], string>> = { reversible: "Easy to undo", money: "Moves money",
  "one_way_door": "Cannot be undone" };

export function approvalKeys(input: OrganInput): { title: string; reversibility: string; before: string; after: string } {
  const t = input.bind["title"], r = input.bind["reversibility"], b = input.bind["before"], a = input.bind["after"];
  if (t === undefined || r === undefined || b === undefined ||
    a === undefined) throw new TypeError("approval-queue needs title, reversibility, before and after bindings");
  return { title: t.key, reversibility: r.key, before: b.key, after: a.key };
}

export function renderApprovalQueue(input: OrganInput): string {
  const id = input.screenId;
  const keys = approvalKeys(input);
  const items = input.rows.map((r) => toItem(r, keys));
  const c = counts(createQueue(items));
  const states = actionStates(input.actions, input.grants);
  const approve = states.find((s) => s.action.id === "approve");
  const reject = states.find((s) => s.action.id === "reject");
  const extra = input.columns.filter((f) => ![keys.title, keys.reversibility, keys.before, keys.after].includes(f.key));
  const inbox = items.length < 2 ? "" : `<nav class="ui-frame ui-inbox" aria-label="Decisions">${items.map((item, i) => `<a ${attrs({ href: `#${id}-${
    item.id}`, "data-pick": item.id, "aria-current": i === 0 ? "true" : null })}><span class="ui-inbox-title">${esc(item.title)}</span><span class=
      "ui-hint" data-pick-state>${esc(BADGE[item.reversibility])}</span></a>`).join("")}</nav>`;
  const cards = items.map((item, i) => {
    const row = input.rows[i];
    const diff = diffLines(item.before, item.after);
    const side = (ops: readonly string[]): string => diff.filter((d) => ops.includes(d.op)).map((d) =>
      `<li class="ui-diff-` +
        `${d.op}"><span class="ui-sr">${d.op === "add" ? "added" : d.op === "del" ? "removed" : "unchanged"}: </span>${esc(d.text)}</li>`).join("");
    const meta = row === undefined ? "" : extra.filter((f) => (cellOf(row, f.key) ?? "") !== "").map((f) =>
      `<div><dt>${esc(f.label)}</dt><dd class="${isFigure(f) ? "ui-num" : ""}">${show(f, row)}</dd></div>`).join("");
    const tone = toneOfReversibility(item.reversibility);
    const gated = (s: typeof approve): string => (s === undefined || s.enabled ? "" : `aria-disabled="true" title="${esc(s.reason)}"`);
    return `<li class="ui-approval" ${attrs({
      id: `${id}-${item.id}`,
      "data-picked": i === 0,
      "data-item": item.id,
      "data-reversibility": item.reversibility,
      "data-state": "pending",
      "data-testid": `${id}-item-${item.id}`,
    })}>
<article aria-labelledby="${esc(`${id}-${item.id}-t`)}">
<header class="ui-toolbar"><h3 id="${esc(`${id}-${item.id}-t`)}">${esc(item.title)}</h3><span class="ui-chip ui-chip--${tone}" data-badge>\
${esc(BADGE[item.reversibility])}</span></header>
${meta === "" ? "" : `<dl class="ui-approval-meta">${meta}</dl>`}
<div class="ui-diff" role="group" aria-label="Change summary"><div><p class="ui-hint">Before</p><ul>${side(["same", "del"])}</ul></div><div><p \
class="ui-hint">After</p><ul>${side(["same", "add"])}</ul></div></div>
${item.reversibility === "one_way_door" ? `<label class="ui-confirm"><input type="checkbox" data-confirm> I understand this cannot be undone</label>` : ""}
<label class="ui-label" data-reason-wrap hidden>Reason for rejecting (required)<textarea class="ui-textarea" data-reason minlength="${MIN_REASON}" \
aria-describedby="${esc(`${id}-${item.id}-err`)}"></textarea></label>
<p class="ui-error" id="${esc(`${id}-${item.id}-err`)}" data-error role="alert"></p>
<div class="ui-row ui-approval-foot">
<button type="button" class="ui-btn ui-btn--primary" data-decide="approve" data-capability="${esc(approve?.action.capability ?? "")}" \
data-testid="${esc(`${id}-approve-${item.id}`)}" ${gated(approve)}>Approve</button>
<button type="button" class="ui-btn ui-btn--danger" data-decide="reject" data-capability="${esc(reject?.action.capability ?? "")}" \
data-testid="${esc(`${id}-reject-${item.id}`)}" ${gated(reject)}>Reject</button>
<span class="ui-hint ui-num" data-key-out></span>
</div>
</article>
</li>`;
  }).join("");
  return `<section class="ui-card ui-approvals" ${attrs({
    "data-organ": "approval-queue", "data-testid": "organ-approval-queue", "aria-labelledby": `${id}-title`,
  })}>
<div class="ui-toolbar"><h2 id="${esc(id)}-title">${esc(input.entityLabel)}</h2>
<p class="ui-counter" role="status" aria-live="polite" data-counter data-testid="${esc(id)}-counter"><span data-count="pending">${c.pending}</span> \
pending · <span data-count="approved">${c.approved}</span> approved · <span data-count="rejected">${c.rejected}</span> rejected</p></div>
${items.length === 0
  ? `<p class="ui-state" data-state="empty">Nothing waiting for a decision.</p>`
  : `<div class="ui-desk">${inbox}<ol class="ui-approval-list">${cards}</ol></div>`}
</section>`;
}

export const APPROVAL_CSS = `.ui-counter { color: var(--ui-muted); font-variant-numeric: tabular-nums; }
.ui-approvals { container: decisions / inline-size; }
.ui-desk { margin-top: var(--ui-space-3); }
.ui-inbox { display: none; align-content: start; }
.ui-inbox a { display: grid; gap: 2px; padding: var(--ui-space-3) var(--ui-space-4); color: var(--ui-ink); text-decoration: none; transition: \
background-color var(--ui-micro-hover); }
.ui-inbox a + a { border-top: 1px solid var(--ui-line); }
.ui-inbox a:hover { background: var(--ui-raised); }
.ui-inbox a:focus-visible { outline-offset: -2px; }
.ui-inbox a[data-state] .ui-inbox-title { color: var(--ui-muted); }
.ui-inbox-title { font-weight: 500; }
.ui-approval-list { list-style: none; margin: 0; padding: 0; display: grid; gap: var(--ui-space-3); align-content: start; }
.ui-approval { min-width: 0; scroll-margin-top: 80px; background: var(--ui-surface); border: 1px solid var(--ui-line); border-radius: \
var(--ui-radius-card); padding: var(--ui-space-5); }
.ui-approval article { display: grid; gap: var(--ui-space-4); }
.ui-approval h3 { font-size: var(--ui-step-2); }
@container decisions (min-width: 780px) {
  .ui-desk:has(.ui-inbox) { display: grid; grid-template-columns: minmax(240px, 320px) minmax(0, 1fr); gap: var(--ui-space-3); align-items: start; }
  .ui-inbox { display: grid; }
  .ui-desk[data-one] .ui-inbox a[aria-current="true"] { background: color-mix(in oklab, var(--ui-accent) 12%, var(--ui-raised)); } .ui-desk[data-one] \
.ui-inbox a[aria-current="true"] > span { color: var(--ui-ink); }
  .ui-desk[data-one] .ui-approval:not([data-picked]) { display: none; }
}
.ui-approval[data-state="approved"] { background: var(--ui-positive-soft); }
.ui-approval[data-state="rejected"] { background: var(--ui-negative-soft); }
.ui-approval[data-state="approved"] [data-decide], .ui-approval[data-state="rejected"] [data-decide] { display: none; }
.ui-approval-meta { display: flex; flex-wrap: wrap; gap: var(--ui-space-2) var(--ui-space-5); }
.ui-approval-meta dt { font-size: var(--ui-step-n1); color: var(--ui-muted); }
.ui-approval-meta dd { font-weight: 500; }
.ui-diff { display: grid; grid-template-columns: 1fr 1fr; gap: var(--ui-space-3); }
.ui-diff ul { list-style: none; margin: var(--ui-space-1) 0 0; padding: var(--ui-space-3); border-radius: min(var(--ui-radius-control), 12px); \
background: var(--ui-canvas); font-family: var(--ui-font-mono); font-size: var(--ui-step-n1); min-height: 2.5em; }
.ui-diff li { padding: 2px var(--ui-space-1); white-space: pre-wrap; overflow-wrap: anywhere; }
.ui-diff-del { color: var(--ui-negative); text-decoration: line-through; } .ui-diff-add { color: var(--ui-positive); font-weight: 600; } .ui-diff-same { \
color: var(--ui-muted); }
/* one line each way is a statement, not a list of edits: plain words, nothing struck out */
.ui-diff ul:has(> li:only-child) { font-family: inherit; font-size: inherit; } .ui-diff li:only-child { color: var(--ui-muted); font-weight: 400; \
text-decoration: none; } .ui-diff li.ui-diff-add:only-child { color: var(--ui-ink); font-weight: 500; }
.ui-confirm { display: flex; gap: var(--ui-space-2); align-items: center; min-height: var(--ui-control); font-weight: 500; }
.ui-error:empty { display: none; }
@media (max-width: 640px) { .ui-diff { grid-template-columns: 1fr; } .ui-approval { padding: var(--ui-space-4); } .ui-approval h3 { font-size: \
var(--ui-step-1); } }
`;
