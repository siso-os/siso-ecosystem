import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { defineField } from "../../packages/contract/index.ts";
import { counts, createQueue, decisionRequest, diffLines, reduceQueue, renderApprovalQueue, toItem } from "../../packages/organs/index.ts";
import type { ApprovalEvent, ApprovalItem, ApprovalState } from "../../packages/organs/index.ts";
import { USD, cap, organInput, row, write } from "../../test-support/fixtures.ts";

const ITEMS: readonly ApprovalItem[] = [
  { id: "q1", title: "Raise retainer", reversibility: "money", before: "a\nb", after: "a\nc" },
  { id: "q2", title: "Rename folder", reversibility: "reversible", before: "x", after: "y" },
  { id: "q3", title: "Delete archive", reversibility: "one_way_door", before: "14 projects", after: "deleted" },
];
const run = (s: ApprovalState, ...events: ApprovalEvent[]): ApprovalState => events.reduce(reduceQueue, s);

describe("approval-queue: decisions", () => {
  const s0 = createQueue(ITEMS);
  it("reject requires a real reason", () => {
    const blank = run(s0, { type: "reject", itemId: "q2", reason: "   " });
    assert.equal(blank.decisions.length, 0);
    assert.match(blank.error?.message ?? "", /reason of at least 4/);
    const ok = run(s0, { type: "reject", itemId: "q2", reason: "  not now, after launch  " });
    assert.equal(ok.decisions[0]?.reason, "not now, after launch");
    assert.equal(ok.error, null);
  });
  it("a one-way door needs an explicit confirmation", () => {
    const unconfirmed = run(s0, { type: "approve", itemId: "q3", confirmed: false });
    assert.equal(unconfirmed.decisions.length, 0);
    assert.equal(unconfirmed.confirming, "q3");
    const confirmed = run(unconfirmed, { type: "approve", itemId: "q3", confirmed: true });
    assert.equal(confirmed.decisions[0]?.verdict, "approve");
    assert.match(run(confirmed, { type: "undo", itemId: "q3" }).error?.message ?? "", /cannot be reopened/);
  });
  it("each item is decided once; reversible decisions can be reopened", () => {
    const s = run(s0, { type: "approve", itemId: "q1", confirmed: false }, { type: "approve", itemId: "q1", confirmed: false }, { type: "reject",
      itemId: "q1", reason: "changed my mind" });
    assert.equal(s.decisions.length, 1);
    assert.equal(run(s, { type: "undo", itemId: "q1" }).decisions.length, 0);
    assert.equal(run(s0, { type: "approve", itemId: "ghost", confirmed: true }), s0);
  });
  it("the batch counter tracks pending, approved and rejected", () => {
    const s = run(s0, { type: "approve", itemId: "q1", confirmed: false }, { type: "reject", itemId: "q2", reason: "no thanks" });
    assert.deepEqual(counts(s), { total: 3, pending: 1, approved: 1, rejected: 1 });
  });
  it("decisions carry deterministic Idempotency-Keys and typed requests", () => {
    const a = run(s0, { type: "reject", itemId: "q2", reason: "dupe" }).decisions[0];
    const b = run(s0, { type: "reject", itemId: "q2", reason: "dupe" }).decisions[0];
    const c = run(s0, { type: "reject", itemId: "q2", reason: "other" }).decisions[0];
    assert.ok(a !== undefined && b !== undefined && c !== undefined);
    assert.equal(a.idempotencyKey, b.idempotencyKey);
    assert.notEqual(a.idempotencyKey, c.idempotencyKey);
    assert.deepEqual(decisionRequest(a, "approval"), { method: "POST", path: "/approval/q2/reject", headers: { "Content-Type": "application/json",
      "Idempotency-Key": a.idempotencyKey }, body: '{"reason":"dupe"}' });
  });
});

describe("approval-queue: diff and HTML", () => {
  it("diffLines is an LCS line diff", () => {
    assert.deepEqual(diffLines("a\nb\nc", "a\nc\nd"), [{ op: "same", text: "a" }, { op: "del", text: "b" }, { op: "same", text: "c" }, { op: "add",
      text: "d" }]);
    assert.deepEqual(diffLines("", "x"), [{ op: "add", text: "x" }]);
    assert.deepEqual(diffLines("x", "x"), [{ op: "same", text: "x" }]);
  });
  it("toItem refuses unknown reversibility", () => {
    assert.throws(() => toItem(row("z", { t: "x", r: "maybe", b: "", a: "" }), { title: "t", reversibility: "r", before: "b", after: "a" }),
      /reversibility/);
  });
  it("renders badges, side-by-side diff, confirm box, reason box and the counter", () => {
    const subject = defineField("subject", "string"), rev = defineField("rev", "enum", { values: ["reversible", "money", "one_way_door"] });
    const before = defineField("before", "string"), after = defineField("after", "string"), amount = defineField("amount", "money_minor", {
      currency: USD });
    const rows = ITEMS.map((i) => row(i.id, { subject: i.title, rev: i.reversibility, before: i.before, after: i.after, amount: 450000n }));
    const html = renderApprovalQueue(organInput({
      rows, columns: [amount], bind: { title: subject, reversibility: rev, before, after },
      actions: [write("approve", "approval:update"), write("reject", "approval:update")], grants: new Set([cap("approval:update")]),
    }));
    assert.match(html, /data-organ="approval-queue"/);
    for (const b of ["Easy to undo", "Moves money", "Cannot be undone"]) assert.match(html, new RegExp(`>${b}<`));
    assert.match(html, /class="ui-diff-del"><span class="ui-sr">removed: <\/span>b</);
    assert.match(html, /class="ui-diff-add"><span class="ui-sr">added: <\/span>c</);
    assert.equal((html.match(/data-confirm/g) ?? []).length, 1, "only the one-way door asks for confirmation");
    assert.match(html, /data-reason minlength="4"/);
    assert.match(html, /<span data-count="pending">3<\/span> pending/);
    assert.match(html, /\$4,500\.00/);
    const locked = renderApprovalQueue(organInput({ rows, columns: [], bind: { title: subject, reversibility: rev, before, after },
      actions: [write("approve", "approval:update"), write("reject", "approval:update")] }));
    assert.match(locked, /data-decide="approve"[^>]*aria-disabled="true"/);
  });
});
