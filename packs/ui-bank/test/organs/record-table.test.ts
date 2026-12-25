import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { columnTotals, createTable, csvCell, editRequest, exportCsv, reduceTable, renderRecordTable, tabField,
  visibleRows } from "../../packages/organs/index.ts";
import { defineField } from "../../packages/contract/index.ts";
import type { TableEvent, TableState } from "../../packages/organs/index.ts";
import { DEALS, F, cap, organInput, write } from "../../test-support/fixtures.ts";

const COLS = [F.name, F.client, F.stage, F.amount, F.seats, F.closesOn];
const run = (s: TableState, ...events: TableEvent[]): TableState => events.reduce(reduceTable, s);
const ids = (s: TableState): string[] => visibleRows(s).map((r) => r.id);

describe("record-table: sort, search, filter", () => {
  const t0 = createTable(COLS, DEALS, ["stage", "amount", "seats"]);
  it("click cycles asc -> desc -> off on bigint money (past 2^53)", () => {
    const asc = run(t0, { type: "sort", key: "amount", additive: false });
    assert.deepEqual(ids(asc), ["d3", "d1", "d4", "d2", "d5"]);
    const desc = run(asc, { type: "sort", key: "amount", additive: false });
    assert.deepEqual(ids(desc), ["d5", "d2", "d1", "d4", "d3"]);
    assert.deepEqual(run(desc, { type: "sort", key: "amount", additive: false }).sort, []);
  });
  it("shift-click adds a secondary key; ties stay stable", () => {
    const s = run(t0, { type: "sort", key: "client", additive: false }, { type: "sort", key: "amount", additive: true }, { type: "sort", key: "amount",
      additive: true });
    assert.deepEqual(s.sort, [{ key: "client", dir: "asc" }, { key: "amount", dir: "desc" }]);
    assert.deepEqual(ids(s), ["d2", "d4", "d3", "d5", "d1"]);
    const stable = run(t0, { type: "sort", key: "stage", additive: false });
    assert.deepEqual(ids(stable), ["d3", "d1", "d4", "d2", "d5"], "enum order then original order");
  });
  it("search matches display text and exact plain money; filters narrow by enum", () => {
    assert.deepEqual(ids(run(t0, { type: "search", query: "acme" })), ["d2", "d4"]);
    assert.deepEqual(ids(run(t0, { type: "search", query: "9,900.00" })), ["d2"]);
    assert.deepEqual(ids(run(t0, { type: "search", query: "2500.00" })), ["d1", "d4"]);
    assert.deepEqual(ids(run(t0, { type: "filter", key: "stage", values: ["active"] })), ["d1", "d4"]);
    assert.deepEqual(ids(run(t0, { type: "filter", key: "stage", values: ["active"] }, { type: "search", query: "roastery" })), ["d1"]);
    assert.equal(run(t0, { type: "sort", key: "nope", additive: false }), run(t0, { type: "sort", key: "nope", additive: false }));
  });
});

describe("record-table: a linked record is found, sorted and exported by its name", () => {
  const owner = defineField("owner", "ref", { ref: "person" });
  const rows = [
    { id: "a", values: { owner: "p-1" }, labels: { owner: "Zoe Moss" } },
    { id: "b", values: { owner: "p-2" }, labels: { owner: "Ada Lind" } },
  ];
  const t0 = createTable([owner], rows, ["owner"]);
  it("search, sort and CSV read the name, not the id", () => {
    assert.deepEqual(ids(run(t0, { type: "search", query: "zoe" })), ["a"]);
    assert.deepEqual(ids(run(t0, { type: "search", query: "p-1" })), []);
    assert.deepEqual(ids(run(t0, { type: "sort", key: "owner", additive: false })), ["b", "a"]);
    assert.equal(exportCsv(t0), "Owner\r\nZoe Moss\r\nAda Lind\r\n");
  });
  it("editing the link writes the id and drops the old name", () => {
    const s = run(t0, { type: "key", key: "Enter" }, { type: "edit-input", draft: "p-2" }, { type: "edit-commit" });
    assert.equal(s.outbox[0]?.value, "p-2");
    assert.deepEqual(s.rows[0], { id: "a", values: { owner: "p-2" }, labels: {} });
  });
});

describe("record-table: keyboard and inline edit", () => {
  const t0 = createTable(COLS, DEALS, ["stage", "amount"]);
  it("arrows move within bounds; Home/End jump columns", () => {
    let s = run(t0, { type: "key", key: "ArrowUp" }, { type: "key", key: "ArrowLeft" });
    assert.deepEqual(s.cursor, { row: 0, col: 0 });
    s = run(s, ...Array.from({ length: 9 }, (): TableEvent => ({ type: "key", key: "ArrowDown" })));
    assert.deepEqual(s.cursor, { row: 4, col: 0 });
    s = run(s, { type: "key", key: "End" });
    assert.deepEqual(s.cursor, { row: 4, col: 5 });
    s = run(s, { type: "key", key: "Home" }, { type: "key", key: "ArrowRight" });
    assert.deepEqual(s.cursor, { row: 4, col: 1 });
  });
  it("Enter edits only editable columns; Escape cancels", () => {
    const onName = run(t0, { type: "key", key: "Enter" });
    assert.equal(onName.editing, null, "name is not editable");
    const onAmount = run(t0, { type: "focus", row: 0, col: 3 }, { type: "key", key: "Enter" });
    assert.deepEqual(onAmount.editing, { rowId: "d1", field: "amount", draft: "2500.00", error: null });
    assert.equal(run(onAmount, { type: "key", key: "ArrowDown" }).editing?.field, "amount", "arrows belong to the input while editing");
    assert.equal(run(onAmount, { type: "key", key: "Escape" }).editing, null);
  });
  it("commit validates, updates the row and queues one idempotent write", () => {
    const editing = run(t0, { type: "focus", row: 0, col: 3 }, { type: "key", key: "Enter" });
    const bad = run(editing, { type: "edit-input", draft: "12.345" }, { type: "key", key: "Enter" });
    assert.match(bad.editing?.error ?? "", /2 decimal places/);
    assert.equal(bad.outbox.length, 0);
    const neg = run(editing, { type: "edit-input", draft: "-1" }, { type: "edit-commit" });
    assert.match(neg.editing?.error ?? "", /minimum/);
    const ok = run(editing, { type: "edit-input", draft: "$3,100.50" }, { type: "key", key: "Enter" });
    assert.equal(ok.editing, null);
    assert.equal(ok.rows.find((r) => r.id === "d1")?.values["amount"], 310050n);
    assert.equal(ok.outbox.length, 1);
    const cmd = ok.outbox[0];
    assert.ok(cmd !== undefined);
    assert.equal(cmd.previous, 250000n);
    assert.match(cmd.idempotencyKey, /^idem-edit-[0-9a-f]{16}$/);
    const again = run(t0, { type: "focus", row: 0, col: 3 }, { type: "key", key: "Enter" }, { type: "edit-input", draft: "3100.50" }, {
      type: "edit-commit" });
    assert.equal(again.outbox[0]?.idempotencyKey, cmd.idempotencyKey, "same edit, same key");
    const req = editRequest(cmd, "deal");
    assert.deepEqual(req, { method: "PATCH", path: "/deal/d1", headers: { "Content-Type": "application/json", "Idempotency-Key": cmd.idempotencyKey },
      body: '{"amount":"310050"}' });
    assert.equal(run(ok, { type: "ack", idempotencyKey: cmd.idempotencyKey }).outbox.length, 0);
  });
  it("an unchanged value queues nothing", () => {
    const s = run(t0, { type: "focus", row: 0, col: 2 }, { type: "key", key: "Enter" }, { type: "edit-commit" });
    assert.equal(s.outbox.length, 0);
  });
});

describe("record-table: CSV export", () => {
  it("neutralises formula injection, quotes per RFC 4180 and keeps money exact", () => {
    assert.equal(csvCell("=SUM(A1)"), "'=SUM(A1)");
    assert.equal(csvCell("+1"), "'+1");
    assert.equal(csvCell("@cmd"), "'@cmd");
    assert.equal(csvCell("-12.50"), "-12.50", "plain negative numbers stay numbers");
    assert.equal(csvCell("\tx"), "'\tx");
    assert.equal(csvCell('a "b", c'), '"a ""b"", c"');
    const csv = exportCsv(createTable(COLS, DEALS));
    const lines = csv.split("\r\n");
    assert.equal(lines[0], "Name,Client,Stage,Amount,Seats,Closes on");
    assert.ok(lines.includes("'=cmd|' /C calc'!A0,Formula Ltd,lead,0.00,0,"));
    assert.ok(lines.includes('"Big ""quoted"", deal",Roastery Co,lost,90071992547409.93,500,2027-01-31'));
    assert.ok(csv.endsWith("\r\n"));
  });
  it("exports what is shown, in shown order", () => {
    const s = run(createTable(COLS, DEALS), { type: "search", query: "acme" }, { type: "sort", key: "amount", additive: false });
    assert.deepEqual(exportCsv(s).trim().split("\r\n").slice(1).map((l) => l.split(",")[0]), ["Acme pilot", "Acme renewal"]);
  });
});

describe("record-table: HTML", () => {
  it("renders a sortable grid with card-stack labels and capability-gated editing", () => {
    const withWrite = renderRecordTable(organInput({ editable: ["amount"], actions: [write("save", "deal:update")],
      grants: new Set([cap("deal:update")]) }));
    assert.match(withWrite, /data-organ="record-table"/);
    assert.match(withWrite, /role="grid"/);
    assert.match(withWrite, /aria-sort="none"/);
    assert.match(withWrite, /data-label="Amount"/);
    assert.match(withWrite, /data-sort-value="9007199254740993"/);
    assert.match(withWrite, /data-editable="true"/);
    assert.match(withWrite, /@media|data-export="csv"/);
    const noGrant = renderRecordTable(organInput({ editable: ["amount"], actions: [write("save", "deal:update")] }));
    assert.doesNotMatch(noGrant, /data-editable="true"/, "no capability, no edit affordance");
  });
  it("escapes hostile cell text", () => {
    const html = renderRecordTable(organInput({ rows: [{ id: "x", values: { name: "<img src=x onerror=alert(1)>" } }] }));
    assert.doesNotMatch(html, /<img src=x/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  });
});

describe("record-table: tabs and totals", () => {
  it("lays a short status out as tabs with their counts, and nothing else", () => {
    assert.equal(tabField([F.name, F.stage])?.key, "stage");
    assert.equal(tabField([F.name, defineField("kind", "enum", { values: ["a", "b"] })]), null, "a choice that is not a status stays a list");
    assert.equal(tabField([defineField("status", "enum", { values: ["a", "b", "c", "d", "e", "f"] })]), null, "six words do not fit");
    const html = renderRecordTable(organInput({}));
    assert.deepEqual([...html.matchAll(/data-tab-value="(\w*)"[^>]*>\w+ <span[^>]*>(\d+)</g)].map((m) => `${m[1]}:${
      m[2]}`), [":5", "lead:1", "active:2", "won:1", "lost:1"]);
  });
  it("adds money up to the last unit, and leaves counts alone", () => {
    assert.deepEqual(columnTotals([F.name, F.amount, F.seats], DEALS), [null, 9007199256230993n, null]);
    assert.deepEqual(columnTotals([F.amount], []), [null]);
    assert.match(renderRecordTable(organInput({})), /<tfoot>[\s\S]*data-total-of="amount" data-minor="9007199256230993"/);
  });
});
