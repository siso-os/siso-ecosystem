import { assertNever } from "../contract/index.ts";
import { parseDataset, parseEdg } from "../compiler/core/compiler.api.ts";
import type { Dataset } from "../compiler/index.ts";
import type { CellValue, FieldDef } from "../contract/index.ts";

export const TORTURE_STATES = ["populated", "empty", "loading", "error", "torture-overflow"] as const;
export type TortureFixture = {
  state: (typeof TORTURE_STATES)[number];
  data: Dataset;
  loading: boolean;
  error: string | null;
};

const longName = "ĐặngThịNguyễnPhươngThảoTrầnQuỳnhNhư".repeat(3).slice(0, 90);

function cell(field: FieldDef, entity: string, overflow: boolean, currency: string): CellValue {
  if (field.key === "id") return entity + "-1";
  if (field.key === "currency" && field.kind === "string") return currency;
  switch (field.kind) {
    case "money_minor": return overflow ? 999_999_999_999n : 12500n;
    case "int": return overflow ? 999_999_999 : 12;
    case "date": return "2026-01-15";
    case "enum": return field.values[0] ?? null;
    case "ref": return (field.ref?.split(".")[0] ?? entity) + "-1";
    case "boolean": return true;
    case "string": {
      const value = overflow ? longName : "Atelier";
      if (field.format === "email") return (overflow ? "a".repeat(64) : "studio") + "@example.test";
      return overflow ? value : value.slice(0, field.maxLength ?? value.length);
    }
    default: return assertNever(field.kind);
  }
}

/** Raw EDG JSON in, typed preview datasets out. State flags distinguish pending/failed from a successful empty load. */
export function tortureFixtures(raw: unknown): TortureFixture[] {
  const edg = parseEdg(raw);
  return TORTURE_STATES.map((state) => {
    const rows = Object.values(edg.entities).map(({ id, fields }) => {
      const currency = fields.find((field) => field.currency !== null)?.currency ?? "USD";
      const populated = state === "populated" || state === "torture-overflow";
      const data = populated ? [Object.fromEntries(fields.map((f) => [f.key, cell(f, id, state === "torture-overflow", currency)]))] : [];
      return [id, data];
    });
    return {
      state, data: parseDataset(Object.fromEntries(rows), edg), loading: state === "loading",
      error: state === "error" ? "Permission denied" : null,
    };
  });
}
