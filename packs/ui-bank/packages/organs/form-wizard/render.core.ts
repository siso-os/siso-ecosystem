// form-wizard HTML: a progress list (aria-current="step"), one fieldset per step, typed inputs carrying the
// same validation rules as the core, draft JSON preview and the deterministic submit payload. One sheet: how far you are,
// the questions, and the way on along its foot. Laid out after hyperblur's form-wizard (MIT).
import type { FieldDef } from "../../contract/index.ts";
import { actionStates, attrs, esc, fieldDataAttrs, inputLabel } from "../shared.core.ts";
import type { OrganInput } from "../shared.core.ts";

function control(id: string, f: FieldDef): string {
  const base = { id: `${id}-f-${f.key}`, name: f.key, ...fieldDataAttrs(f), "aria-describedby": `${id}-e-${
    f.key}`, "aria-required": f.required ? "true" : null, "data-testid": `${id}-input-${f.key}` };
  if (f.kind === "enum") return `<select class="ui-select" ${attrs(base)}><option value="">Choose…</option>${f.values.map((v) =>
    `<option value="${esc(v)}">${esc(v.replace(/[-_]/g, " "))}</option>`).join("")}</select>`;
  if (f.kind === "boolean") return `<select class="ui-select" ${attrs(base)}><option value="">Choose…</option><option value=
    "true">Yes</option><option value="false">No</option></select>`;
  if (f.kind === "string" && f.format === "long") return `<textarea class="ui-textarea" ${attrs({ ...base, maxlength: f.maxLength })}></textarea>`;
  const type = f.kind === "date" ? "date" : f.kind === "string" && f.format === "email" ? "email" : "text";
  const inputmode = f.kind === "int" ? "numeric" : f.kind === "money_minor" ? "decimal" : null;
  const input = `<input class="ui-input" ${attrs({ ...base, type, inputmode, maxlength: f.maxLength,
    autocomplete: f.format === "email" ? "email" : "off" })}>`;
  return f.kind === "money_minor" ? `<span class="ui-money-input"><span class="ui-num" aria-hidden="true">${esc(f.currency ?? "")}</span>${
    input}</span>` : input;
}

export function renderWizard(input: OrganInput): string {
  const id = input.screenId;
  const steps = input.sections;
  const submit = actionStates(input.actions.filter((a) => a.kind === "write"), input.grants)[0];
  const progress = steps.map((st, i) => `<li ${attrs({ "data-step-ind": i, "aria-current": i === 0 ? "step" : null })}><span class="ui-step-num">${
    i + 1}</span><span class="ui-step-name">${esc(st.title)}</span></li>`).join("");
  const fieldsets = steps.map((st, i) => `<fieldset class="ui-step" ${attrs({
    "data-step": i, "data-step-id": st.id, hidden: i !== 0, "data-testid": `${id}-step-${st.id}`,
  })}>
<legend><h3>${esc(st.title)}</h3></legend>
${st.fields.map((f) =>
  `<div class="ui-field${f.kind === "string" ? " ui-field--wide" : ""}">` +
  `<label class="ui-label" for="${esc(`${id}-f-${f.key}`)}">${esc(inputLabel(f))}` +
  `${f.required ? ` <span aria-hidden="true" class="ui-tone-negative">*</span>` : ""}</label>` +
  `${control(id, f)}<p class="ui-error" id="${esc(`${id}-e-${f.key}`)}" data-error-for="${esc(f.key)}"></p></div>`
).join("")}
</fieldset>`).join("");
  return `<section class="ui-card ui-wizard" ${attrs({
    "data-organ": "form-wizard", "data-testid": "organ-form-wizard", "data-scope": id, "aria-labelledby": `${id}-title`,
  })}>
<h2 id="${esc(id)}-title">${esc(input.entityLabel)}</h2>
<div class="ui-frame">
<ol class="ui-progress" aria-label="Progress"${steps.length < 2 ? " hidden" : ""}>${progress}</ol>
<form novalidate data-wizard-form>
<div class="ui-wizard-body">${fieldsets}</div>
<div class="ui-toolbar ui-wizard-nav">
<button type="button" class="ui-btn" data-back disabled data-testid="${esc(id)}-back">Back</button>
<span class="ui-hint" data-step-count>Step 1 of ${steps.length}</span>
<button type="button" class="ui-btn ui-btn--primary" data-next data-testid="${esc(id)}-next"${steps.length === 1 ? " hidden" : ""}>Continue</button>
<button type="submit" class="ui-btn ui-btn--primary" data-submit data-testid="${esc(id)}-submit" \
${attrs({
  hidden: steps.length !== 1,
  "data-capability": submit?.action.capability ?? null,
  "aria-disabled": submit === undefined || submit.enabled ? null : "true",
  title: submit === undefined || submit.enabled ? null : submit.reason,
})}>${esc(submit?.action.label ?? "Submit")}</button>
</div>
</form>
</div>
<div class="ui-live" role="status" aria-live="polite" data-live data-testid="${esc(id)}-live"></div>
<details class="ui-draft" hidden><summary>Draft (JSON)</summary><pre class="ui-num" data-draft>{}</pre></details>
<div data-result hidden><p class="ui-eyebrow">Submitted payload</p><p class="ui-num">Idempotency-Key: <span data-idem data-testid="${esc(id)}-idem">\
</span></p><pre class="ui-num" data-payload></pre></div>
</section>`;
}

export const WIZARD_CSS = `.ui-wizard { max-width: 640px; }
.ui-progress { list-style: none; display: flex; gap: var(--ui-space-2); margin: 0; padding: var(--ui-space-4) var(--ui-space-5) 0; }
.ui-progress li { flex: 1 1 0; min-width: 0; display: flex; align-items: center; gap: var(--ui-space-1); padding-top: var(--ui-space-2); box-shadow: \
inset 0 3px 0 var(--ui-line); color: var(--ui-muted); font-size: var(--ui-step-n1); }
.ui-progress li[aria-current="step"], .ui-progress li[data-done="true"] { box-shadow: inset 0 3px 0 var(--ui-accent); }
.ui-progress li[aria-current="step"] { color: var(--ui-ink); font-weight: 500; }
.ui-step-num { font-variant-numeric: tabular-nums; } .ui-step-num::after { content: "."; }
.ui-step-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ui-wizard-body { padding: var(--ui-space-5); }
.ui-step { border: 0; margin: 0; padding: 0; min-width: 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--ui-space-4); }
.ui-step legend { padding: 0; margin-bottom: var(--ui-space-4); } .ui-step h3 { font-size: var(--ui-step-2); }
.ui-field--wide, .ui-field:only-of-type { grid-column: 1 / -1; }
.ui-field { display: grid; gap: var(--ui-space-1); align-content: start; }
.ui-field > .ui-label { display: block; }
.ui-money-input { display: flex; align-items: center; gap: var(--ui-space-2); }
.ui-wizard-nav { padding: var(--ui-space-3) var(--ui-space-5); border-top: 1px solid var(--ui-line); }
.ui-wizard .ui-sent { padding: var(--ui-space-6) var(--ui-space-5); }
.ui-draft pre, [data-payload] { white-space: pre-wrap; word-break: break-all; background: var(--ui-canvas); padding: var(--ui-space-3); border-radius: \
min(var(--ui-radius-control), 12px); font-size: var(--ui-step-n1); }
@media (max-width: 640px) { .ui-step { grid-template-columns: minmax(0, 1fr); } .ui-progress { padding: var(--ui-space-4) var(--ui-space-4) 0; } \
.ui-wizard-body { padding: var(--ui-space-4); } .ui-wizard-nav { padding: var(--ui-space-3) var(--ui-space-4); } }
`;
