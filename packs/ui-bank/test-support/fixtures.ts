// Generic fixtures (tenant "acme" / "roastery"): typed fields, rows and an organ input builder.
import { defineField, parseCapability, parseCurrency } from "../packages/contract/index.ts";
import type { Capability, CellValue, FieldDef, Row } from "../packages/contract/index.ts";
import type { OrganAction, OrganInput } from "../packages/organs/index.ts";

export const USD = parseCurrency("USD");
export const cap = (c: string): Capability => parseCapability(c);

export const F = {
  id: defineField("id", "string", { required: true }),
  name: defineField("name", "string", { required: true }),
  client: defineField("client", "string"),
  stage: defineField("stage", "enum", { values: ["lead", "active", "won", "lost"] }),
  amount: defineField("amount", "money_minor", { currency: USD, min: 0n }),
  seats: defineField("seats", "int", { min: 0n, max: 500n }),
  closesOn: defineField("closesOn", "date"),
} as const satisfies Readonly<Record<string, FieldDef>>;

export const row = (id: string, values: Readonly<Record<string, CellValue>>): Row => ({ id, values });

export const DEALS: readonly Row[] = [
  row("d1", { name: "Roastery refit", client: "Roastery Co", stage: "active", amount: 250000n, seats: 12, closesOn: "2026-12-01" }),
  row("d2", { name: "Acme renewal", client: "Acme", stage: "won", amount: 990000n, seats: 40, closesOn: "2026-11-15" }),
  row("d3", { name: "=cmd|' /C calc'!A0", client: "Formula Ltd", stage: "lead", amount: 0n, seats: 0, closesOn: null }),
  row("d4", { name: "Acme pilot", client: "Acme", stage: "active", amount: 250000n, seats: 5, closesOn: "2026-10-20" }),
  row("d5", { name: "Big \"quoted\", deal", client: "Roastery Co", stage: "lost", amount: 9007199254740993n, seats: 500, closesOn: "2027-01-31" }),
];

export const write = (id: string, capability: string, extra: Partial<OrganAction> = {}): OrganAction => ({
  id, label: id.charAt(0).toUpperCase() + id.slice(1), kind: "write", capability: cap(capability), idempotent: true, reversibility: "reversible", ...extra,
});
export const read = (id: string, capability: string): OrganAction => ({ id, label: id, kind: "read", capability: cap(capability), idempotent: false,
  reversibility: "reversible" });

export function organInput(over: Partial<OrganInput>): OrganInput {
  return {
    screenId: "deals",
    entityLabel: "Deals",
    fields: Object.values(F),
    columns: [F.name, F.client, F.stage, F.amount, F.seats, F.closesOn],
    sections: [],
    editable: [],
    bind: {},
    metrics: [],
    relations: [],
    actions: [],
    grants: new Set<Capability>(),
    rows: DEALS,
    ...over,
  };
}
