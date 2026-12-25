// ledger-money-view core: signed integer minor units only. Rollups, status filters and the double-entry
// reconciliation delta are all bigint sums; no float is created anywhere.
import { assertNever, isIsoDate, periodOf, sumMinor, toMinor } from "../../contract/index.ts";
import type { CurrencyCode, FieldDef, MinorUnits, Row } from "../../contract/index.ts";

export type Period = "day" | "month" | "year";

export interface LedgerBinding {
  readonly amount: FieldDef;
  readonly status: FieldDef;
  readonly date: FieldDef;
  /** Transaction group: when bound, every group's lines must net to zero (double entry). */
  readonly txn: FieldDef | null;
  /** Immutable receipt id: present means the entry is sealed. */
  readonly receipt: FieldDef | null;
}

export interface LedgerState {
  readonly bind: LedgerBinding;
  readonly rows: readonly Row[];
  readonly statuses: readonly string[];
  readonly period: Period;
}

export type LedgerEvent =
  | { readonly type: "toggle-status"; readonly status: string }
  | { readonly type: "clear-status" }
  | { readonly type: "period"; readonly period: Period };

export interface Rollup {
  readonly period: string;
  readonly inflow: MinorUnits;
  readonly outflow: MinorUnits;
  readonly net: MinorUnits;
  readonly count: number;
}

export interface Reconciliation {
  readonly total: MinorUnits;
  /** Sum that should be zero: all lines (double entry) or 0n when there is no txn binding. */
  readonly delta: MinorUnits;
  readonly balanced: boolean;
  readonly unbalanced: readonly { readonly txn: string; readonly delta: MinorUnits }[];
}

export function createLedger(bind: LedgerBinding, rows: readonly Row[]): LedgerState {
  if (bind.amount.kind !== "money_minor") throw new TypeError("ledger amount must be a money_minor field");
  for (const r of rows) toMinor(r.values[bind.amount.key] ?? 0n); // fails closed on a float
  return { bind, rows, statuses: [], period: "month" };
}

export function reduceLedger(s: LedgerState, e: LedgerEvent): LedgerState {
  switch (e.type) {
    case "toggle-status":
      if (!s.bind.status.values.includes(e.status)) return s;
      return { ...s, statuses: s.statuses.includes(e.status) ? s.statuses.filter((x) => x !== e.status) : [...s.statuses, e.status] };
    case "clear-status":
      return { ...s, statuses: [] };
    case "period":
      return { ...s, period: e.period };
    default: return assertNever(e);
  }
}

export const amountOf = (s: LedgerState, r: Row): MinorUnits => toMinor(r.values[s.bind.amount.key] ?? 0n);

/** Entries the current status filter shows, newest first (stable on ties). */
export function visibleEntries(s: LedgerState): Row[] {
  const key = s.bind.status.key, dateKey = s.bind.date.key;
  return s.rows
    .filter((r) => s.statuses.length === 0 || s.statuses.includes(String(r.values[key] ?? "")))
    .map((row, i) => ({ row, i }))
    .toSorted((a, b) => {
      const da = String(a.row.values[dateKey] ?? ""), db = String(b.row.values[dateKey] ?? "");
      return da === db ? a.i - b.i : da < db ? 1 : -1;
    })
    .map((x) => x.row);
}

export function statusCounts(s: LedgerState): { status: string; count: number }[] {
  return s.bind.status.values.map((status) => ({ status, count: s.rows.filter((r) => r.values[s.bind.status.key] === status).length }));
}

/** Period rollup of the visible entries: inflow, outflow and net per bucket, oldest bucket first. */
export function rollup(s: LedgerState): Rollup[] {
  const buckets = new Map<string, { inflow: bigint; outflow: bigint; count: number }>();
  for (const r of visibleEntries(s)) {
    const d = r.values[s.bind.date.key];
    if (!isIsoDate(d)) continue;
    const key = periodOf(d, s.period);
    const b = buckets.get(key) ?? { inflow: 0n, outflow: 0n, count: 0 };
    const a = amountOf(s, r);
    if (a >= 0n) b.inflow += a; else b.outflow += a;
    b.count += 1;
    buckets.set(key, b);
  }
  return [...buckets.entries()]
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([period, b]) => ({ period, inflow: b.inflow as MinorUnits, outflow: b.outflow as MinorUnits, net: (b.inflow + b.outflow) as MinorUnits,
      count: b.count }));
}

export function totals(s: LedgerState): { inflow: MinorUnits; outflow: MinorUnits; net: MinorUnits; count: number } {
  const rows = rollup(s);
  return {
    inflow: sumMinor(rows.map((r) => r.inflow)),
    outflow: sumMinor(rows.map((r) => r.outflow)),
    net: sumMinor(rows.map((r) => r.net)),
    count: rows.reduce((n, r) => n + r.count, 0),
  };
}

/** Double-entry check over every line (not just the filtered view): each txn must net to zero. */
export function reconcile(s: LedgerState): Reconciliation {
  const total = sumMinor(s.rows.map((r) => amountOf(s, r)));
  const txn = s.bind.txn;
  if (txn === null) return { total, delta: 0n as MinorUnits, balanced: true, unbalanced: [] };
  const groups = new Map<string, bigint>();
  for (const r of s.rows) {
    const id = String(r.values[txn.key] ?? "");
    groups.set(id, (groups.get(id) ?? 0n) + amountOf(s, r));
  }
  const unbalanced = [...groups.entries()].filter(([, d]) => d !== 0n).toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([t, d]) => ({ txn: t,
    delta: d as MinorUnits }));
  return { total, delta: total, balanced: unbalanced.length === 0 && total === 0n, unbalanced };
}

export const isSealed = (s: LedgerState, r: Row): boolean => s.bind.receipt !== null && typeof r.values[s.bind.receipt.key] === "string" &&
  r.values[s.bind.receipt.key] !== "";

export const currencyOf = (s: LedgerState): CurrencyCode => {
  const c = s.bind.amount.currency;
  if (c === null) throw new TypeError("ledger amount field has no currency");
  return c;
};

/** How long a period's two bars are, in whole percent of the largest amount on show. */
export function barsOf(rows: readonly Rollup[]): { readonly in: number; readonly out: number }[] {
  const size = (n: bigint): bigint => (n < 0n ? -n : n);
  const most = rows.reduce((m, r) => [size(r.inflow), size(r.outflow)].reduce((a, b) => (b > a ? b : a), m), 0n);
  const share = (n: bigint): number => (most === 0n ? 0 : Number((size(n) * 100n + most / 2n) / most));
  return rows.map((r) => ({ in: share(r.inflow), out: share(r.outflow) }));
}
