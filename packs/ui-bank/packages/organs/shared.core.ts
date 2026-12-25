// Shared organ vocabulary: the input every renderer reads, actions with capabilities, and tiny HTML helpers.
import { escapeHtml, showCell } from "../contract/index.ts";
import type { Capability, CellValue, FieldDef, Row } from "../contract/index.ts";

export const REVERSIBILITY = ["reversible", "money", "one_way_door"] as const;
export type Reversibility = (typeof REVERSIBILITY)[number];

export interface OrganAction {
  readonly id: string;
  readonly label: string;
  readonly kind: "read" | "write";
  readonly capability: Capability;
  readonly idempotent: boolean;
  readonly reversibility: Reversibility;
}

export interface ActionState {
  readonly action: OrganAction;
  readonly enabled: boolean;
  readonly reason: string;
}

/** Capability gate: an action is enabled only when its exact capability is granted. */
export function actionStates(actions: readonly OrganAction[], grants: ReadonlySet<Capability>): ActionState[] {
  return actions.map((action) => {
    const enabled = grants.has(action.capability);
    return { action, enabled, reason: enabled ? "" : `Needs capability ${action.capability}` };
  });
}

export interface SectionInput {
  readonly id: string;
  readonly title: string;
  readonly fields: readonly FieldDef[];
}

export interface MetricInput {
  readonly field: FieldDef;
  readonly label: string;
  /** Floor in the field's integer unit (minor units for money). */
  readonly floor: bigint | null;
  readonly better: "higher" | "lower";
  /** Absolute period-over-period change, in basis points, that raises an anomaly. */
  readonly alertBp: bigint;
}

export interface RelationInput {
  readonly id: string;
  readonly label: string;
  readonly via: FieldDef;
  readonly columns: readonly FieldDef[];
  readonly rows: readonly Row[];
}

export interface OrganInput {
  readonly screenId: string;
  readonly entityLabel: string;
  readonly fields: readonly FieldDef[];
  readonly columns: readonly FieldDef[];
  readonly sections: readonly SectionInput[];
  readonly editable: readonly string[];
  readonly bind: Readonly<Record<string, FieldDef>>;
  readonly metrics: readonly MetricInput[];
  readonly relations: readonly RelationInput[];
  readonly actions: readonly OrganAction[];
  readonly grants: ReadonlySet<Capability>;
  readonly rows: readonly Row[];
}

const GOOD = new Set([
  "active", "approved", "cleared", "complete", "completed", "confirmed", "delivered", "done", "finished", "live",
  "ok", "on_time", "open", "paid", "passed", "placed", "posted", "published", "resolved", "sealed", "shipped",
  "sold", "up_to_date", "won",
]);
const WAIT = new Set([
  "awaiting", "behind", "conditions", "draft", "in_progress", "in_review", "money", "on_hold", "partial", "paused",
  "pending", "processing", "renewal", "requested", "review", "scheduled", "waiting", "waiting_parts", "warning",
]);
const BAD = new Set([
  "blocked", "cancelled", "canceled", "declined", "error", "expired", "failed", "lapsed", "late", "lost", "no_show",
  "one_way_door", "overdue", "refunded", "rejected", "reversed", "voided",
]);

/** The colour a status word is shown in: good, waiting, wrong, or none when the word does not say. */
export function chipTone(value: string): "positive" | "caution" | "negative" | "muted" {
  const v = value.toLowerCase().replace(/[\s-]+/g, "_");
  return GOOD.has(v) ? "positive" : WAIT.has(v) ? "caution" : BAD.has(v) ? "negative" : "muted";
}

/** A field whose value is a figure: set in even-width digits and lined up on the right. */
export const isFigure = (f: FieldDef): boolean => f.kind === "money_minor" || f.kind === "int";

/** Fields shown as a chip: a choice whose name says it is a status. Any other choice stays plain text. */
export const isStatusField = (f: FieldDef): boolean => f.kind === "enum" && /(^|_)(health|risk|stage|state|status)$/.test(f.key);

/** A status as a soft chip with a dot. `text` is already escaped. */
const chip = (value: string, text: string): string => `<span class="ui-chip ui-chip--${chipTone(value)}">${text}</span>`;

/** Up to two letters that stand for a name, for the tile beside it. */
export const initials = (name: string): string => name.split(/[^\p{L}\p{N}]+/u).filter((w) => w !== "" && !/^(and|of|the)$/i.test(w)).slice(0, 2).map((w) =>
  (Array.from(w)[0] ?? "").toUpperCase()).join("");

export const cellOf = (row: Row, key: string): CellValue => row.values[key] ?? null;
export const esc = escapeHtml;
/** A field's name where a person types into it: the unit is said, because no figure beside it says it yet. */
export const inputLabel = (f: FieldDef): string => (f.unit === "count" ? f.label : `${f.label}, in ${
  f.unit === "minutes" ? "minutes" : "hundredths of a percent"}`);
export const show = (f: FieldDef, row: Row): string => escapeHtml(showCell(f, row));
/** The cell as a reader sees it: a status is a chip, everything else is its text. */
export const cell = (f: FieldDef, row: Row): string => (isStatusField(f) && cellOf(row, f.key) !== null ? chip(String(cellOf(row, f.key)), show(f,
  row)) : show(f, row));

/** Attribute list from pairs; values are escaped, null/false pairs are dropped. */
export function attrs(pairs: Readonly<Record<string, string | number | boolean | null>>): string {
  const out: string[] = [];
  for (const [k, v] of Object.entries(pairs)) {
    if (v === null || v === false) continue;
    out.push(v === true ? k : `${k}="${escapeHtml(String(v))}"`);
  }
  return out.join(" ");
}

/** Data attributes that let a host validate an input exactly like the core does. */
export function fieldDataAttrs(f: FieldDef): Readonly<Record<string, string | number | boolean | null>> {
  return {
    "data-field": f.key,
    "data-kind": f.kind,
    "data-label": f.label,
    "data-required": f.required ? "true" : null,
    "data-currency": f.currency,
    "data-unit": f.kind === "int" && f.unit !== "count" ? f.unit : null,
    "data-values": f.kind === "enum" ? f.values.join("|") : null,
    "data-min": f.min === null ? null : f.min.toString(),
    "data-max": f.max === null ? null : f.max.toString(),
    "data-maxlength": f.maxLength,
    "data-format": f.format === "text" ? null : f.format,
  };
}

export const toneOfReversibility = (r: Reversibility): string => (r === "reversible" ? "positive" : r === "money" ? "caution" : "negative");

/** Action bar markup; disabled actions keep their reason visible to everyone (title + sr text). */
export function actionBar(states: readonly ActionState[], scope: string): string {
  if (states.length === 0) return "";
  const buttons = states.map(({ action, enabled, reason }) => {
    const cls = action.kind === "write" ? (action.reversibility === "one_way_door" ? "ui-btn ui-btn--danger" : "ui-btn ui-btn--primary") : "ui-btn";
    return `<button type="button" ${attrs({
      class: cls,
      "data-action": action.id,
      "data-capability": action.capability,
      "data-idempotent": action.idempotent ? "true" : null,
      "data-reversibility": action.reversibility,
      "data-testid": `${scope}-action-${action.id}`,
      "aria-disabled": enabled ? null : "true",
      title: enabled ? null : reason,
    })}>${esc(action.label)}${enabled ? "" : `<span class="ui-sr"> (${esc(reason)})</span>`}</button>`;
  });
  return `<div class="ui-row" role="toolbar" aria-label="Actions">${buttons.join("")}</div>`;
}
