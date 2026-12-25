// approval-queue core: human-in-the-loop decisions. Reject needs a reason, a one-way door needs an explicit
// confirmation, and every decision becomes one idempotent command keyed by item, verdict and reason.
import { assertNever, idempotencyKey } from "../../contract/index.ts";
import type { Row } from "../../contract/index.ts";
import { REVERSIBILITY } from "../shared.core.ts";
import type { Reversibility } from "../shared.core.ts";

export interface ApprovalItem {
  readonly id: string;
  readonly title: string;
  readonly reversibility: Reversibility;
  readonly before: string;
  readonly after: string;
}

export interface Decision {
  readonly itemId: string;
  readonly verdict: "approve" | "reject";
  readonly reason: string;
  readonly idempotencyKey: string;
}

export interface ApprovalState {
  readonly items: readonly ApprovalItem[];
  readonly decisions: readonly Decision[];
  readonly confirming: string | null;
  readonly error: { readonly itemId: string; readonly message: string } | null;
}

export type ApprovalEvent =
  | { readonly type: "approve"; readonly itemId: string; readonly confirmed: boolean }
  | { readonly type: "reject"; readonly itemId: string; readonly reason: string }
  | { readonly type: "undo"; readonly itemId: string };

export const MIN_REASON = 4;

export function toItem(row: Row, keys: { title: string; reversibility: string; before: string; after: string }): ApprovalItem {
  const r = row.values[keys.reversibility];
  const reversibility = REVERSIBILITY.find((x) => x === r);
  if (reversibility === undefined) throw new TypeError(`${row.id}: reversibility must be ${REVERSIBILITY.join("|")}`);
  return { id: row.id, title: String(row.values[keys.title] ?? row.id), reversibility, before: String(row.values[keys.before] ?? ""),
    after: String(row.values[keys.after] ?? "") };
}

export function createQueue(items: readonly ApprovalItem[]): ApprovalState {
  return { items, decisions: [], confirming: null, error: null };
}

const decided = (s: ApprovalState, id: string): boolean => s.decisions.some((d) => d.itemId === id);

export function reduceQueue(s: ApprovalState, e: ApprovalEvent): ApprovalState {
  const item = s.items.find((i) => i.id === e.itemId);
  if (item === undefined) return s;
  switch (e.type) {
    case "approve": {
      if (decided(s, item.id)) return s;
      if (item.reversibility === "one_way_door" && !e.confirmed) {
        return { ...s, confirming: item.id, error: { itemId: item.id, message: "This cannot be undone. Confirm to approve." } };
      }
      const d: Decision = { itemId: item.id, verdict: "approve", reason: "", idempotencyKey: idempotencyKey("decision", { item: item.id,
        verdict: "approve" }) };
      return { ...s, decisions: [...s.decisions, d], confirming: null, error: null };
    }
    case "reject": {
      if (decided(s, item.id)) return s;
      const reason = e.reason.trim();
      if (reason.length < MIN_REASON) return { ...s, error: { itemId: item.id,
        message: `A reason of at least ${MIN_REASON} characters is required to reject.` } };
      const d: Decision = { itemId: item.id, verdict: "reject", reason, idempotencyKey: idempotencyKey("decision", { item: item.id, verdict: "reject",
        reason }) };
      return { ...s, decisions: [...s.decisions, d], confirming: null, error: null };
    }
    case "undo": {
      // A decision on a one-way door is final once recorded; only reversible and money items can be reopened here.
      if (item.reversibility === "one_way_door") return { ...s, error: { itemId: item.id, message: "One-way-door decisions cannot be reopened." } };
      return { ...s, decisions: s.decisions.filter((d) => d.itemId !== item.id), error: null };
    }
    default: return assertNever(e);
  }
}

export function counts(s: ApprovalState): { total: number; pending: number; approved: number; rejected: number } {
  const approved = s.decisions.filter((d) => d.verdict === "approve").length;
  const rejected = s.decisions.filter((d) => d.verdict === "reject").length;
  return { total: s.items.length, pending: s.items.length - approved - rejected, approved, rejected };
}

export type DiffOp = { readonly op: "same" | "add" | "del"; readonly text: string };

/** Line diff by longest common subsequence: deterministic, O(n*m), meant for short change summaries. */
export function diffLines(before: string, after: string): DiffOp[] {
  const a = before === "" ? [] : before.split("\n"), b = after === "" ? [] : after.split("\n");
  const n = a.length, m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => Array.from({ length: m + 1 }, () => 0));
  for (let i = n - 1; i >= 0; i--) {
    const row = lcs[i], below = lcs[i + 1];
    if (row === undefined || below === undefined) continue;
    for (let j = m - 1; j >= 0; j--) row[j] = a[i] === b[j] ? (below[j + 1] ?? 0) + 1 : Math.max(below[j] ?? 0, row[j + 1] ?? 0);
  }
  const out: DiffOp[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    const ai = a[i] ?? "", bj = b[j] ?? "";
    if (ai === bj) { out.push({ op: "same", text: ai }); i++; j++; }
    else if ((lcs[i + 1]?.[j] ?? 0) >= (lcs[i]?.[j + 1] ?? 0)) { out.push({ op: "del", text: ai }); i++; }
    else { out.push({ op: "add", text: bj }); j++; }
  }
  for (; i < n; i++) out.push({ op: "del", text: a[i] ?? "" });
  for (; j < m; j++) out.push({ op: "add", text: b[j] ?? "" });
  return out;
}

/** HTTP-shaped request for a decision; the Idempotency-Key makes a double click or retry harmless. */
export function decisionRequest(d: Decision, entity: string): { method: "POST"; path: string; headers: Record<string, string>; body: string } {
  return {
    method: "POST",
    path: `/${entity}/${encodeURIComponent(d.itemId)}/${d.verdict}`,
    headers: { "Content-Type": "application/json", "Idempotency-Key": d.idempotencyKey },
    body: JSON.stringify(d.verdict === "reject" ? { reason: d.reason } : {}),
  };
}
