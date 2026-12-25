// The organ registry: every organ id the compiler accepts, the field bindings each one needs (with the kinds
// they must have), which spec parts it reads, and its renderer and stylesheet.
import type { FieldKind } from "../contract/index.ts";
import type { OrganInput } from "./shared.core.ts";
import { RECORD_TABLE_CSS, renderRecordTable } from "./record-table/render.core.ts";
import { LEDGER_CSS, renderLedger } from "./ledger-money-view/render.core.ts";
import { DRAWER_CSS, renderDrawer } from "./entity-detail-drawer/render.core.ts";
import { APPROVAL_CSS, renderApprovalQueue } from "./approval-queue/render.core.ts";
import { KPI_CSS, renderKpiStrip } from "./kpi-telemetry-strip/render.core.ts";
import { WIZARD_CSS, renderWizard } from "./form-wizard/render.core.ts";

export const ORGAN_IDS = ["record-table", "ledger-money-view", "entity-detail-drawer", "approval-queue", "kpi-telemetry-strip", "form-wizard"] as const;
export type OrganId = (typeof ORGAN_IDS)[number];

export interface BindingRule {
  readonly kinds: readonly FieldKind[];
  readonly required: boolean;
}

export interface OrganDef {
  readonly id: OrganId;
  readonly purpose: string;
  readonly bindings: Readonly<Record<string, BindingRule>>;
  readonly needsColumns: boolean;
  readonly needsSections: boolean;
  readonly needsMetrics: boolean;
  readonly render: (input: OrganInput) => string;
  readonly css: string;
}

const req = (...kinds: FieldKind[]): BindingRule => ({ kinds, required: true });
const opt = (...kinds: FieldKind[]): BindingRule => ({ kinds, required: false });

export const ORGANS: Readonly<Record<OrganId, OrganDef>> = {
  "record-table": {
    id: "record-table", purpose: "Spreadsheet/CRM grid: multi-sort, search, filter, keyboard, inline edit, CSV",
    bindings: {}, needsColumns: true, needsSections: false, needsMetrics: false, render: renderRecordTable, css: RECORD_TABLE_CSS,
  },
  "ledger-money-view": {
    id: "ledger-money-view", purpose: "Double-entry / payout / invoice ledger with rollups and reconciliation",
    bindings: { amount: req("money_minor"), status: req("enum"), date: req("date"), txn: opt("string", "ref"), receipt: opt("string") },
    needsColumns: true, needsSections: false, needsMetrics: false, render: renderLedger, css: LEDGER_CSS,
  },
  "entity-detail-drawer": {
    id: "entity-detail-drawer", purpose: "Accessible slide-over inspector with field groups, relation tabs and gated actions",
    bindings: {}, needsColumns: true, needsSections: true, needsMetrics: false, render: renderDrawer, css: DRAWER_CSS,
  },
  "approval-queue": {
    id: "approval-queue", purpose: "Human-in-the-loop decision queue with reversibility badges and diffs",
    bindings: { title: req("string"), reversibility: req("enum"), before: req("string"), after: req("string") },
    needsColumns: false, needsSections: false, needsMetrics: false, render: renderApprovalQueue, css: APPROVAL_CSS,
  },
  "kpi-telemetry-strip": {
    id: "kpi-telemetry-strip", purpose: "Executive/ops telemetry band: floors, deltas, sparklines, anomalies",
    bindings: { date: req("date") }, needsColumns: false, needsSections: false, needsMetrics: true, render: renderKpiStrip, css: KPI_CSS,
  },
  "form-wizard": {
    id: "form-wizard", purpose: "Schema-driven multi-step form with typed validation, drafts and idempotent submit",
    bindings: {}, needsColumns: false, needsSections: true, needsMetrics: false, render: renderWizard, css: WIZARD_CSS,
  },
};

export function isOrganId(v: unknown): v is OrganId {
  return ORGAN_IDS.some((id) => id === v);
}
