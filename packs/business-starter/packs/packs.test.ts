import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { BirthRefusal, birthClient } from "./birth.ts";
import { admitSpend, mergeOverlay, scanLeaks, triggerError, validateCostCap, validateEconomics, validatePack } from "./pack-contract.ts";
import { crossCheckPackGraph } from "./pack-graph.ts";
import { parseJson } from "../../../packages/contract/contract.api.ts";
import { parseSpecText } from "../../../packages/edg/index.ts";

const NEG_MONEY_RAW = parseJson(readFileSync(new URL("./fixtures/negative-money.json", import.meta.url), "utf8"));
const negNum = (k: string): number => {
  if (typeof NEG_MONEY_RAW === "object" && NEG_MONEY_RAW !== null && !Array.isArray(NEG_MONEY_RAW)) {
    const v = Reflect.get(NEG_MONEY_RAW, k);
    if (typeof v === "number") return v;
  }
  throw new Error(`missing fixture number ${k}`);
};
const NEG_MONEY = { dailyFloat: negNum("dailyFloat"), centsFloat: negNum("centsFloat"), halfCent: negNum("halfCent") };

const INDUSTRIES = new URL("./industries/", import.meta.url).pathname;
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

describe("PACK_CONTRACT", () => {
  test("all shipped packs validate cleanly (contract, ExO economics, pack<->graph)", () => {
    for (const id of PACK_IDS) {
      const pack = load(id, "pack.json");
      assert.deepEqual(validatePack(pack, load(id, "demo.json")), [], id);
      assert.deepEqual(crossCheckPackGraph(pack, parseSpecText(readFileSync(join(INDUSTRIES, id, "edg.json"), "utf8"))), [], id);
      assert.deepEqual(scanLeaks(readFileSync(join(INDUSTRIES, id, "pack.json"), "utf8"), id), []);
    }
  });

  test("a shipped pack says contract 2, so a host that counts whole units cannot show its money 100 times too big; 1 still reads", () => {
    for (const id of PACK_IDS) assert.equal(load(id, "pack.json")["contract"], 2, id);
    assert.deepEqual(validatePack({ ...load("cafe-ops", "pack.json"), contract: 1 }, load("cafe-ops", "demo.json")), []);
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
    has(validatePack({ ...pack, contract: 3 }), /contract must be 1 or 2/);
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
});
