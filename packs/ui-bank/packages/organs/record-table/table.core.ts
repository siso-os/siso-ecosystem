// record-table core: a pure state machine for multi-sort, search, filter, keyboard cursor, inline edit and CSV.
import { assertNever, compareCells, idempotencyKey, parseCellInput, plainCell, readCell, showCell, sumMinor, toMinor } from "../../contract/index.ts";
import type { CellValue, FieldDef, MinorUnits, Row } from "../../contract/index.ts";
import { isStatusField } from "../shared.core.ts";

export type SortDir = "asc" | "desc";
export interface SortKey {
  readonly key: string;
  readonly dir: SortDir;
}

export interface EditCommand {
  readonly rowId: string;
  readonly field: string;
  readonly value: CellValue;
  readonly previous: CellValue;
  readonly idempotencyKey: string;
}

export interface TableState {
  readonly columns: readonly FieldDef[];
  readonly editable: readonly string[];
  readonly rows: readonly Row[];
  readonly sort: readonly SortKey[];
  readonly query: string;
  readonly filters: Readonly<Record<string, readonly string[]>>;
  readonly cursor: { readonly row: number; readonly col: number };
  readonly editing: { readonly rowId: string; readonly field: string; readonly draft: string; readonly error: string | null } | null;
  readonly outbox: readonly EditCommand[];
}

export type NavKey = "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight" | "Home" | "End" | "Enter" | "Escape";

export type TableEvent =
  | { readonly type: "sort"; readonly key: string; readonly additive: boolean }
  | { readonly type: "search"; readonly query: string }
  | { readonly type: "filter"; readonly key: string; readonly values: readonly string[] }
  | { readonly type: "key"; readonly key: NavKey }
  | { readonly type: "focus"; readonly row: number; readonly col: number }
  | { readonly type: "edit-input"; readonly draft: string }
  | { readonly type: "edit-commit" }
  | { readonly type: "edit-cancel" }
  | { readonly type: "ack"; readonly idempotencyKey: string };

export function createTable(columns: readonly FieldDef[], rows: readonly Row[], editable: readonly string[] = []): TableState {
  return { columns, editable, rows, sort: [], query: "", filters: {}, cursor: { row: 0, col: 0 }, editing: null, outbox: [] };
}

/** Rows after filter, search and sort: exactly what the table shows, in order. */
export function visibleRows(s: TableState): Row[] {
  const q = s.query.trim().toLowerCase();
  const filtered = s.rows.filter((row) => {
    for (const [key, allowed] of Object.entries(s.filters)) {
      if (allowed.length > 0 && !allowed.includes(String(row.values[key] ?? ""))) return false;
    }
    if (q === "") return true;
    return s.columns.some((f) => showCell(f, row).toLowerCase().includes(q) || plainCell(f, readCell(f, row)).toLowerCase().includes(q));
  });
  if (s.sort.length === 0) return filtered;
  const byKey = new Map(s.columns.map((f) => [f.key, f]));
  return filtered
    .map((row, index) => ({ row, index }))
    .toSorted((a, b) => {
      for (const k of s.sort) {
        const f = byKey.get(k.key);
        if (f === undefined) continue;
        const c = compareCells(f, readCell(f, a.row), readCell(f, b.row));
        if (c !== 0) return k.dir === "asc" ? c : -c;
      }
      return a.index - b.index; // stable
    })
    .map((x) => x.row);
}

/** Click cycles a column asc -> desc -> off. Shift-click adds or cycles it as a secondary key. */
function nextSort(sort: readonly SortKey[], key: string, additive: boolean): SortKey[] {
  const current = sort.find((k) => k.key === key);
  const cycled: SortKey | null = current === undefined ? { key, dir: "asc" } : current.dir === "asc" ? { key, dir: "desc" } : null;
  if (!additive) return cycled === null ? [] : [cycled];
  const rest = sort.filter((k) => k.key !== key);
  if (cycled === null) return rest;
  return current === undefined ? [...rest, cycled] : sort.map((k) => (k.key === key ? cycled : k));
}

const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n));

export function reduceTable(s: TableState, e: TableEvent): TableState {
  switch (e.type) {
    case "sort":
      if (!s.columns.some((f) => f.key === e.key)) return s;
      return { ...s, sort: nextSort(s.sort, e.key, e.additive) };
    case "search":
      return { ...s, query: e.query, cursor: { row: 0, col: s.cursor.col } };
    case "filter":
      return { ...s, filters: { ...s.filters, [e.key]: e.values }, cursor: { row: 0, col: s.cursor.col } };
    case "focus":
      return s.editing !== null ? s : { ...s, cursor: { row: clamp(e.row, 0, Math.max(0, visibleRows(s).length - 1)), col: clamp(e.col, 0,
        s.columns.length - 1) } };
    case "key":
      return onKey(s, e.key);
    case "edit-input":
      return s.editing === null ? s : { ...s, editing: { ...s.editing, draft: e.draft, error: null } };
    case "edit-commit":
      return commit(s);
    case "edit-cancel":
      return { ...s, editing: null };
    case "ack":
      return { ...s, outbox: s.outbox.filter((c) => c.idempotencyKey !== e.idempotencyKey) };
    default: return assertNever(e);
  }
}

function onKey(s: TableState, key: NavKey): TableState {
  if (s.editing !== null) {
    if (key === "Escape") return { ...s, editing: null };
    if (key === "Enter") return commit(s);
    return s; // arrows belong to the text input while editing
  }
  const last = Math.max(0, visibleRows(s).length - 1);
  const lastCol = Math.max(0, s.columns.length - 1);
  const { row, col } = s.cursor;
  switch (key) {
    case "ArrowUp": return { ...s, cursor: { row: clamp(row - 1, 0, last), col } };
    case "ArrowDown": return { ...s, cursor: { row: clamp(row + 1, 0, last), col } };
    case "ArrowLeft": return { ...s, cursor: { row, col: clamp(col - 1, 0, lastCol) } };
    case "ArrowRight": return { ...s, cursor: { row, col: clamp(col + 1, 0, lastCol) } };
    case "Home": return { ...s, cursor: { row, col: 0 } };
    case "End": return { ...s, cursor: { row, col: lastCol } };
    case "Escape": return s;
    case "Enter": {
      const target = visibleRows(s)[row];
      const f = s.columns[col];
      if (target === undefined || f === undefined || !s.editable.includes(f.key)) return s;
      return { ...s, editing: { rowId: target.id, field: f.key, draft: plainCell(f, target.values[f.key] ?? null), error: null } };
    }
    default: return assertNever(key);
  }
}

/** Validates the draft with the field's rules; on success updates the row and queues an idempotent write. */
function commit(s: TableState): TableState {
  const ed = s.editing;
  if (ed === null) return s;
  const f = s.columns.find((c) => c.key === ed.field);
  if (f === undefined) return { ...s, editing: null };
  const parsed = parseCellInput(f, ed.draft);
  if (!parsed.ok) return { ...s, editing: { ...ed, error: parsed.error } };
  const row = s.rows.find((r) => r.id === ed.rowId);
  if (row === undefined) return { ...s, editing: null };
  const previous = row.values[f.key] ?? null;
  if (previous === parsed.value) return { ...s, editing: null };
  const cmd: EditCommand = {
    rowId: row.id,
    field: f.key,
    value: parsed.value,
    previous,
    idempotencyKey: idempotencyKey("edit", { row: row.id, field: f.key, from: previous, to: parsed.value }),
  };
  // The edited link points at another record now, so its old name goes; the other names stay.
  const labels = Object.fromEntries(Object.entries(row.labels ?? {}).filter(([k]) => k !== f.key));
  const rows = s.rows.map((r) => (r.id === row.id ? { ...r, values: { ...r.values, [f.key]: parsed.value }, labels } : r));
  return { ...s, rows, editing: null, outbox: [...s.outbox.filter((c) => c.idempotencyKey !== cmd.idempotencyKey), cmd] };
}

/** HTTP-shaped request for a queued edit: the Idempotency-Key header makes the retry safe. */
export function editRequest(cmd: EditCommand, entity: string): { method: "PATCH"; path: string; headers: Record<string, string>; body: string } {
  const value = typeof cmd.value === "bigint" ? cmd.value.toString() : cmd.value;
  return {
    method: "PATCH",
    path: `/${entity}/${encodeURIComponent(cmd.rowId)}`,
    headers: { "Content-Type": "application/json", "Idempotency-Key": cmd.idempotencyKey },
    body: JSON.stringify({ [cmd.field]: value }),
  };
}

// CSV (RFC 4180) with spreadsheet formula injection neutralised (OWASP CSV Injection).
const FORMULA_START = /^[=+\-@\t\r]/;
const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;

export function neutralizeFormula(text: string): string {
  return FORMULA_START.test(text) && !PLAIN_NUMBER.test(text) ? `'${text}` : text;
}

export function quoteCsv(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export const csvCell = (text: string): string => quoteCsv(neutralizeFormula(text));

/** The table as shown (visible columns, visible rows, in order). Money is exact major units, never a float. */
export function exportCsv(s: TableState): string {
  const header = s.columns.map((f) => csvCell(f.label)).join(",");
  const body = visibleRows(s).map((row) => s.columns.map((f) => csvCell(plainCell(f, readCell(f, row)))).join(","));
  return `${[header, ...body].join("\r\n")}\r\n`;
}

/** What each money column of these rows comes to; null for a column that is not money, or has none. */
export function columnTotals(columns: readonly FieldDef[], rows: readonly Row[]): (MinorUnits | null)[] {
  return columns.map((f) => {
    const parts = f.kind === "money_minor" ? rows.flatMap((r) => { const v = r.values[f.key]; return v === null || v === undefined ? [] : [toMinor(v)];
      }) : [];
    return parts.length === 0 ? null : sumMinor(parts);
  });
}

/** A choice short enough to lay out as tabs: the status of a row, in up to five words. */
export const tabField = (columns: readonly FieldDef[]): FieldDef | null => columns.find((f) => isStatusField(f) && f.values.length <= 5) ?? null;
