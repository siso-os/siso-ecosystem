// The typed field model every organ reads: kinds, cell values, parsing, display, ordering and input validation.
import { assertNever } from "./exhaustive.core.ts";
import { formatBasisPoints, formatMinor, minorToPlain, parseMajorInput, toMinor, MoneyError } from "./money.core.ts";
import type { CurrencyCode, MinorUnits } from "./money.core.ts";
import { formatIsoDate, isIsoDate } from "./date.core.ts";

export const FIELD_KINDS = ["string", "int", "money_minor", "date", "enum", "boolean", "ref"] as const;
export type FieldKind = (typeof FIELD_KINDS)[number];
export const INT_UNITS = ["count", "bp", "minutes"] as const;
export type IntUnit = (typeof INT_UNITS)[number];
export const TEXT_FORMATS = ["text", "long", "email"] as const;
export type TextFormat = (typeof TEXT_FORMATS)[number];

export interface FieldDef {
  readonly key: string;
  readonly label: string;
  readonly kind: FieldKind;
  readonly required: boolean;
  readonly currency: CurrencyCode | null;
  readonly values: readonly string[];
  readonly ref: string | null;
  readonly unit: IntUnit;
  readonly format: TextFormat;
  readonly min: bigint | null;
  readonly max: bigint | null;
  readonly maxLength: number | null;
}

export type CellValue = string | number | bigint | boolean | null;
export interface Row {
  readonly id: string;
  readonly values: Readonly<Record<string, CellValue>>;
  /** What each linked record is called, by field key, so a person reads "Ada Lovelace" and never "cl-01". */
  readonly labels?: Readonly<Record<string, string>>;
}

export class FieldError extends Error {
  override readonly name = "FieldError";
}

export type FieldOptions = Partial<Omit<FieldDef, "key" | "kind">>;

/** Builds a FieldDef with explicit defaults (used by the EDG parser and by fixtures). */
export function defineField(key: string, kind: FieldKind, opts: FieldOptions = {}): FieldDef {
  return {
    key,
    kind,
    label: opts.label ?? titleCase(key),
    required: opts.required ?? false,
    currency: opts.currency ?? null,
    values: opts.values ?? [],
    ref: opts.ref ?? null,
    unit: opts.unit ?? "count",
    format: opts.format ?? "text",
    min: opts.min ?? null,
    max: opts.max ?? null,
    maxLength: opts.maxLength ?? null,
  };
}

export function titleCase(key: string): string {
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1).toLowerCase();
}

const currencyOf = (f: FieldDef): CurrencyCode => {
  if (f.currency === null) throw new FieldError(`${f.key}: money field has no currency`);
  return f.currency;
};

/** Narrows a value read from JSON to the field's cell type. Floats in money or int fields fail closed. */
export function parseCell(f: FieldDef, raw: unknown): CellValue {
  if (raw === null || raw === undefined) {
    if (f.required) throw new FieldError(`${f.key}: required`);
    return null;
  }
  switch (f.kind) {
    case "money_minor":
      try {
        return toMinor(raw);
      } catch (err) {
        throw new FieldError(`${f.key}: ${err instanceof MoneyError ? err.message : "bad money"}`);
      }
    case "int": {
      if (typeof raw !== "number" || !Number.isSafeInteger(raw)) {
        const shown = typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean" || typeof raw === "bigint"
          ? String(raw) : JSON.stringify(raw) ?? typeof raw;
        throw new FieldError(`${f.key}: not an integer: ${shown}`);
      }
      return raw;
    }
    case "date": {
      if (!isIsoDate(raw)) {
        const shown = typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean" || typeof raw === "bigint"
          ? String(raw) : JSON.stringify(raw) ?? typeof raw;
        throw new FieldError(`${f.key}: not a YYYY-MM-DD date: ${shown}`);
      }
      return raw;
    }
    case "enum":
      if (typeof raw !== "string" || !f.values.includes(raw)) throw new FieldError(`${f.key}: not one of ${f.values.join("|")}`);
      return raw;
    case "boolean":
      if (typeof raw !== "boolean") throw new FieldError(`${f.key}: not a boolean`);
      return raw;
    case "string":
    case "ref":
      if (typeof raw !== "string") throw new FieldError(`${f.key}: not a string`);
      return raw;
    default: return assertNever(f.kind);
  }
}

/** Display text for a cell. */
export function formatCell(f: FieldDef, v: CellValue): string {
  if (v === null || v === "") return "—";
  if (f.kind === "money_minor" && typeof v === "bigint") return formatMinor(v as MinorUnits, currencyOf(f));
  if (f.kind === "int" && typeof v === "number") return f.unit === "bp" ? formatBasisPoints(BigInt(v)).replace(".00%",
    "%") : f.unit === "minutes" ? `${v} min` : groupInt(v);
  if (f.kind === "date" && isIsoDate(v)) return formatIsoDate(v);
  if (f.kind === "boolean") return v === true ? "Yes" : "No";
  if (f.kind === "enum" && typeof v === "string") return titleCase(v);
  return String(v);
}

const groupInt = (n: number): string => {
  const s = Math.abs(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return n < 0 ? `-${s}` : s;
};

/** Plain machine text for a cell (CSV export, edit drafts, data attributes). Money is exact major units. */
export function plainCell(f: FieldDef, v: CellValue): string {
  if (v === null) return "";
  if (f.kind === "money_minor" && typeof v === "bigint") return minorToPlain(v as MinorUnits, currencyOf(f));
  return String(v);
}

/** The cell people read, search and sort by: a linked record's name when the row carries it, else its value. */
export const readCell = (f: FieldDef, row: Row): CellValue => row.labels?.[f.key] ?? row.values[f.key] ?? null;

/** Display text for one field of a row. */
export const showCell = (f: FieldDef, row: Row): string => formatCell(f, readCell(f, row));

const TITLE_KEYS = ["name", "full_name", "title", "label", "reference", "number"] as const;

/** The field that names a record: its name or title, else its first required text. */
export function titleField(fields: readonly FieldDef[]): FieldDef | null {
  const text = fields.filter((f) => f.kind === "string");
  return TITLE_KEYS.map((k) => text.find((f) => f.key === k)).find((f) => f !== undefined) ?? text.find((f) => f.required && f.key !== "id") ?? null;
}

/** A sortable key that compares correctly as text is impossible for signed bigints, so compare by kind. */
export function compareCells(f: FieldDef, a: CellValue, b: CellValue): number {
  if (a === b) return 0;
  if (a === null) return 1; // nulls last
  if (b === null) return -1;
  if (typeof a === "bigint" && typeof b === "bigint") return a < b ? -1 : 1;
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : 1;
  if (typeof a === "boolean" && typeof b === "boolean") return a ? 1 : -1;
  if (f.kind === "enum") {
    const ia = f.values.indexOf(String(a)), ib = f.values.indexOf(String(b));
    if (ia !== ib) return ia < ib ? -1 : 1;
  }
  const sa = String(a).toLowerCase(), sb = String(b).toLowerCase();
  if (sa === sb) return String(a) < String(b) ? -1 : 1;
  return sa < sb ? -1 : 1;
}

export type InputResult = { readonly ok: true; readonly value: CellValue } | { readonly ok: false; readonly error: string };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Validates text a person typed into the field's input (record-table edits, form-wizard steps). */
export function parseCellInput(f: FieldDef, text: string): InputResult {
  const t = text.trim();
  if (t === "") return f.required ? { ok: false, error: `${f.label} is required` } : { ok: true, value: null };
  switch (f.kind) {
    case "money_minor": {
      let v: MinorUnits;
      try {
        v = parseMajorInput(t, currencyOf(f));
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "bad amount" };
      }
      return bounded(f, v, v);
    }
    case "int": {
      if (!/^-?\d{1,15}$/.test(t)) return { ok: false, error: `${f.label} must be a whole number` };
      const n = Number(t);
      return bounded(f, BigInt(n), n);
    }
    case "date":
      return isIsoDate(t) ? { ok: true, value: t } : { ok: false, error: `${f.label} must be a real date (YYYY-MM-DD)` };
    case "enum":
      return f.values.includes(t) ? { ok: true, value: t } : { ok: false, error: `${f.label} must be one of ${f.values.join(", ")}` };
    case "boolean":
      if (t === "true" || t === "false") return { ok: true, value: t === "true" };
      return { ok: false, error: `${f.label} must be yes or no` };
    case "string":
    case "ref":
      if (f.maxLength !== null && t.length > f.maxLength) return { ok: false, error: `${f.label} must be at most ${f.maxLength} characters` };
      if (f.format === "email" && !EMAIL.test(t)) return { ok: false, error: `${f.label} must be an email address` };
      return { ok: true, value: t };
    default: return assertNever(f.kind);
  }
}

function bounded(f: FieldDef, cmp: bigint, value: CellValue): InputResult {
  if (f.min !== null && cmp < f.min) return { ok: false, error: `${f.label} is below the minimum` };
  if (f.max !== null && cmp > f.max) return { ok: false, error: `${f.label} is above the maximum` };
  return { ok: true, value };
}
