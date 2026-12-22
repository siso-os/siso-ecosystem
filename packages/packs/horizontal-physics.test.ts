// Standalone on purpose: it imports only the module beside it and node, so it travels with the module into a client repo.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  assertApproved, can, createUnitOfWork, emptyLedger, MoneyError, newApproval, PhysicsError, postEntry, transition, trialBalance,
  UnbalancedEntryError, validateRoles,
} from "./horizontal-physics.ts";
import type { ApprovalActor, JournalEntry, Ledger, LedgerLine } from "./horizontal-physics.ts";

const FLOAT_MONEY = Number("7.2");

describe("horizontal physics", () => {
  const sale = (id: string, total: number): { id: string; currency: string; lines: { account: string; debitMinor?: number; creditMinor?: number }[] } => ({
    id, currency: "GBP",
    lines: [{ account: "cash", debitMinor: total }, { account: "revenue", creditMinor: total - 100 }, { account: "vat", creditMinor: 100 }],
  });

  test("double-entry ledger: balanced entries post, sum(debits) === sum(credits), immutable", () => {
    const l0 = emptyLedger("GBP");
    const l1 = postEntry(l0, sale("e1", 720));
    const l2 = postEntry(l1, { id: "e2", currency: "GBP", lines: [{ account: "revenue", debitMinor: 620 }, { account: "cash", creditMinor: 620 }] });
    assert.equal(trialBalance(l2), 0);
    assert.equal(l2.balances.get("cash"), 100);
    assert.equal(l2.balances.get("vat"), -100);
    assert.equal(l0.entries.length, 0);
    assert.equal(l1.entries.length, 1);
  });

  test("unbalanced entries, float money and malformed lines throw", () => {
    const l0: Ledger = emptyLedger("GBP");
    assert.throws(() => postEntry(l0, { id: "u", currency: "GBP", lines: [{ account: "cash", debitMinor: 720 }, { account: "revenue", creditMinor: 719 }] }),
      (e: unknown) => e instanceof UnbalancedEntryError && /debits 720 !== credits 719/.test(e.message));
    assert.throws(
      () => postEntry(l0, {
        id: "f", currency: "GBP",
        lines: [{ account: "cash", debitMinor: FLOAT_MONEY }, { account: "revenue", creditMinor: FLOAT_MONEY }],
      }),
      (e: unknown) => e instanceof MoneyError && /float money rejected \(7\.2\)/.test(e.message),
    );
    const two = (id: string, a: LedgerLine, b: LedgerLine): JournalEntry => ({ id, currency: "GBP", lines: [a, b] });
    assert.throws(() => postEntry(l0, two("n", { account: "cash", debitMinor: -5 }, { account: "revenue", creditMinor: -5 })), MoneyError);
    assert.throws(() => postEntry(l0, two("b", { account: "cash", debitMinor: 5, creditMinor: 5 }, { account: "r", creditMinor: 0 })), UnbalancedEntryError);
    assert.throws(() => postEntry(l0, { id: "one", currency: "GBP", lines: [{ account: "cash", debitMinor: 5 }] }), UnbalancedEntryError);
    assert.throws(() => postEntry(l0, { ...sale("c", 720), currency: "EUR" }), MoneyError);
    assert.throws(() => postEntry(postEntry(l0, sale("d", 720)), sale("d", 720)), (e: unknown) => e instanceof PhysicsError && e.code === "DUPLICATE_ENTRY");
    assert.throws(() => postEntry(l0, two("big", { account: "a", debitMinor: 2 ** 53 }, { account: "b", creditMinor: 2 ** 53 })), MoneyError);
    assert.throws(() => emptyLedger("pounds"), MoneyError);
  });

  test("capability RBAC: deny by default, <pack>.* wildcard, explicit deny wins", () => {
    const roles = {
      CAFE_OPS_OWNER: { grants: ["cafe-ops.*"] },
      CAFE_OPS_BARISTA: { grants: ["cafe-ops.read", "cafe-ops.write"] },
      CAFE_OPS_TRAINEE: { grants: ["cafe-ops.*"], denies: ["cafe-ops.refund"] },
    };
    assert.deepEqual(validateRoles(roles), []);
    assert.equal(can(roles, ["CAFE_OPS_OWNER"], "cafe-ops.refund"), true);
    assert.equal(can(roles, ["CAFE_OPS_BARISTA"], "cafe-ops.refund"), false);
    assert.equal(can(roles, ["CAFE_OPS_TRAINEE"], "cafe-ops.write"), true);
    assert.equal(can(roles, ["CAFE_OPS_TRAINEE", "CAFE_OPS_OWNER"], "cafe-ops.refund"), false);
    assert.equal(can(roles, [], "cafe-ops.read"), false);
    assert.equal(can(roles, ["GHOST", "toString", "__proto__"], "cafe-ops.read"), false);
    assert.equal(can(roles, ["CAFE_OPS_OWNER"], "clinic-ops.read"), false);
    assert.equal(can(roles, ["CAFE_OPS_OWNER"], "cafe-ops.*"), false);
    assert.equal(can(roles, ["CAFE_OPS_OWNER"], "cafe-opsx.read"), false);
    assert.match(validateRoles({ R: { grants: ["*"] } }).join("\n"), /is not <pack>.<verb>/);
  });

  test("transactional outbox + idempotency: replay, conflict, atomic failure, ordered ack", () => {
    const uow = createUnitOfWork<{ readonly orders: number }, string>({ orders: 0 });
    const place = (s: { readonly orders: number }) => ({
      state: { orders: s.orders + 1 }, result: `ord-${s.orders + 1}`, events: [{ topic: "order.created", payload: { n: s.orders + 1 } }],
    });
    assert.deepEqual(uow.commit("k1", "h1", place), { replayed: false, result: "ord-1" });
    assert.deepEqual(uow.commit("k1", "h1", place), { replayed: true, result: "ord-1" });
    assert.equal(uow.state().orders, 1);
    assert.equal(uow.pending(10).length, 1);
    assert.throws(() => uow.commit("k1", "h2", place), (e: unknown) => e instanceof PhysicsError && e.code === "IDEMPOTENCY_CONFLICT");
    assert.throws(() => uow.commit("", "h", place), (e: unknown) => e instanceof PhysicsError && e.code === "IDEMPOTENCY_KEY");
    assert.throws(() => uow.commit("k2", "h", () => { throw new MoneyError("boom"); }), MoneyError);
    assert.equal(uow.state().orders, 1);
    assert.equal(uow.pending(10).length, 1);
    assert.deepEqual(uow.commit("k2", "h", place), { replayed: false, result: "ord-2" });
    assert.deepEqual(uow.pending(10).map((e) => [e.seq, e.key, e.topic]), [[1, "k1", "order.created"], [2, "k2", "order.created"]]);
    assert.throws(() => uow.ack(2), (e: unknown) => e instanceof PhysicsError && e.code === "OUTBOX_ORDER");
    uow.ack(1);
    assert.deepEqual(uow.pending(10).map((e) => e.seq), [2]);
  });

  test("approval state machine: four-eyes, dual approval above the limit, final states", () => {
    const actor = (id: string, caps: readonly string[]): ApprovalActor => ({ id, can: (c) => caps.includes(c) });
    const policy = { capability: "cafe-ops.approve", dualAboveMinor: 10_000 };
    const req = actor("barista-1", ["cafe-ops.write"]);
    const boss = actor("owner-1", ["cafe-ops.approve"]);
    const boss2 = actor("owner-2", ["cafe-ops.approve"]);
    const self = actor("barista-1", ["cafe-ops.approve"]);
    const small = transition(newApproval("r1", "barista-1", 2_500, "refund:ord-1"), "submit", req, policy);
    assert.equal(small.state, "pending");
    const refused = (fn: () => unknown, re: RegExp): void => { assert.throws(fn, (e: unknown) => e instanceof PhysicsError && re.test(e.message)); };
    refused(() => transition(small, "approve", self, policy), /four-eyes/);
    refused(() => transition(small, "approve", req, policy), /missing capability/);
    refused(() => transition(newApproval("r0", "barista-1", 1, "refund:ord-1"), "approve", boss, policy), /only a pending/);
    refused(() => transition(newApproval("r0", "barista-1", 1, "refund:ord-1"), "submit", boss, policy), /only the requester submits/);
    const approved = transition(small, "approve", boss, policy);
    assert.equal(approved.state, "approved");
    refused(() => transition(approved, "cancel", req, policy), /approved is final/);
    const big = transition(newApproval("r2", "barista-1", 25_000, "refund:ord-1"), "submit", req, policy);
    const one = transition(big, "approve", boss, policy);
    assert.equal(one.state, "pending");
    refused(() => transition(one, "approve", boss, policy), /already approved/);
    const two = transition(one, "approve", boss2, policy);
    assert.equal(two.state, "approved");
    assert.deepEqual(two.approvers, ["owner-1", "owner-2"]);
    assert.deepEqual(two.history.map((h) => `${h.from}->${h.to}`), ["draft->pending", "pending->pending", "pending->approved"]);
    refused(() => transition(big, "cancel", boss, policy), /only the requester cancels/);
    assert.equal(transition(big, "reject", boss, policy).state, "rejected");
    refused(() => transition(big, "reject", req, policy), /missing capability/);
    const atLimit = transition(newApproval("r4", "barista-1", policy.dualAboveMinor, "refund:ord-1"), "submit", req, policy);
    assert.equal(transition(atLimit, "approve", boss, policy).state, "approved", "two approvers only above the limit");
    assert.throws(() => newApproval("r3", "x", 99.5, "refund:ord-1"), (e: unknown) => e instanceof MoneyError && e.message.includes("approval r3"));
  });

  // Each test below failed on the module before the rule it names was added.
  const coded = (fn: () => unknown, code: string): void => { assert.throws(fn, (e: unknown) => e instanceof PhysicsError && e.code === code); };

  test("a misspelt or malformed deny is caught, never silently ignored", () => {
    const known = ["cafe-ops.read", "cafe-ops.refund"];
    const typo = { TRAINEE: { grants: ["cafe-ops.*"], denies: ["cafe-ops.refnd"] } };
    assert.match(validateRoles(typo, known).join("\n"), /TRAINEE: "cafe-ops\.refnd" matches no known capability/);
    assert.match(validateRoles({ R: { grants: ["clinic-ops.*"] } }, known).join("\n"), /matches no known capability/);
    assert.deepEqual(validateRoles({ R: { grants: ["cafe-ops.*"], denies: ["cafe-ops.refund"] } }, known), []);
    assert.equal(can({ T: { grants: ["cafe-ops.*"], denies: ["refund"] } }, ["T"], "cafe-ops.refund"), false, "a deny nobody can read denies");
  });

  test("an approval covers only the amount and subject that were approved", () => {
    const boss: ApprovalActor = { id: "owner-1", can: () => true };
    const policy = { capability: "cafe-ops.approve", dualAboveMinor: 10_000 };
    const pending = transition(newApproval("r5", "barista-1", 2_500, "refund:ord-1"), "submit", { id: "barista-1", can: () => false }, policy);
    coded(() => { assertApproved(pending, 2_500, "refund:ord-1"); }, "APPROVAL_STALE");
    const approved = transition(pending, "approve", boss, policy);
    assert.equal(approved.subject, "refund:ord-1");
    assert.doesNotThrow(() => { assertApproved(approved, 2_500, "refund:ord-1"); });
    coded(() => { assertApproved(approved, 25_000, "refund:ord-1"); }, "APPROVAL_STALE");
    coded(() => { assertApproved(approved, 2_500, "refund:ord-2"); }, "APPROVAL_STALE");
    coded(() => newApproval("r6", "barista-1", 1, ""), "APPROVAL_SUBJECT");
  });

  test("a missing or broken two-person limit refuses instead of letting one approver through", () => {
    const boss: ApprovalActor = { id: "owner-1", can: () => true };
    const pending = transition(newApproval("r7", "barista-1", 9_000_000, "refund:ord-1"), "submit", { id: "barista-1", can: () => false },
      { capability: "cafe-ops.approve", dualAboveMinor: 10_000 });
    for (const text of ["{}", '{"dualAboveMinor":"10000"}', '{"dualAboveMinor":null}', '{"dualAboveMinor":-1}']) {
      const policy = { capability: "cafe-ops.approve", ...JSON.parse(text) };
      assert.throws(() => transition(pending, "approve", boss, policy), MoneyError, text);
    }
  });

  test("a commit inside a commit is refused, so neither one is lost", () => {
    const uow = createUnitOfWork<number, number>(0);
    const add = (s: number) => ({ state: s + 1, result: s + 1, events: [{ topic: "added", payload: s + 1 }] });
    for (const inner of ["outer", "other"]) {
      coded(() => uow.commit("outer", "h", (s) => { uow.commit(inner, "h", add); return add(s); }), "NESTED_COMMIT");
    }
    assert.equal(uow.state(), 0);
    assert.equal(uow.pending(10).length, 0);
    assert.deepEqual(uow.commit("outer", "h", add), { replayed: false, result: 1 }, "a refused commit leaves the key usable");
    coded(() => uow.commit("k", "", add), "IDEMPOTENCY_KEY");
  });

  test("an account balance never leaves the range where sums are exact", () => {
    const half = (id: string): JournalEntry => ({
      id, currency: "GBP", lines: [{ account: "a", debitMinor: 2 ** 52 }, { account: "b", creditMinor: 2 ** 52 }],
    });
    const once = postEntry(emptyLedger("GBP"), half("e1"));
    assert.throws(() => postEntry(once, half("e2")), (e: unknown) => e instanceof MoneyError && /balance out of range/.test(e.message));
  });
});
