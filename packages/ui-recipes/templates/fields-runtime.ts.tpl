/** Own-property read: never walks the prototype chain. */
export function get(o: unknown, k: string): unknown {
  return typeof o === "object" && o !== null ? Object.getOwnPropertyDescriptor(o, k)?.value : undefined;
}

export const PII_MASK = "••••••";
export const EMPTY = "—";

/** Integer minor units -> "12.34 GBP" with string arithmetic only (no float ever touches money). */
export function formatMinor(minor: number, currency: string): string {
  if (!Number.isSafeInteger(minor)) return "invalid amount";
  const digits = String(Math.abs(minor)).padStart(3, "0");
  const amount = `${minor < 0 ? "-" : ""}${digits.slice(0, -2)}.${digits.slice(-2)}`;
  return currency === "" ? amount : `${amount} ${currency}`;
}

/** Columns a list shows: the tier's readable fields, plus pii columns (rendered masked) so layouts stay stable. */
export function listColumns(entity: EntityName, tier: Tier): readonly string[] {
  const read = new Set(CAPS[tier][entity].read);
  return Object.entries(FIELDS[entity]).filter(([name, m]) => read.has(name) || m.tag === "pii").map(([name]) => name);
}

export function formFields(entity: EntityName, tier: Tier, mode: "create" | "update"): readonly string[] {
  return mode === "create" ? CAPS[tier][entity].create : CAPS[tier][entity].update;
}

/** The one place a field value becomes text. pii is masked unless the tier holds `<entity>:pii`. */
export function displayValue(entity: EntityName, field: string, row: unknown, tier: Tier): string {
  const meta = FIELDS[entity][field];
  if (meta === undefined) return EMPTY; // unknown (or secret) fields are never rendered
  if (meta.tag === "pii" && !can(tier, `${entity}:pii`)) return PII_MASK;
  const v = get(row, field);
  if (v === null || v === undefined) return EMPTY;
  if (meta.tag === "minor_money" && typeof v === "number") {
    const currency = get(row, "currency");
    return formatMinor(v, typeof currency === "string" ? currency : "");
  }
  if (typeof v === "boolean") return v ? "Yes" : "No";
  return typeof v === "string" || typeof v === "number" ? String(v) : EMPTY;
}

/** Form values -> plain record typed by field metadata. Money only ever parses as an integer. */
export function readForm(entity: EntityName, fields: readonly string[], data: { get(name: string): unknown }): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const m = FIELDS[entity][f];
    if (m === undefined) continue;
    const raw = data.get(f);
    if (m.type === "bool") {
      out[f] = raw === "on";
      continue;
    }
    const s = typeof raw === "string" ? raw.trim() : "";
    if (s === "") {
      if (m.nullable) out[f] = null;
      continue;
    }
    if (m.type === "int" || m.type === "bigint") {
      if (/^-?\d{1,15}$/.test(s)) out[f] = Number(s);
    } else if (m.type === "float") {
      const n = Number(s);
      if (Number.isFinite(n)) out[f] = n;
    } else if (m.type === "timestamptz") {
      const t = Date.parse(s);
      if (!Number.isNaN(t)) out[f] = new Date(t).toISOString();
    } else {
      out[f] = s;
    }
  }
  return out;
}
