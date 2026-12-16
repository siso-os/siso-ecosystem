import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { BirthRefusal, birthClient } from "./birth.ts";
import {
  can, createUnitOfWork, emptyLedger, MoneyError, newApproval, PhysicsError, postEntry, transition, trialBalance, UnbalancedEntryError, validateRoles,
} from "./horizontal-physics.ts";
import type { ApprovalActor, JournalEntry, Ledger, LedgerLine } from "./horizontal-physics.ts";
import { admitSpend, mergeOverlay, scanLeaks, triggerError, validateCostCap, validateEconomics, validatePack } from "./pack-contract.ts";
import { crossCheckPackGraph } from "./pack-graph.ts";
import { parseJson } from "../contract/contract.api.ts";
import { parseSpecText } from "../edg/index.ts";
import { readLock, sync, verify } from "../kit/index.ts";
import { PROD_ENTRYPOINTS, SELF_CHECK } from "./day-zero.ts";

const NEG_MONEY_RAW = parseJson(readFileSync(new URL("./fixtures/negative-money.json", import.meta.url), "utf8"));
const negNum = (k: string): number => {
  if (typeof NEG_MONEY_RAW === "object" && NEG_MONEY_RAW !== null && !Array.isArray(NEG_MONEY_RAW)) {
    const v = Reflect.get(NEG_MONEY_RAW, k);
    if (typeof v === "number") return v;
  }
  throw new Error(`missing fixture number ${k}`);
};
const NEG_MONEY = { dailyFloat: negNum("dailyFloat"), centsFloat: negNum("centsFloat"), halfCent: negNum("halfCent"), debitFloat: negNum("debitFloat") };

const INDUSTRIES = new URL("./industries/", import.meta.url).pathname;
const SISO_NEW = new URL("../../bin/siso-new.ts", import.meta.url).pathname;
const PACK_IDS = ["cafe-ops", "clinic-ops", "law-firm-ops", "retail-pos-ops", "universal-starter"] as const;
const FIXED_DATE = "2026-01-01T00:00:00Z";

type Json = { [k: string]: unknown };
const load = (id: string, file: string): Json => {
  const v: unknown = JSON.parse(readFileSync(join(INDUSTRIES, id, file), "utf8"));
  assert.ok(typeof v === "object" && v !== null && !Array.isArray(v));
  return { ...v };
};
const rec = (v: unknown): Json => {
  assert.ok(typeof v === "object" && v !== null && !Array.isArray(v), "expected an object");
  return { ...v };
};
const has = (errs: readonly string[], re: RegExp): void => assert.ok(errs.some((e) => re.test(e)), `expected ${re} in:\n  ${errs.join("\n  ")}`);
const tempRoot = (t: { after: (fn: () => void) => void }, prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const capOk = (client: string): Json => ({
  schema: "siso.bifrost-cost-cap/1", client, currency: "USD", dailyCapCents: 500, monthlyCapCents: 10_000,
  onExceed: "refuse", requireAttribution: true, listPriceBilling: true,
});

describe("PACK_CONTRACT=1", () => {
  test("all shipped packs validate cleanly (contract, ExO economics, pack<->graph)", () => {
    for (const id of PACK_IDS) {
      const pack = load(id, "pack.json");
      assert.deepEqual(validatePack(pack, load(id, "demo.json")), [], id);
      assert.deepEqual(crossCheckPackGraph(pack, parseSpecText(readFileSync(join(INDUSTRIES, id, "edg.json"), "utf8"))), [], id);
      assert.deepEqual(scanLeaks(readFileSync(join(INDUSTRIES, id, "pack.json"), "utf8"), id), []);
    }
  });

  test("clock / cron agent triggers are refused; ask, stage and event triggers pass", () => {
    const stages = new Map([["order", new Set(["placed", "ready"])]]);
    const clocks = [
      "cron:0 * * * *", "0 * * * *", "*/5 * * * *", "every 5m", "@hourly", "schedule:daily", "interval:60s", "at 09:00", "R/PT1H", "PT15M", "daily",
    ];
    for (const clock of clocks) {
      assert.match(triggerError("a", clock, stages) ?? "", /clock trigger forbidden/, clock);
    }
    for (const ok of ["ask", "stage:order.ready", "event:order.created", "event:order.deleted"]) assert.equal(triggerError("a", ok, stages), null, ok);
    assert.match(triggerError("a", "stage:order.lost", stages) ?? "", /undeclared stage/);
    assert.match(triggerError("a", "event:invoice.created", stages) ?? "", /undeclared object/);
    assert.match(triggerError("a", "webhook:anything", stages) ?? "", /is not ask/);
    const pack = load("cafe-ops", "pack.json");
    const agents = Array.isArray(pack["agents"]) ? pack["agents"].map((a) => ({ ...rec(a), on: "cron:*/10 * * * *" })) : [];
    has(validatePack({ ...pack, agents }), /pickup-notifier.*clock trigger forbidden/);
  });

  test("float money in demo data is refused", () => {
    const demo = load("cafe-ops", "demo.json");
    const records = rec(demo["records"]);
    const orders = Array.isArray(records["order"]) ? records["order"] : [];
    const planted = { ...demo, records: { ...records, order: [...orders, { id: "ord-x", stage: "placed", items_summary: "Mocha", total_minor: 4.5 }] } };
    has(validatePack(load("cafe-ops", "pack.json"), planted), /"order\.total_minor" = 4\.5: money must be integer minor units/);
    has(validatePack(load("cafe-ops", "pack.json"), { ...demo, demo: false }), /demo: true/);
  });

  test("wildcard roles, foreign capabilities and reserved ids are refused", () => {
    const pack = load("cafe-ops", "pack.json");
    const roles = rec(pack["roles"]);
    has(validatePack({ ...pack, roles: { ...roles, CAFE_OPS_ROOT: { name: "Root", grants: ["*"] } } }), /wildcard "\*" is forbidden/);
    has(validatePack({ ...pack, roles: { ...roles, CAFE_OPS_X: { name: "X", grants: ["*.read"] } } }), /wildcard/);
    has(validatePack({ ...pack, roles: { ...roles, CAFE_OPS_X: { name: "X", grants: ["payroll.write"] } } }), /unknown capability "payroll.write"/);
    has(validatePack({ ...pack, roles: { ...roles, ADMIN: { name: "A", grants: [] } } }), /must start with "CAFE_OPS_"/);
    has(validatePack({ ...pack, id: "api" }), /reserved pack id/);
    has(validatePack({ ...pack, contract: 2 }), /contract must be 1/);
  });

  test("ExO 2.0 economics gate: wedge, >= 4 SCALE, >= 4 IDEAS, integers only", () => {
    const eco = rec(load("clinic-ops", "pack.json")["economics"]);
    assert.deepEqual(validateEconomics(eco, "industry"), []);
    has(validateEconomics(undefined, "industry"), /ExO gate requires industry packs/);
    assert.deepEqual(validateEconomics(undefined, "horizontal"), []);
    has(validateEconomics({ ...eco, target: eco["baseline"] }, "industry"), /target must beat baseline/);
    has(validateEconomics({ ...eco, target: { cccDays: 5, grossMarginBps: 1000 } }, "industry"), /worsen neither/);
    has(validateEconomics({ ...eco, target: { cccDays: 10.5, grossMarginBps: 3800 } }, "industry"), /cccDays must be an integer/);
    const scale = Array.isArray(eco["scale"]) ? eco["scale"] : [];
    has(validateEconomics({ ...eco, scale: scale.slice(0, 3) }, "industry"), /needs >= 4 distinct SCALE hooks, found 3/);
    has(validateEconomics({ ...eco, scale: [...scale.slice(0, 3), scale[0]] }, "industry"), /duplicate attribute/);
    has(validateEconomics({ ...eco, ideas: [{ attribute: "vibes", hook: "a hook that is long enough" }] }, "industry"), /IDEAS hooks, found 0/);
    has(validateEconomics({ ...eco, wedge: "cheaper" }, "industry"), /wedge must explain/);
  });

  test("overlay merger: additive fields/stages/pages pass; anything else is refused", () => {
    const base = load("cafe-ops", "pack.json");
    const good = mergeOverlay(base, {
      extends: "cafe-ops@^1.0.0", name: "Cafe Ops (demo-cafe)",
      objects: { order: { fields: { table_no: { label: "Table", type: "text" } } } },
      pages: [{ id: "tables", name: "Tables", title: "By table", view: "list", object: "order", columns: ["table_no"] }],
    });
    assert.ok(good.ok, good.ok ? "" : good.errors.join("; "));
    if (good.ok) assert.equal(rec(rec(rec(good.pack["objects"])["order"])["fields"])["table_no"] !== undefined, true);
    const refused = (overlay: Json, re: RegExp): void => {
      const r = mergeOverlay(base, overlay);
      assert.equal(r.ok, false, `overlay should be refused: ${JSON.stringify(overlay)}`);
      if (!r.ok) has(r.errors, re);
    };
    const ext = { extends: "cafe-ops@^1.0.0" };
    refused({ ...ext, roles: { CAFE_OPS_OWNER: { name: "x", grants: ["cafe-ops.*"] } } }, /may not change "roles"/);
    refused({ ...ext, capabilities: { "cafe-ops.root": "everything" } }, /may not change "capabilities"/);
    refused({ ...ext, agents: [] }, /may not change "agents"/);
    refused({ ...ext, objects: { order: { fields: { total_minor: { label: "Total", type: "text" } } } } }, /redefines "order.total_minor"/);
    refused({ ...ext, objects: { order: { stages: [{ id: "ready", name: "Done" }] } } }, /redefines stage "order.ready"/);
    refused({ ...ext, objects: { order: { title: "placed_at" } } }, /may only add fields or stages/);
    refused({ ...ext, objects: { invoice: { fields: {} } } }, /overlays cannot add objects/);
    refused({ ...ext, pages: [{ id: "board", name: "B", title: "B", view: "list", object: "order" }] }, /redefines page "board"/);
    refused({ ...ext, pages: [{ id: "x", name: "X", title: "X", view: "list", object: "order", columns: ["nope"] }] }, /after overlay: .*column "nope"/);
    refused({ extends: "clinic-ops@^1.0.0" }, /does not match cafe-ops@1.0.0/);
    refused({ extends: "cafe-ops@^2.0.0" }, /does not match/);
    refused({ extends: "cafe-ops@1.0.0" }, /does not match/);
  });

  test("Bifrost cost cap: integer cents, attribution and refusal, fail closed", () => {
    assert.deepEqual(validateCostCap(capOk("demo"), "demo"), []);
    has(validateCostCap({ ...capOk("demo"), dailyCapCents: NEG_MONEY.dailyFloat }, "demo"), /dailyCapCents must be a positive integer/);
    has(validateCostCap({ ...capOk("demo"), monthlyCapCents: "10000" }, "demo"), /monthlyCapCents must be a positive integer/);
    has(validateCostCap({ ...capOk("demo"), dailyCapCents: 20_000 }, "demo"), /cannot exceed monthlyCapCents/);
    has(validateCostCap({ ...capOk("demo"), onExceed: "warn" }, "demo"), /fail-closed/);
    has(validateCostCap({ ...capOk("demo"), requireAttribution: false }, "demo"), /requireAttribution/);
    has(validateCostCap(capOk("other"), "demo"), /client mismatch/);
    has(validateCostCap(null, "demo"), /must be an object/);

    const who = { client: "demo", packId: "cafe-ops", agentId: "pickup-notifier", requestId: "req-1" };
    const l0 = { day: "2026-03-01", dayCents: 0, monthCents: 0 };
    const a = admitSpend(capOk("demo"), "demo", l0, { day: "2026-03-01", cents: 300, attribution: who });
    assert.ok(a.ok);
    const l1 = a.ok ? a.ledger : l0;
    const no = (r: ReturnType<typeof admitSpend>, re: RegExp): void => {
      assert.equal(r.ok, false);
      if (!r.ok) assert.match(r.reason, re);
    };
    no(admitSpend(capOk("demo"), "demo", l1, { day: "2026-03-01", cents: 201, attribution: who }), /daily cap exceeded \(501 > 500/);
    no(admitSpend(capOk("demo"), "demo", l1, { day: "2026-03-01", cents: 10, attribution: undefined }), /unattributed spend refused/);
    no(admitSpend(capOk("demo"), "demo", l1, { day: "2026-03-01", cents: 10, attribution: { ...who, agentId: "" } }), /unattributed/);
    no(admitSpend(capOk("demo"), "demo", l1, { day: "2026-03-01", cents: 10, attribution: { ...who, client: "other" } }), /unattributed/);
    no(admitSpend(capOk("demo"), "demo", l1, { day: "2026-03-01", cents: NEG_MONEY.centsFloat, attribution: who }), /positive integer number of cents/);
    no(admitSpend(capOk("demo"), "demo", l1, { day: "2026-02-28", cents: 10, attribution: who }), /runs backwards/);
    no(admitSpend({ ...capOk("demo"), dailyCapCents: NEG_MONEY.halfCent }, "demo", l1, { day: "2026-03-01", cents: 1, attribution: who }), /invalid cost cap/);
    no(admitSpend(undefined, "demo", l1, { day: "2026-03-01", cents: 1, attribution: who }), /invalid cost cap/);
    const nextDay = admitSpend(capOk("demo"), "demo", l1, { day: "2026-03-02", cents: 500, attribution: who });
    assert.deepEqual(nextDay.ok ? nextDay.ledger : null, { day: "2026-03-02", dayCents: 500, monthCents: 800 });
    const lateMonth = { day: "2026-03-30", dayCents: 0, monthCents: 9_800 };
    no(admitSpend(capOk("demo"), "demo", lateMonth, { day: "2026-03-31", cents: 201, attribution: who }), /monthly cap/);
    const monthEnd = { day: "2026-03-31", dayCents: 400, monthCents: 9_900 };
    const nextMonth = admitSpend(capOk("demo"), "demo", monthEnd, { day: "2026-04-01", cents: 100, attribution: who });
    assert.deepEqual(nextMonth.ok ? nextMonth.ledger : null, { day: "2026-04-01", dayCents: 100, monthCents: 100 });
  });

  test("leak scan catches private paths, keys and real emails; example.invalid is allowed", () => {
    has(scanLeaks(`{"logo": "${["", "home", "someone", "logo.png"].join("/")}"}`, "brand.json"), /private path/);
    has(scanLeaks(`token=${["sk", "abcdefghijklmnop1234"].join("-")}`, "x"), /secret/);
    has(scanLeaks(`contact ${["owner", "realcafe.co.uk"].join("@")}`, "x"), /email/);
    assert.deepEqual(scanLeaks("git -c user.email=birth@example.invalid", "x"), []);
  });
});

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
        lines: [{ account: "cash", debitMinor: NEG_MONEY.debitFloat }, { account: "revenue", creditMinor: NEG_MONEY.debitFloat }],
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
    has(validateRoles({ R: { grants: ["*"] } }), /is not <pack>.<verb>/);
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
    const small = transition(newApproval("r1", "barista-1", 2_500), "submit", req, policy);
    assert.equal(small.state, "pending");
    const refused = (fn: () => unknown, re: RegExp): void => { assert.throws(fn, (e: unknown) => e instanceof PhysicsError && re.test(e.message)); };
    refused(() => transition(small, "approve", self, policy), /four-eyes/);
    refused(() => transition(small, "approve", req, policy), /missing capability/);
    refused(() => transition(newApproval("r0", "barista-1", 1), "approve", boss, policy), /only a pending/);
    refused(() => transition(newApproval("r0", "barista-1", 1), "submit", boss, policy), /only the requester submits/);
    const approved = transition(small, "approve", boss, policy);
    assert.equal(approved.state, "approved");
    refused(() => transition(approved, "cancel", req, policy), /approved is final/);
    const big = transition(newApproval("r2", "barista-1", 25_000), "submit", req, policy);
    const one = transition(big, "approve", boss, policy);
    assert.equal(one.state, "pending");
    refused(() => transition(one, "approve", boss, policy), /already approved/);
    const two = transition(one, "approve", boss2, policy);
    assert.equal(two.state, "approved");
    assert.deepEqual(two.approvers, ["owner-1", "owner-2"]);
    assert.deepEqual(two.history.map((h) => `${h.from}->${h.to}`), ["draft->pending", "pending->pending", "pending->approved"]);
    refused(() => transition(big, "cancel", boss, policy), /only the requester cancels/);
    assert.equal(transition(big, "reject", boss, policy).state, "rejected");
    assert.throws(() => newApproval("r3", "x", 99.5), MoneyError);
  });
});

describe("siso-new births (commit #1)", () => {
  const birth = (root: string, client: string, pack: string, extra: { overlay?: unknown; packDir?: string; dailyCapCents?: unknown } = {}) => birthClient({
    client, packDir: extra.packDir ?? join(INDUSTRIES, pack), outDir: join(root, client),
    dailyCapCents: "dailyCapCents" in extra ? extra.dailyCapCents : 500, monthlyCapCents: 10_000, commitDate: FIXED_DATE,
    ...(extra.overlay === undefined ? {} : { overlay: extra.overlay }),
  });
  const refusedAt = (fn: () => unknown, phase: string, re: RegExp): void => {
    assert.throws(fn, (e: unknown) => e instanceof BirthRefusal && e.phase === phase && e.errors.some((m) => re.test(m)));
  };
  const plantedPackDir = (root: string, pack: string, mutate: (dir: string) => void): string => {
    const dir = join(root, `planted-${pack}-${readdirSync(root).length}`);
    cpSync(join(INDUSTRIES, pack), dir, { recursive: true });
    mutate(dir);
    return dir;
  };
  const rewrite = (path: string, from: string, to: string): void => {
    const src = readFileSync(path, "utf8");
    assert.ok(src.includes(from), `fixture drift: ${from} not in ${path}`);
    writeFileSync(path, src.replace(from, to));
  };

  test("siso-new CLI stamps all shipped packs with runnable entries and a clean kit at commit #1", async (t) => {
    const root = tempRoot(t, "siso-new-cli-");
    for (const pack of PACK_IDS) {
      const args = [SISO_NEW, `demo-${pack}`, "--pack", pack, "--out-dir", join(root, pack), "--receipt", join(root, `${pack}.receipt.json`)];
      const r = spawnSync(process.execPath, args, {
        encoding: "utf8", env: { ...process.env, TZ: "UTC", SOURCE_DATE_EPOCH: "1767225600" },
      });
      assert.equal(r.status, 0, r.stderr);
      const receipt = rec(JSON.parse(r.stdout));
      assert.equal(receipt["pack"], `${pack}@1.0.0`);
      assert.match(String(receipt["commit"]), /^[0-9a-f]{40}$/);
      assert.deepEqual(rec(JSON.parse(readFileSync(join(root, `${pack}.receipt.json`), "utf8"))), receipt);
      const log = spawnSync("git", ["-C", join(root, pack), "log", "--format=%H %an <%ae> %s"], { encoding: "utf8" });
      assert.equal(log.stdout.trim().split("\n").length, 1, "exactly one commit");
      assert.match(log.stdout, new RegExp(`^${String(receipt["commit"])} siso-birth <birth@example.invalid> birth: demo-${pack} from ${pack}`));
      const files = Array.isArray(receipt["files"]) ? receipt["files"] : [];
      for (const f of ["cost-cap.json", "pack/pack.json", "edg/out/policies.sql", "edg/out/handler.ts", "ui/auth.ts", "ui/client.ts", "ui/sync.ts"]) {
        assert.ok(files.includes(f), f);
      }
      const cap = rec(JSON.parse(readFileSync(join(root, pack, "cost-cap.json"), "utf8")));
      assert.deepEqual(validateCostCap(cap, `demo-${pack}`), []);
      const dir = join(root, pack);
      const map = readFileSync(join(dir, "REPO-MAP.md"), "utf8");
      assert.match(map, /UI Recipes:.*ui\//);
      assert.match(map, /React hooks.*emitUiRecipe.*ui\/react\.ts/);
      assert.equal(receipt["bytes"], files.reduce<number>((n, f) => n + readFileSync(join(dir, String(f))).length, 0));
      const scripts = rec(rec(parseJson(readFileSync(join(dir, "package.json"), "utf8")))["scripts"]);
      assert.equal(scripts["verify"], "node .agents/siso-kit.ts verify .");
      assert.ok(String(scripts["test"]).includes(SELF_CHECK));
      assert.ok(files.includes("kit.lock") && !files.includes(".siso/kit-root.local"));
      assert.equal(files.some((p) => typeof p === "string" && (p.endsWith(".tsx") || p === "ui/hooks.ts")), false);
      const lock = readLock(dir);
      assert.ok(typeof lock !== "string", typeof lock === "string" ? lock : "");
      assert.deepEqual(lock.params.prodEntrypoints, PROD_ENTRYPOINTS);
      const check = await verify(dir);
      assert.equal(check.ok, true, `${pack}: ${JSON.stringify(check.findings)}\n${check.tests.out}`);
      assert.match(check.tests.out, /the handler and UI client load together/);
      rmSync(join(dir, "gates.config.json"));
      const syncReport = sync(dir);
      assert.deepEqual(syncReport.kept, []);
      assert.ok(syncReport.updated.includes("gates.config.json"));
      assert.deepEqual(rec(parseJson(readFileSync(join(dir, "gates.config.json"), "utf8")))["prodEntrypoints"], PROD_ENTRYPOINTS);
      assert.equal(spawnSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8" }).stdout, "");
      for (const secret of pack === "cafe-ops" ? ["card_token", "payment_ref"] : ["insurer_ref", "clinical_note"]) {
        assert.equal(readFileSync(join(root, pack, "ui/types.ts"), "utf8").includes(secret), false, `${secret} reached the UI`);
      }
    }
  });

  test("commit #1 is reproducible: same pack + inputs -> same tree and commit", (t) => {
    const root = tempRoot(t, "siso-new-det-");
    const a = birth(join(root, "a"), "demo-clinic", "clinic-ops");
    const b = birth(join(root, "b"), "demo-clinic", "clinic-ops");
    assert.equal(a.treeSha256, b.treeSha256);
    assert.equal(a.commit, b.commit);
    assert.ok(a.proofCells.plan > 0 && a.proofCells.artifact > 0);
  });

  test("overlay births merge additively; an escalating overlay is refused and nothing is written", (t) => {
    const root = tempRoot(t, "siso-new-overlay-");
    const ok = birth(root, "demo-overlay", "cafe-ops", {
      overlay: { extends: "cafe-ops@^1.0.0", objects: { order: { fields: { currency: { label: "Currency", type: "text" } } } } },
    });
    assert.ok(ok.files.includes("pack/overlay.json"));
    refusedAt(() => birth(root, "demo-escalate", "cafe-ops", { overlay: { extends: "cafe-ops@^1.0.0", roles: { CAFE_OPS_X: { name: "x", grants: ["*"] } } } }),
      "overlay", /may not change "roles"/);
    const ghost = { extends: "cafe-ops@^1.0.0", objects: { order: { fields: { ghost: { label: "G", type: "text" } } } } };
    refusedAt(() => birth(root, "demo-ghost", "cafe-ops", { overlay: ghost }),
      "preflight", /"order.ghost" is not on entity order/);
    assert.equal(existsSync(join(root, "demo-escalate")), false);
    assert.equal(existsSync(join(root, "demo-ghost")), false);
  });

  test("planted faults are refused before anything is born", (t) => {
    const root = tempRoot(t, "siso-new-kill-");
    const cron = plantedPackDir(root, "cafe-ops", (d) => rewrite(join(d, "pack.json"), '"on": "ask"', '"on": "cron:0 * * * *"'));
    refusedAt(() => birth(root, "kill-cron", "cafe-ops", { packDir: cron }), "preflight", /clock trigger forbidden/);
    const float = plantedPackDir(root, "clinic-ops", (d) => rewrite(join(d, "demo.json"), '"fee_minor": 6500', '"fee_minor": 65.0001'));
    refusedAt(() => birth(root, "kill-float", "clinic-ops", { packDir: float }), "preflight", /float money rejected/);
    refusedAt(() => birth(root, "kill-cap", "cafe-ops", { dailyCapCents: NEG_MONEY.dailyFloat }), "preflight", /dailyCapCents must be a positive integer/);
    refusedAt(() => birth(root, "kill-nocap", "cafe-ops", { dailyCapCents: null }), "preflight", /dailyCapCents/);
    const pii = plantedPackDir(root, "clinic-ops", (d) =>
      rewrite(join(d, "edg.json"), '"allow reception create display_name @clinic"', '"allow reception create display_name,phone @clinic"'));
    refusedAt(() => birth(root, "kill-pii", "clinic-ops", { packDir: pii }), "compile", /EDG-P1[\s\S]*non-privileged tier "reception" would write pii/);
    const secret = plantedPackDir(root, "cafe-ops", (d) =>
      rewrite(join(d, "edg.json"), '"allow barista update status @cafe"', '"allow barista get payment_ref @cafe"'));
    refusedAt(() => birth(root, "kill-secret", "cafe-ops", { packDir: secret }), "compile", /EDG-P2/);
    const drift = plantedPackDir(root, "cafe-ops", (d) => rewrite(join(d, "pack.json"), '{ "id": "collected", "name": "Collected", "tone": "idle" },', ""));
    refusedAt(() => birth(root, "kill-drift", "cafe-ops", { packDir: drift }), "preflight", /stages of "order" .* must equal order.status enum/);
    const priv = plantedPackDir(root, "cafe-ops", (d) => rewrite(join(d, "pack.json"), '"CAFE_OPS_AGENT": "barista"', '"CAFE_OPS_AGENT": "owner"'));
    refusedAt(() => birth(root, "kill-priv", "cafe-ops", { packDir: priv }), "preflight", /privileged tier "owner"; agents never read pii/);
    const eco = plantedPackDir(root, "clinic-ops", (d) => rewrite(join(d, "pack.json"), '"target": { "cccDays": 12', '"target": { "cccDays": 60'));
    refusedAt(() => birth(root, "kill-eco", "clinic-ops", { packDir: eco }), "preflight", /target must beat baseline/);
    const realEmail = ["owner", "realcafe.co.uk"].join("@");
    const leak = plantedPackDir(root, "cafe-ops", (d) => rewrite(join(d, "pack.json"), '"about": "Runs the cafe"', `"about": "${realEmail}"`));
    refusedAt(() => birth(root, "kill-leak", "cafe-ops", { packDir: leak }), "compile", /pack\/pack\.json: private path, secret, or non-example email/);
    refusedAt(() => birth(root, "Bad_Slug", "cafe-ops"), "preflight", /invalid client slug/);
    for (const c of ["kill-cron", "kill-float", "kill-cap", "kill-nocap", "kill-pii", "kill-secret", "kill-drift", "kill-priv", "kill-eco", "kill-leak"]) {
      assert.equal(existsSync(join(root, c)), false, `${c} left a half-born repo`);
    }
  });

  test("never overwrites: a non-empty out dir is refused and left untouched; CLI exits 1 / 2", (t) => {
    const root = tempRoot(t, "siso-new-guard-");
    const taken = join(root, "taken");
    mkdirSync(taken);
    writeFileSync(join(taken, "keep.txt"), "mine\n");
    const takenBirth = { client: "taken", packDir: join(INDUSTRIES, "cafe-ops"), outDir: taken, dailyCapCents: 500, monthlyCapCents: 10_000 };
    refusedAt(() => birthClient(takenBirth), "write", /never overwrites/);
    assert.deepEqual(readdirSync(taken), ["keep.txt"]);
    const run = (args: readonly string[]) => spawnSync(process.execPath, [SISO_NEW, ...args], { encoding: "utf8", env: { ...process.env, TZ: "UTC" } });
    const float = run(["demo-x", "--pack", "cafe-ops", "--out-dir", join(root, "x"), "--daily-cap-cents", "1.5"]);
    assert.equal(float.status, 1);
    assert.match(float.stderr, /REFUSED at preflight[\s\S]*dailyCapCents must be a positive integer/);
    assert.equal(existsSync(join(root, "x")), false);
    assert.equal(run(["demo-x"]).status, 2);
    assert.equal(run(["demo-x", "--pack", "../escape"]).status, 2);
    assert.equal(run(["demo-x", "--pack", "no-such-pack", "--out-dir", join(root, "y")]).status, 1);
  });
});
