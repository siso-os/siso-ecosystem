import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { defineField } from "../../packages/contract/index.ts";
import { createDrawer, initials, recordColumns, reduceDrawer, relatedRows, renderDrawer, trapFocus } from "../../packages/organs/index.ts";
import type { DrawerEvent, DrawerState } from "../../packages/organs/index.ts";
import { DEALS, F, cap, organInput, read, row, write } from "../../test-support/fixtures.ts";

const run = (s: DrawerState, ...events: DrawerEvent[]): DrawerState => events.reduce(reduceDrawer, s);
const d1 = DEALS[0] ?? row("d1", {});

describe("entity-detail-drawer: lifecycle", () => {
  const s0 = createDrawer(["fields", "orders", "notes"]);
  it("open -> loading -> ready, remembering where focus returns", () => {
    const loading = run(s0, { type: "open", rowId: "d1", trigger: "open-d1" });
    assert.equal(loading.status, "loading");
    assert.equal(loading.returnFocus, "open-d1");
    const ready = run(loading, { type: "loaded", rowId: "d1", row: d1 });
    assert.equal(ready.status, "ready");
    assert.equal(ready.row, d1);
  });
  it("explicit empty and error states", () => {
    assert.equal(run(s0, { type: "open", rowId: "d9", trigger: "t" }, { type: "loaded", rowId: "d9", row: null }).status, "empty");
    const err = run(s0, { type: "open", rowId: "d1", trigger: "t" }, { type: "failed", rowId: "d1", error: "timeout" });
    assert.equal(err.status, "error");
    assert.equal(err.error, "timeout");
  });
  it("a stale response never overwrites a newer open", () => {
    const s = run(s0, { type: "open", rowId: "d1", trigger: "a" }, { type: "open", rowId: "d2", trigger: "b" }, { type: "loaded", rowId: "d1", row: d1 });
    assert.equal(s.status, "loading");
    assert.equal(s.rowId, "d2");
    assert.equal(run(s, { type: "failed", rowId: "d1", error: "x" }).status, "loading");
  });
  it("Escape and close return to closed and reset the tab", () => {
    const open = run(s0, { type: "open", rowId: "d1", trigger: "a" }, { type: "loaded", rowId: "d1", row: d1 }, { type: "select-tab", tab: "notes" });
    assert.equal(open.tab, "notes");
    const closed = run(open, { type: "key", key: "Escape" });
    assert.equal(closed.status, "closed");
    assert.equal(closed.tab, "fields");
    assert.equal(run(closed, { type: "close" }), closed, "closing a closed drawer is a no-op");
  });
  it("tab keys wrap; unknown tabs are ignored", () => {
    const s = run(s0, { type: "tab-key", key: "ArrowLeft" });
    assert.equal(s.tab, "notes");
    assert.equal(run(s, { type: "tab-key", key: "ArrowRight" }).tab, "fields");
    assert.equal(run(s, { type: "tab-key", key: "Home" }).tab, "fields");
    assert.equal(run(s0, { type: "tab-key", key: "End" }).tab, "notes");
    assert.equal(run(s0, { type: "select-tab", tab: "ghost" }).tab, "fields");
  });
});

describe("entity-detail-drawer: focus trap and relations", () => {
  it("Tab and Shift+Tab wrap at both ends", () => {
    assert.equal(trapFocus(3, 2, false), 0);
    assert.equal(trapFocus(3, 0, true), 2);
    assert.equal(trapFocus(3, 1, false), 2);
    assert.equal(trapFocus(3, -1, false), 0);
    assert.equal(trapFocus(3, -1, true), 2);
    assert.equal(trapFocus(0, 0, false), -1);
  });
  it("relatedRows follows the ref field", () => {
    const orders = [row("o1", { deal: "d1" }), row("o2", { deal: "d2" }), row("o3", { deal: "d1" })];
    assert.deepEqual(relatedRows(orders, "deal", "d1").map((r) => r.id), ["o1", "o3"]);
  });
});

describe("entity-detail-drawer: HTML", () => {
  const dealRef = defineField("deal", "ref", { ref: "deal" });
  const label = defineField("label", "string");
  const html = renderDrawer(organInput({
    columns: [F.name, F.client, F.amount],
    sections: [{ id: "summary", title: "Summary", fields: [F.name, F.stage] }, { id: "money", title: "Money", fields: [F.amount] }],
    relations: [{ id: "orders", label: "Orders", via: dealRef, columns: [label], rows: [row("o1", { deal: "d1", label: "First order" })] }],
    actions: [read("email", "deal:get"), write("archive", "deal:delete", { reversibility: "one_way_door" })],
    grants: new Set([cap("deal:get")]),
  }));
  it("is an accessible modal dialog with explicit states", () => {
    assert.match(html, /role="dialog" aria-modal="true" hidden/);
    assert.match(html, /aria-labelledby="deals-drawer-title"/);
    for (const st of ["loading", "empty", "error"]) assert.match(html, new RegExp(`data-state="${st}"`));
    assert.match(html, /aria-haspopup="dialog"/);
  });
  it("renders field groups and relation tabs per record", () => {
    assert.match(html, /<template data-detail-for="d1">/);
    assert.match(html, /role="tablist"/);
    assert.match(html, /role="tab" id="deals-d1-tab-orders"/);
    assert.match(html, /First order/);
    assert.match(html, /No orders yet\./, "records with no related rows show an empty state");
    assert.match(html, /<h3 id="deals-d1-sec-money">Money<\/h3>/);
  });
  it("gates actions by capability with a visible reason", () => {
    assert.match(html, /data-action="email"[^>]*data-testid="deals-action-email">/);
    assert.match(html, /data-action="archive"[^>]*aria-disabled="true" title="Needs capability deal:delete"/);
  });
});

describe("entity-detail-drawer: the list", () => {
  it("puts figures at the right and gives a name its initials", () => {
    const c = recordColumns([F.name, F.amount, F.client, F.seats]);
    assert.deepEqual([c.title?.key, c.words.map((f) => f.key), c.figures.map((f) => f.key)], ["name", ["client"], ["amount", "seats"]]);
    assert.deepEqual(["Quill and Compass", "The Kaplan family", "R. Vance", "élan", "F-3391", "—"].map(initials), ["QC", "KF", "RV", "É", "F3", ""]);
  });
});
