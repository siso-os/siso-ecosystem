// entity-detail-drawer core: open/close/load lifecycle with explicit loading, empty and error states,
// tab selection and the focus-trap arithmetic a host app wires to the DOM.
import { assertNever } from "../../contract/index.ts";
import type { Row } from "../../contract/index.ts";

export type DrawerStatus = "closed" | "loading" | "ready" | "empty" | "error";

export interface DrawerState {
  readonly status: DrawerStatus;
  readonly rowId: string | null;
  readonly row: Row | null;
  readonly tab: string;
  readonly tabs: readonly string[];
  readonly error: string | null;
  /** Where focus returns when the drawer closes (the trigger's test id). */
  readonly returnFocus: string | null;
}

export type DrawerEvent =
  | { readonly type: "open"; readonly rowId: string; readonly trigger: string }
  | { readonly type: "loaded"; readonly rowId: string; readonly row: Row | null }
  | { readonly type: "failed"; readonly rowId: string; readonly error: string }
  | { readonly type: "select-tab"; readonly tab: string }
  | { readonly type: "tab-key"; readonly key: "ArrowLeft" | "ArrowRight" | "Home" | "End" }
  | { readonly type: "key"; readonly key: "Escape" }
  | { readonly type: "close" };

export function createDrawer(tabs: readonly string[]): DrawerState {
  const first = tabs[0] ?? "fields";
  return { status: "closed", rowId: null, row: null, tab: first, tabs: tabs.length > 0 ? tabs : [first], error: null, returnFocus: null };
}

const closed = (s: DrawerState): DrawerState => ({ ...s, status: "closed", rowId: null, row: null, error: null, tab: s.tabs[0] ?? s.tab });

export function reduceDrawer(s: DrawerState, e: DrawerEvent): DrawerState {
  switch (e.type) {
    case "open":
      return { ...s, status: "loading", rowId: e.rowId, row: null, error: null, tab: s.tabs[0] ?? s.tab, returnFocus: e.trigger };
    case "loaded":
      if (s.status !== "loading" || e.rowId !== s.rowId) return s; // a stale response never overwrites a newer open
      return e.row === null ? { ...s, status: "empty" } : { ...s, status: "ready", row: e.row };
    case "failed":
      if (s.status !== "loading" || e.rowId !== s.rowId) return s;
      return { ...s, status: "error", error: e.error };
    case "select-tab":
      return s.tabs.includes(e.tab) ? { ...s, tab: e.tab } : s;
    case "tab-key": {
      const i = s.tabs.indexOf(s.tab), n = s.tabs.length;
      const next = e.key === "Home" ? 0 : e.key === "End" ? n - 1 : e.key === "ArrowRight" ? (i + 1) % n : (i - 1 + n) % n;
      return { ...s, tab: s.tabs[next] ?? s.tab };
    }
    case "key":
    case "close":
      return s.status === "closed" ? s : closed(s);
    default: return assertNever(e);
  }
}

/** Focus trap: the next focus index inside the dialog for Tab / Shift+Tab, wrapping at both ends. */
export function trapFocus(count: number, current: number, backwards: boolean): number {
  if (count <= 0) return -1;
  if (current < 0 || current >= count) return backwards ? count - 1 : 0;
  return backwards ? (current - 1 + count) % count : (current + 1) % count;
}

/** Rows of a related entity that point at `id` through the `via` ref field. */
export function relatedRows(rows: readonly Row[], viaKey: string, id: string): Row[] {
  return rows.filter((r) => r.values[viaKey] === id);
}
