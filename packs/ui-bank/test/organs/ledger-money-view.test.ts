import { describe, it } from "node:test";
import assert from "node:assert/strict";
import decimalMoney from "../fixtures/decimal-money.json" with { type: "json" };
import { defineField } from "../../packages/contract/index.ts";
import { barsOf, createLedger, isSealed, reconcile, reduceLedger, renderLedger, rollup, statusCounts, totals,
  visibleEntries } from "../../packages/organs/index.ts";
import type { LedgerBinding, LedgerEvent, LedgerState } from "../../packages/organs/index.ts";
import { USD, organInput, row } from "../../test-support/fixtures.ts";

const amount = defineField("amount", "money_minor", { currency: USD, required: true });
const status = defineField("status", "enum", { values: ["pending", "cleared", "reversed"] });
const date = defineField("date", "date");
const txn = defineField("txn", "string");
const receipt = defineField("receipt", "string");
const memo = defineField("memo", "string");
const BIND: LedgerBinding = { amount, status, date, txn, receipt };

const LINES = [
  row("a1", { txn: "t1", date: "2026-10-03", amount: 185000n, status: "cleared", receipt: "rcpt-1", memo: "Invoice paid" }),
  row("a2", { txn: "t1", date: "2026-10-03", amount: -185000n, status: "cleared", receipt: "rcpt-1", memo: "Receivable" }),
  row("a3", { txn: "t2", date: "2026-11-10", amount: 10n, status: "pending", receipt: null, memo: "0.10" }),
  row("a4", { txn: "t2", date: "2026-11-10", amount: 20n, status: "pending", receipt: "", memo: "0.20" }),
  row("a5", { txn: "t2", date: "2026-11-11", amount: -30n, status: "pending", receipt: null, memo: "-0.30" }),
  row("a6", { txn: "t3", date: "2027-01-02", amount: 9007199254740993n, status: "reversed", receipt: null, memo: "huge" }),
  row("a7", { txn: "t3", date: "2027-01-02", amount: -9007199254740990n, status: "reversed", receipt: null, memo: "huge" }),
];
const run = (s: LedgerState, ...events: LedgerEvent[]): LedgerState => events.reduce(reduceLedger, s);

describe("ledger-money-view: integer money", () => {
  const s0 = createLedger(BIND, LINES);
  it("0.10 + 0.20 - 0.30 nets to exactly zero (no float drift)", () => {
    const nov = rollup(s0).find((r) => r.period === "2026-11");
    assert.deepEqual(nov, { period: "2026-11", inflow: 30n, outflow: -30n, net: 0n, count: 3 });
  });
  it("totals stay exact past 2^53", () => {
    const t = totals(s0);
    assert.equal(t.inflow, 185000n + 30n + 9007199254740993n);
    assert.equal(t.outflow, -185000n - 30n - 9007199254740990n);
    assert.equal(t.net, 3n);
    assert.equal(t.count, 7);
  });
  it("refuses float amounts outright", () => {
    assert.ok(Number.isFinite(decimalMoney) && !Number.isInteger(decimalMoney));
    assert.throws(() => createLedger(BIND, [row("f", { amount: decimalMoney, status: "cleared", date: "2026-01-01" })]), /not integer minor units/);
    assert.throws(() => createLedger({ ...BIND, amount: defineField("amount", "int") }, LINES), /money_minor/);
  });
});

describe("ledger-money-view: rollup, filters, reconciliation", () => {
  const s0 = createLedger(BIND, LINES);
  it("rolls up by day, month and year, oldest first", () => {
    assert.deepEqual(rollup(s0).map((r) => r.period), ["2026-10", "2026-11", "2027-01"]);
    assert.deepEqual(rollup(run(s0, { type: "period", period: "year" })).map((r) => r.period), ["2026", "2027"]);
    assert.equal(rollup(run(s0, { type: "period", period: "day" })).length, 4);
  });
  it("status pills toggle, count and clear", () => {
    assert.deepEqual(statusCounts(s0), [{ status: "pending", count: 3 }, { status: "cleared", count: 2 }, { status: "reversed", count: 2 }]);
    const cleared = run(s0, { type: "toggle-status", status: "cleared" });
    assert.deepEqual(visibleEntries(cleared).map((r) => r.id), ["a1", "a2"]);
    assert.equal(totals(cleared).net, 0n);
    assert.deepEqual(run(cleared, { type: "toggle-status", status: "cleared" }).statuses, []);
    assert.deepEqual(run(cleared, { type: "toggle-status", status: "bogus" }).statuses, ["cleared"]);
    assert.deepEqual(run(cleared, { type: "clear-status" }).statuses, []);
    assert.equal(visibleEntries(s0)[0]?.id, "a6", "newest first");
  });
  it("double entry: unbalanced transactions surface the exact delta", () => {
    const r = reconcile(s0);
    assert.equal(r.balanced, false);
    assert.equal(r.delta, 3n);
    assert.deepEqual(r.unbalanced, [{ txn: "t3", delta: 3n }]);
    const balanced = reconcile(createLedger(BIND, LINES.slice(0, 5)));
    assert.equal(balanced.balanced, true);
    assert.equal(balanced.delta, 0n);
    assert.equal(reconcile(createLedger({ ...BIND, txn: null }, LINES)).balanced, true, "no txn binding: nothing to reconcile");
  });
  it("sealed receipts are immutable badges only when a receipt id exists", () => {
    assert.equal(isSealed(s0, LINES[0] ?? row("x", {})), true);
    assert.equal(isSealed(s0, LINES[3] ?? row("x", {})), false, "empty string is not a receipt");
    assert.equal(isSealed({ ...s0, bind: { ...BIND, receipt: null } }, LINES[0] ?? row("x", {})), false);
  });
});

describe("ledger-money-view: HTML", () => {
  it("renders strip, pills, rollup, entries with data-minor and the recon indicator", () => {
    const html = renderLedger(organInput({ rows: LINES, columns: [date, txn, memo, amount, status, receipt], bind: { amount, status, date, txn,
      receipt } }));
    assert.match(html, /data-organ="ledger-money-view"/);
    assert.match(html, /data-total="net"><span class="ui-num ui-tone-positive" data-minor="3">\$0\.03<\/span>/);
    assert.match(html, /data-status-pill="cleared"/);
    assert.match(html, /aria-pressed="false"/);
    assert.match(html, /data-recon data-balanced="false"/);
    assert.match(html, /data-sealed="true"/);
    assert.match(html, /data-minor="9007199254740993"/);
    assert.match(html, /data-currency="USD" data-digits="2"/);
    assert.doesNotMatch(html, /NaN|undefined|e\+/);
  });
});

describe("ledger: bars", () => {
  it("draws every period to one scale", () => {
    const s = createLedger(BIND, [row("a", { date: "2026-10-01", amount: 10000n, status: "cleared" }), row("b", { date: "2026-10-02", amount: -5000n,
      status: "cleared" }), row("c", { date: "2026-11-02", amount: 2500n, status: "cleared" })]);
    assert.deepEqual(barsOf(rollup(s)), [{ in: 100, out: 50 }, { in: 25, out: 0 }]);
    assert.deepEqual(barsOf([]), []);
  });
});
