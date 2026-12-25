// The catalog the MCP server matches intents against: the real organ registry (packages/organs) for ids,
// purposes and binding rules, plus the only data owned here, the intent vocabulary (3 = names it, 1 = weak hint).
import { ORGANS, ORGAN_IDS } from "../organs/core/organs.api.ts";
import type { OrganDef, OrganId } from "../organs/index.ts";

export type Weight = 1 | 2 | 3;

export interface CatalogOrgan {
  readonly id: OrganId;
  readonly purpose: string;
  readonly def: OrganDef;
  readonly keywords: Readonly<Record<string, Weight>>;
}

/** Typed by OrganId: adding an organ to the registry without words here is a compile error. */
export const KEYWORDS: Readonly<Record<OrganId, Readonly<Record<string, Weight>>>> = {
  "record-table": { table: 3, grid: 3, datagrid: 3, spreadsheet: 3, crm: 2, list: 2, row: 2, column: 2, sort: 1, paginate: 2, pagination: 2, csv: 2,
    index: 1, browse: 1 },
  "ledger-money-view": { ledger: 3, payout: 3, reconcile: 3, reconciliation: 3, invoice: 2, transaction: 2, statement: 2, payment: 2, money: 2, balance: 2,
    bookkeeping: 3 },
  "entity-detail-drawer": { drawer: 3, detail: 3, details: 3, inspector: 3, modal: 2, dialog: 2, sheet: 2, panel: 1, inspect: 2, profile: 1, sidebar: 1 },
  "approval-queue": { approval: 3, approve: 3, queue: 2, decision: 3, review: 2, reject: 2, signoff: 3, moderation: 2, inbox: 1 },
  "kpi-telemetry-strip": { kpi: 3, telemetry: 3, stat: 2, metric: 2, scorecard: 3, dashboard: 2, headline: 2, sparkline: 3, pulse: 2, trend: 1 },
  "form-wizard": { wizard: 3, stepper: 3, multistep: 3, step: 2, onboarding: 2, intake: 2, signup: 2, checkout: 2, form: 1, flow: 1 },
};

/** The catalog is generated from the registry, so it cannot drift from it. */
export const buildCatalog = (): readonly CatalogOrgan[] => ORGAN_IDS.map((id) => ({ id, purpose: ORGANS[id].purpose, def: ORGANS[id],
  keywords: KEYWORDS[id] }));

export const organIn = (catalog: readonly CatalogOrgan[], id: string): CatalogOrgan | undefined => catalog.find((o) => o.id === id);
