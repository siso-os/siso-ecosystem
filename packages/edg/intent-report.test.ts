// EDG Intent Report proofs: deterministic plain-English sections from the real cafe-ops graph, a computed lattice diff,
// planted law violations (exit 1, failing law named in plain English) and planted soundness tampers (SoundnessError / exit 2).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSpecText } from "./compiler.ts";
import {
  assertIntentReportSound, diffIntentReports, LAW_IDS, LAW_TEXT, proveGraph, renderIntentReport, runCli, SoundnessError,
} from "./intent-report.ts";
import type { IntentReport, LawRow } from "./intent-report.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const CLI = join(HERE, "intent-report.ts");
const CAFE_PATH = join(HERE, "examples", "cafe-ops.edg.json");
const CAFE = readFileSync(CAFE_PATH, "utf8");
const tmp = mkdtempSync(join(tmpdir(), "edg-intent-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

function edit(from: string, to: string, text = CAFE): string {
  assert.ok(text.includes(from), `fixture edit anchor missing: ${from}`);
  return text.replace(from, to);
}
function file(name: string, text: string): string {
  const p = join(tmp, name);
  writeFileSync(p, text);
  return p;
}
function cli(args: readonly string[]): { code: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...process.env, TZ: "UTC" } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

const BARISTA_CUSTOMER = "barista can view customer.id, customer.display_name (rows: all in their tenant); "
  + "cannot view customer.phone, customer.email (pii), customer.loyalty_minor (minor_money), customer.created_at (internal); "
  + "secret fields are unreachable across all tiers";
// Planted P1 + P2 leak: barista reads customer phone (pii) and card_token (secret) tenant-wide.
const LEAKY = edit("allow barista list,get id,display_name @cafe", "allow barista list,get id,display_name,phone,card_token @cafe");
// The founder's example change: a new manager tier that reads a new payroll total.
const PAYROLL = edit('"order": {', `"payroll": {
      "path": "/payroll", "table": "payroll", "primaryKey": "id",
      "fields": { "id": "uuid public generated", "staff_name": "text internal required max=60", "total_cents": "bigint minor_money required min=0" },
      "scopes": { "cafe": "" },
      "rules": [ "allow owner * * @cafe", "allow manager list,get * @cafe" ]
    },
    "order": {`, edit('"anonymous": "anonymous" }', '"anonymous": "anonymous", "manager": "" }'));

describe("intent report on the real cafe-ops graph", () => {
  const graph = parseSpecText(CAFE);
  const proof = proveGraph(graph);
  const report = renderIntentReport(graph, proof);

  it("proves every law P1-P10 and exits 0", () => {
    assert.equal(proof.ok, true);
    assert.ok(proof.cells.plan > 0 && proof.cells.artifact > 0, "both halves ran");
    assert.deepEqual(report.laws.map((l) => [l.id, l.trust, l.color]), LAW_IDS.map((id) => [id, "PROVEN", "green"]));
    assert.equal(report.exitCode, 0);
    assert.equal(report.headline, "EDG INTENT REPORT cafe-ops: ALL 10 LAWS PROVEN (exit 0)");
    for (const id of LAW_IDS) assert.match(report.text, new RegExp(`^PROVEN +${id} +${LAW_TEXT[id]} \\(closed over \\d+ plan \\+ \\d+ artifact cells\\)$`, "m"));
  });

  it("says in plain English that baristas see display_name and never phone or email", () => {
    assert.ok(report.access.includes(BARISTA_CUSTOMER), report.access.join("\n"));
    const barista = report.access.filter((l) => l.startsWith("barista ") && l.includes("customer."));
    assert.equal(barista.length, 1);
    const canView = barista[0]?.split("; cannot view ")[0] ?? "";
    assert.match(canView, /customer\.display_name/);
    assert.doesNotMatch(canView, /customer\.(phone|email|card_token)/);
    assert.ok(report.access.includes("anonymous cannot view any customer field; secret fields are unreachable across all tiers"));
    assert.ok(report.access.some((l) => l.startsWith("customer can view customer.id") && l.includes("(rows: only their own, where id = their subject id)")));
    assert.ok(report.text.includes(`- ${BARISTA_CUSTOMER}\n`));
  });

  it("lists every minor_money field and every write command's idempotency + audit status", () => {
    assert.ok(report.money.includes("- customer.loyalty_minor: bigint minor units [P7 PROVEN]; readable by owner, customer; written by owner (create, update)"));
    assert.ok(report.money.includes("- order.total_minor: bigint minor units [P7 PROVEN]; readable by owner, barista, customer; "
      + "written by owner (create, update), customer (create)"));
    assert.ok(report.money.includes("- barista update order (status): Idempotency-Key required [P3 PROVEN]; audit row appended [P4 PROVEN]"));
    assert.ok(report.money.includes("- customer create order (items_summary, total_minor, currency, pickup_note), touches money (total_minor): "
      + "Idempotency-Key required [P3 PROVEN]; audit row appended [P4 PROVEN]"));
    const commands = report.money.slice(report.money.indexOf("Write commands:") + 1);
    assert.equal(commands.length, 9, "owner 6 + barista 1 + customer 2 write commands");
    for (const c of commands) assert.match(c, /Idempotency-Key required \[P3 PROVEN\]; audit row appended \[P4 PROVEN\]$/);
  });

  it("is deterministic and the CLI renders the same text with exit 0", () => {
    assert.equal(renderIntentReport(graph, proveGraph(graph)).text, report.text);
    const r = cli([CAFE_PATH]);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.includes(`- ${BARISTA_CUSTOMER}\n`));
    assert.equal(r.stdout.split("\n")[0], "EDG INTENT REPORT cafe-ops: ALL 10 LAWS PROVEN (exit 0)");
  });

  it("main guard is symlink-safe", () => {
    const link = join(tmp, "intent-report-link.ts");
    symlinkSync(CLI, link);
    const r = spawnSync(process.execPath, [link, CAFE_PATH], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /ALL 10 LAWS PROVEN/);
  });

  it("a static-only proof never claims more than it ran: P5/P6 ASSUMED, P9/P10 CHECKED, exit 1", () => {
    const s = renderIntentReport(graph, proveGraph(graph, { staticOnly: true }));
    const trust = Object.fromEntries(s.laws.map((l) => [l.id, l.trust]));
    assert.deepEqual(trust, { P1: "PROVEN", P2: "PROVEN", P3: "PROVEN", P4: "PROVEN", P5: "ASSUMED", P6: "ASSUMED",
      P7: "PROVEN", P8: "PROVEN", P9: "CHECKED", P10: "CHECKED" });
    assert.equal(s.exitCode, 1);
    assert.equal(cli([CAFE_PATH, "--static"]).code, 1);
  });
});

describe("what changed: computed lattice diff", () => {
  const before = parseSpecText(CAFE);

  it("adding a tier read and a money field emits exact ADDED READ / NEW MONEY FIELD lines", () => {
    const lines = diffIntentReports(before, parseSpecText(PAYROLL));
    for (const want of [
      "NEW TIER: manager", "NEW ENTITY: payroll",
      "ADDED READ: manager can view payroll.total_cents", "ADDED READ: owner can view payroll.total_cents",
      "NEW MONEY FIELD: payroll.total_cents", "ADDED WRITE: owner can update payroll.total_cents",
    ]) assert.ok(lines.includes(want), `missing ${want}\n${lines.join("\n")}`);
    assert.ok(!lines.some((l) => l.startsWith("REMOVED")), "nothing was removed");
  });

  it("widening one barista read and adding an order money field", () => {
    const widened = parseSpecText(edit("allow barista list,get id,display_name @cafe", "allow barista list,get id,display_name,loyalty_minor @cafe",
      edit('"placed_at":     "timestamptz internal generated"', '"placed_at":     "timestamptz internal generated",\n        "tip_minor": "bigint minor_money default=0 min=0"')));
    const lines = diffIntentReports(before, widened);
    assert.ok(lines.includes("ADDED READ: barista can view customer.loyalty_minor"), lines.join("\n"));
    assert.ok(lines.includes("NEW MONEY FIELD: order.tip_minor"));
    assert.ok(lines.includes("ADDED READ: customer can view order.tip_minor"));
    assert.deepEqual(diffIntentReports(widened, before).filter((l) => l.startsWith("REMOVED READ: barista")), ["REMOVED READ: barista can view customer.loyalty_minor"]);
  });

  it("no change says so; --before renders Section 3 through the CLI", () => {
    assert.deepEqual(diffIntentReports(before, parseSpecText(CAFE)), []);
    const r = cli([file("payroll.json", PAYROLL), "--before", CAFE_PATH]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^3\. WHAT CHANGED$/m);
    assert.match(r.stdout, /^- ADDED READ: manager can view payroll\.total_cents$/m);
    assert.match(r.stdout, /^- NEW MONEY FIELD: payroll\.total_cents$/m);
    assert.match(r.stdout, /^4\. LAW & TRUST TABLE/m);
  });
});

describe("planted law violations exit 1 and name the failing law in plain English", () => {
  const graph = parseSpecText(LEAKY);
  const proof = proveGraph(graph);
  const report = renderIntentReport(graph, proof);

  it("pii + secret exposed to barista: P1 and P2 FAILED with counterexamples", () => {
    assert.equal(report.exitCode, 1);
    const row = (id: string): LawRow | undefined => report.laws.find((l) => l.id === id);
    assert.equal(row("P1")?.trust, "FAILED");
    assert.equal(row("P1")?.color, "red");
    assert.equal(row("P2")?.trust, "FAILED");
    assert.match(report.text, /^FAILED +P1 +Each tier sees only the pii, internal and money fields its rules and scopes allow \(2 finding\(s\)\)$/m);
    assert.match(report.text, /^FAILED +P2 +Secret fields can never be read or written through generated code/m);
    assert.ok(report.text.includes('- customer / barista / list / phone (pii) / scope cafe: non-privileged tier "barista" would read pii under scope "cafe"'));
    assert.ok(report.access.some((l) => l.startsWith("barista can view") && l.includes("customer.phone (pii, VIOLATES P1)")
      && l.includes("customer.card_token (secret, VIOLATES P2)")));
    assert.ok(!report.text.includes("secret fields are unreachable across all tiers"), "no green claim while P2 fails");
    assert.match(report.headline, /NOT PROVEN \(exit 1\): P1 FAILED, P2 FAILED/);
  });

  it("CLI exits 1 on the planted leak and on float money", () => {
    const r = cli([file("leaky.json", LEAKY)]);
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stdout, /^FAILED +P1 +Each tier sees only/m);
    const float = cli([file("float.json", edit('"total_minor":   "bigint minor_money required min=0"', '"total_minor":   "float minor_money required min=0"'))]);
    assert.equal(float.code, 1, float.stderr);
    assert.match(float.stdout, /^FAILED +P7 +Money is stored as whole minor units, never as a float/m);
    assert.match(float.stdout, /order\.total_minor: float, but money must be whole minor units \[P7 FAILED\]/);
  });
});

describe("soundness: a view can never hide a failing law or upgrade a trust class (exit 2)", () => {
  const leaky = parseSpecText(LEAKY);
  const leakyProof = proveGraph(leaky);
  const failing = renderIntentReport(leaky, leakyProof);
  const cafe = parseSpecText(CAFE);
  const staticProof = proveGraph(cafe, { staticOnly: true });
  const swap = (r: IntentReport, id: string, patch: Partial<LawRow>): IntentReport =>
    ({ ...r, laws: r.laws.map((l) => (l.id === id ? { ...l, ...patch } : l)) });

  it("views that hide or upgrade throw SoundnessError", () => {
    assert.throws(() => renderIntentReport(leaky, leakyProof, { hide: ["P1"] }), SoundnessError);
    assert.throws(() => renderIntentReport(leaky, leakyProof, { trust: { P1: "PROVEN" } }), /upgrade P1 from FAILED to PROVEN/);
    assert.throws(() => renderIntentReport(cafe, staticProof, { trust: { P5: "PROVEN" } }), /upgrade P5 from ASSUMED to PROVEN/);
    assert.throws(() => renderIntentReport(cafe, staticProof, { hide: ["P9"] }), /hide P9 \(CHECKED\)/);
    assert.throws(() => renderIntentReport(cafe, proveGraph(cafe), { trust: { P3: "CHECKED" } }), /change P3 from PROVEN to CHECKED/);
  });

  it("a view may collapse PROVEN laws, and says so", () => {
    const r = renderIntentReport(cafe, proveGraph(cafe), { hide: ["P3", "P4"] });
    assert.equal(r.exitCode, 0);
    assert.doesNotMatch(r.text, /^PROVEN +P3 /m);
    assert.match(r.text, /^\(2 PROVEN law\(s\) collapsed by this view: P3, P4\)$/m);
  });

  it("tampered reports fail assertIntentReportSound", () => {
    assert.doesNotThrow(() => assertIntentReportSound(failing, leakyProof));
    const cases: ReadonlyArray<readonly [string, IntentReport, RegExp]> = [
      ["upgrade", swap(failing, "P1", { trust: "PROVEN", color: "green", findings: [], basis: "closed" }), /upgrades P1 from FAILED to PROVEN/],
      ["repaint", swap(failing, "P1", { color: "green" }), /repaints P1 green/],
      ["hide row", swap(failing, "P1", { shown: false }), /hides P1 \(FAILED\)/],
      ["drop law", { ...failing, laws: failing.laws.filter((l) => l.id !== "P2") }, /hides law P2 entirely/],
      ["drop finding", swap(failing, "P1", { findings: failing.laws[0]?.findings.slice(1) ?? [] }), /hides 1 failing node\(s\) of P1/],
      ["green exit", { ...failing, exitCode: 0 }, /exits 0 but the proof demands 1/],
      ["text repaint", { ...failing, text: failing.text.replace(/^FAILED   P1 .*$/m, "PROVEN   P1   all good") }, /rewrites the P1 row/],
      ["text hides findings", { ...failing, text: failing.text.replace(/^ {14}- customer \/ barista \/ list \/ phone.*\n/m, "") }, /hides findings under P1/],
      ["green tag", { ...failing, text: failing.text.replace("[P7 PROVEN]", "[P2 PROVEN]") }, /tags P2 as PROVEN, but the proof says FAILED/],
      ["green headline", { ...failing, headline: "EDG INTENT REPORT cafe-ops: ALL 10 LAWS PROVEN (exit 0)" }, /headline/],
    ];
    for (const [name, tampered, re] of cases) assert.throws(() => assertIntentReportSound(tampered, leakyProof), (e: unknown) => e instanceof SoundnessError && re.test(e.message), name);
    // A doctored proof that claims ok while carrying findings is itself unsound.
    assert.throws(() => renderIntentReport(leaky, { ...leakyProof, ok: true }), SoundnessError);
  });

  it("CLI exits 2 on hide / upgrade views and on invalid input", () => {
    const leakyPath = file("leaky2.json", LEAKY);
    for (const args of [[leakyPath, "--hide", "P1"], [leakyPath, "--trust", "P1=PROVEN"], [CAFE_PATH, "--static", "--trust", "P5=PROVEN"]]) {
      const r = cli(args);
      assert.equal(r.code, 2, `${args.join(" ")}\n${r.stdout}`);
      assert.match(r.stderr, /^intent-report SOUNDNESS VIOLATION: /);
      assert.equal(r.stdout, "", "nothing is rendered when the view is unsound");
    }
    for (const args of [[], [file("bad.json", "{ not json")], [join(tmp, "missing.json")], [CAFE_PATH, "--hide", "P99"], [CAFE_PATH, "--nope"]]) {
      const r = cli(args);
      assert.equal(r.code, 2, `${args.join(" ")}\n${r.stdout}`);
      assert.match(r.stderr, /^intent-report INVALID INPUT: /);
    }
    const lines: string[] = [];
    assert.equal(runCli([CAFE_PATH, "--hide", "P3"], (s) => lines.push(s), (s) => lines.push(s)), 0);
  });
});
