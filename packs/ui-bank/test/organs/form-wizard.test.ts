import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { defineField } from "../../packages/contract/index.ts";
import { createWizard, progress, reduceWizard, renderWizard, restoreDraft, serializeDraft, submitRequest } from "../../packages/organs/index.ts";
import type { SectionInput, WizardEvent, WizardState } from "../../packages/organs/index.ts";
import { USD, cap, organInput, write } from "../../test-support/fixtures.ts";

const name = defineField("name", "string", { required: true, maxLength: 20 });
const email = defineField("email", "string", { required: true, format: "email" });
const plan = defineField("plan", "enum", { values: ["basic", "pro"], required: true });
const seats = defineField("seats", "int", { min: 1n, max: 50n, required: true });
const budget = defineField("budget", "money_minor", { currency: USD, min: 10000n, required: true });
const start = defineField("start", "date", { required: true });
const STEPS: readonly SectionInput[] = [
  { id: "you", title: "You", fields: [name, email] },
  { id: "plan", title: "Plan", fields: [plan, seats] },
  { id: "terms", title: "Terms", fields: [budget, start] },
];
const run = (s: WizardState, ...events: WizardEvent[]): WizardState => events.reduce(reduceWizard, s);
const input = (field: string, text: string): WizardEvent => ({ type: "input", field, text });
const FILLED: readonly WizardEvent[] = [
  input("name", "Ada"), input("email", "ada@example.com"), { type: "next" },
  input("plan", "pro"), input("seats", "12"), { type: "next" },
  input("budget", "1,250.00"), input("start", "2027-02-01"),
];

describe("form-wizard: step validation", () => {
  const s0 = createWizard(STEPS);
  it("next is blocked until the current step is valid", () => {
    const blocked = run(s0, { type: "next" });
    assert.equal(blocked.index, 0);
    assert.deepEqual(Object.keys(blocked.errors).toSorted(), ["email", "name"]);
    const badEmail = run(s0, input("name", "Ada"), input("email", "nope"), { type: "next" });
    assert.equal(badEmail.index, 0);
    assert.match(badEmail.errors["email"] ?? "", /email address/);
    assert.equal(run(badEmail, input("email", "ada@example.com"), { type: "next" }).index, 1);
  });
  it("typing clears that field's error", () => {
    const s = run(s0, { type: "next" }, input("name", "A"));
    assert.equal(s.errors["name"], undefined);
    assert.ok(s.errors["email"] !== undefined);
  });
  it("typed rules: int bounds, money precision and minimum, real dates", () => {
    const at2 = run(s0, input("name", "Ada"), input("email", "ada@example.com"), { type: "next" });
    assert.match(run(at2, input("plan", "pro"), input("seats", "51"), { type: "next" }).errors["seats"] ?? "", /maximum/);
    assert.match(run(at2, input("plan", "gold"), input("seats", "3"), { type: "next" }).errors["plan"] ?? "", /one of basic, pro/);
    const at3 = run(at2, input("plan", "pro"), input("seats", "3"), { type: "next" });
    const bad = run(at3, input("budget", "99.999"), input("start", "2027-02-30"), { type: "submit", scope: "signup" });
    assert.match(bad.errors["budget"] ?? "", /2 decimal places/);
    assert.match(bad.errors["start"] ?? "", /real date/);
    assert.match(run(at3, input("budget", "99.99"), input("start", "2027-02-01"), { type: "submit", scope: "signup" }).errors["budget"] ?? "", /minimum/);
  });
  it("back always works; goto only reaches visited steps", () => {
    const at2 = run(s0, input("name", "Ada"), input("email", "ada@example.com"), { type: "next" });
    assert.equal(run(at2, { type: "goto", index: 2 }).index, 1, "cannot skip ahead");
    assert.equal(run(at2, { type: "back" }).index, 0);
    assert.equal(run(at2, { type: "back" }, { type: "goto", index: 1 }).index, 1, "can return to a reached step");
    assert.equal(run(s0, { type: "back" }).index, 0);
  });
  it("progress marks done/current/upcoming", () => {
    const at2 = run(s0, input("name", "Ada"), input("email", "ada@example.com"), { type: "next" });
    assert.deepEqual(progress(at2).map((p) => p.status), ["done", "current", "upcoming"]);
  });
});

describe("form-wizard: submit, drafts", () => {
  const s0 = createWizard(STEPS);
  it("submit yields typed values, canonical body and a deterministic Idempotency-Key", () => {
    const done = run(s0, ...FILLED, { type: "submit", scope: "signup" });
    const p = done.submitted;
    assert.ok(p !== null);
    assert.deepEqual(p.values, { name: "Ada", email: "ada@example.com", plan: "pro", seats: 12, budget: 125000n, start: "2027-02-01" });
    assert.equal(p.body, '{"budget":"125000","email":"ada@example.com","name":"Ada","plan":"pro","seats":12,"start":"2027-02-01"}');
    const again = run(createWizard(STEPS), ...FILLED, { type: "submit", scope: "signup" }).submitted;
    assert.equal(again?.idempotencyKey, p.idempotencyKey);
    assert.match(p.idempotencyKey, /^idem-signup-[0-9a-f]{16}$/);
    assert.deepEqual(submitRequest(p, "/signup").headers, { "Content-Type": "application/json", "Idempotency-Key": p.idempotencyKey });
    assert.equal(run(done, input("name", "Bea")).submitted, null, "editing after submit clears the receipt");
  });
  it("submit with an invalid earlier step jumps back to it", () => {
    const s = run(s0, ...FILLED, input("email", "broken"), { type: "submit", scope: "signup" });
    assert.equal(s.submitted, null);
    assert.equal(s.index, 0);
    const s1 = run(s0, ...FILLED, input("seats", "not-an-int"), { type: "submit", scope: "signup" });
    assert.equal(s1.submitted, null);
    assert.equal(s1.index, 1);
  });
  it("drafts round-trip as stable JSON; junk and unknown fields are dropped", () => {
    const mid = run(s0, ...FILLED.slice(0, 5));
    const json = serializeDraft(mid);
    assert.equal(json, '{"drafts":{"email":"ada@example.com","name":"Ada","plan":"pro","seats":"12"},"reached":1,"step":1}');
    const back = restoreDraft(STEPS, json);
    assert.deepEqual(back.drafts, mid.drafts);
    assert.equal(back.index, 1);
    assert.deepEqual(restoreDraft(STEPS, '{"drafts":{"evil":"x","name":5,"email":"user@example.com"},"step":9,"reached":0}').drafts, {
      email: "user@example.com" });
    assert.equal(restoreDraft(STEPS, "{not json").index, 0);
    assert.throws(() => createWizard([]), /at least one step/);
  });
});

describe("form-wizard: HTML", () => {
  it("renders progress with aria-current, typed inputs and gated submit", () => {
    const html = renderWizard(organInput({ screenId: "signup", sections: STEPS, actions: [write("submit", "signup:create")],
      grants: new Set([cap("signup:create")]) }));
    assert.match(html, /data-step-ind="0" aria-current="step"/);
    assert.match(html, /data-step="1"[^>]*hidden/);
    assert.match(html, /type="email"/);
    assert.match(html, /type="date"/);
    assert.match(html, /inputmode="numeric"/);
    assert.match(html, /inputmode="decimal"/);
    assert.match(html, /data-min="10000"/);
    assert.match(html, /<option value="pro">pro<\/option>/);
    assert.match(html, /data-scope="signup"/);
    assert.match(html, /data-draft/);
    assert.doesNotMatch(html, /data-submit[^>]*aria-disabled/);
    const locked = renderWizard(organInput({ screenId: "signup", sections: STEPS, actions: [write("submit", "signup:create")] }));
    assert.match(locked, /data-submit[^>]*aria-disabled="true"/);
  });
});
