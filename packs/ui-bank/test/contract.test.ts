import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  MoneyError, canonicalJson, defineField, deltaBasisPoints, escapeHtml, fnv1a64, formatBasisPoints, formatCell, formatIsoDate,
  formatMinor, idempotencyKey, isCapability, isWriteCapability, isIsoDate, isSafeLabel, minorToPlain, parseCapability, parseCell, parseCellInput,
  parseCurrency, parseJson, parseMajorInput, sumMinor, toMinor, compareCells, readCell, showCell, titleField, ParseError, FieldError,
} from "../packages/contract/index.ts";
import { parseEdg } from "../packages/compiler/index.ts";
import { inputLabel } from "../packages/organs/index.ts";

const USD = parseCurrency("USD"), JPY = parseCurrency("JPY"), BHD = parseCurrency("BHD");

describe("contract: money is integer minor units", () => {
  it("accepts bigint, safe integers and digit strings; rejects every float", () => {
    assert.equal(toMinor(1999), 1999n);
    assert.equal(toMinor("-42"), -42n);
    assert.equal(toMinor(10n ** 20n), 10n ** 20n);
    for (const bad of [19.99, 0.1, Number.MAX_SAFE_INTEGER + 2, "1.5", "1e3", Number.NaN, Infinity, null, {}]) assert.throws(() => toMinor(bad),
      MoneyError);
  });
  it("formats with ISO 4217 digits and grouping, exactly, past 2^53", () => {
    assert.equal(formatMinor(toMinor(123456), USD), "$1,234.56");
    assert.equal(formatMinor(toMinor(-5), USD), "-$0.05");
    assert.equal(formatMinor(toMinor(1500), JPY), "¥1,500");
    assert.equal(formatMinor(toMinor(1234567), BHD), "1,234.567 BHD");
    assert.equal(formatMinor(toMinor(9007199254740993n), USD), "$90,071,992,547,409.93");
    assert.equal(minorToPlain(toMinor(-120), USD), "-1.20");
  });
  it("sums without floats: 0.1 + 0.2 is exactly 0.30", () => {
    assert.equal(sumMinor([toMinor(10), toMinor(20)]), 30n);
    assert.equal(formatMinor(sumMinor([toMinor(10), toMinor(20)]), USD), "$0.30");
    const huge = sumMinor([toMinor(Number.MAX_SAFE_INTEGER), toMinor(Number.MAX_SAFE_INTEGER)]);
    assert.equal(huge, 18014398509481982n);
  });
  it("parses typed major units by string surgery and refuses extra precision", () => {
    assert.equal(parseMajorInput("$1,234.5", USD), 123450n);
    assert.equal(parseMajorInput("-0.07", USD), -7n);
    assert.equal(parseMajorInput("1500", JPY), 1500n);
    assert.throws(() => parseMajorInput("1.234", USD), /2 decimal places/);
    assert.throws(() => parseMajorInput("12.5", JPY), /0 decimal places/);
    assert.throws(() => parseMajorInput("abc", USD), MoneyError);
  });
  it("computes deltas in basis points with integer math", () => {
    assert.equal(deltaBasisPoints(200n, 250n), 2500n);
    assert.equal(deltaBasisPoints(400n, 300n), -2500n);
    assert.equal(deltaBasisPoints(0n, 5n), null);
    assert.equal(formatBasisPoints(1234n), "12.34%");
    assert.equal(formatBasisPoints(-5n), "-0.05%");
    assert.equal(formatBasisPoints(5n, true), "+0.05%");
  });
});

describe("contract: Bedrock entity:action capabilities, never roles", () => {
  it("accepts entity:action and rejects role names and other grammars", () => {
    assert.ok(isCapability("ledger_line:list"));
    assert.ok(isCapability("approval:update"));
    for (const bad of ["admin", "owner", "ledger.read", "Ledger:list", "ledger:decide", "ledger:", ":list", 42]) assert.equal(isCapability(bad), false,
      String(bad));
    assert.throws(() => parseCapability("admin"), /no role names/);
  });
  it("tells writes from reads", () => {
    assert.ok(isWriteCapability(parseCapability("approval:update")));
    assert.equal(isWriteCapability(parseCapability("approval:list")), false);
  });
});

describe("contract: idempotency keys are deterministic", () => {
  it("canonical JSON sorts keys and writes bigint as digits", () => {
    assert.equal(canonicalJson({ b: 1, a: [true, null, 5n], c: undefined }), '{"a":[true,null,"5"],"b":1}');
    assert.throws(() => canonicalJson(Number.NaN), RangeError);
  });
  it("same scope + payload -> same key; any change -> different key", () => {
    const k1 = idempotencyKey("edit", { row: "r1", to: 100n });
    assert.equal(k1, idempotencyKey("edit", { to: 100n, row: "r1" }));
    assert.match(k1, /^idem-edit-[0-9a-f]{16}$/);
    assert.notEqual(k1, idempotencyKey("edit", { row: "r1", to: 101n }));
    assert.notEqual(k1, idempotencyKey("other", { row: "r1", to: 100n }));
  });
  it("FNV-1a 64 matches the published test vectors", () => {
    assert.equal(fnv1a64(""), "cbf29ce484222325");
    assert.equal(fnv1a64("a"), "af63dc4c8601ec8c");
    assert.equal(fnv1a64("foobar"), "85944171f73967e8");
  });
});

describe("contract: text, JSON and dates", () => {
  it("escapes HTML and flags unsafe labels", () => {
    assert.equal(escapeHtml(`<a href="x" onclick='y'>&\``), "&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&#96;");
    assert.ok(isSafeLabel("Monthly retainer (USD)"));
    for (const bad of ["<script>alert(1)</script>", "x onerror=alert(1)", "javascript:alert(1)", "&lt;b&gt;", "tab\u0007bell",
      "`${x}`"]) assert.equal(isSafeLabel(bad), false, bad);
  });
  it("parseJson wraps syntax errors in a typed error", () => {
    assert.deepEqual(parseJson('{"a":1}'), { a: 1 });
    assert.throws(() => parseJson("{nope", "brand.json"), ParseError);
  });
  it("validates real calendar dates only", () => {
    assert.ok(isIsoDate("2028-02-29"));
    for (const bad of ["2027-02-29", "2026-13-01", "2026-04-31", "26-01-01", "2026-1-1"]) assert.equal(isIsoDate(bad), false, bad);
    assert.equal(formatIsoDate("2026-11-03" as Parameters<typeof formatIsoDate>[0]), "3 Nov 2026");
  });
});

describe("contract: typed fields", () => {
  const amount = defineField("amount", "money_minor", { currency: USD, min: 0n, required: true });
  const stage = defineField("stage", "enum", { values: ["lead", "won"] });
  const seats = defineField("seats", "int", { min: 1n, max: 10n });
  const email = defineField("email", "string", { format: "email", maxLength: 40 });
  it("parseCell rejects floats in money and int fields", () => {
    assert.equal(parseCell(amount, 1999), 1999n);
    assert.throws(() => parseCell(amount, 19.99), FieldError);
    assert.throws(() => parseCell(seats, 2.5), FieldError);
    assert.throws(() => parseCell(amount, null), /required/);
    assert.throws(() => parseCell(stage, "lost"), FieldError);
  });
  it("parseCellInput validates what a person types", () => {
    assert.deepEqual(parseCellInput(amount, "12.30"), { ok: true, value: 1230n });
    assert.equal(parseCellInput(amount, "-1").ok, false);
    assert.equal(parseCellInput(amount, "").ok, false);
    assert.deepEqual(parseCellInput(seats, "3"), { ok: true, value: 3 });
    assert.equal(parseCellInput(seats, "11").ok, false);
    assert.equal(parseCellInput(seats, "2.5").ok, false);
    assert.equal(parseCellInput(email, "not-an-email").ok, false);
    assert.deepEqual(parseCellInput(stage, "won"), { ok: true, value: "won" });
  });
  it("formats and orders by kind (bigint money compares numerically, nulls last)", () => {
    assert.equal(formatCell(amount, 123456n), "$1,234.56");
    assert.equal(formatCell(stage, "won"), "Won");
    assert.equal(formatCell(seats, null), "—");
    assert.ok(compareCells(amount, -5n, 3n) < 0);
    assert.ok(compareCells(amount, 10n ** 18n, 9n) > 0);
    assert.ok(compareCells(stage, "lead", "won") < 0);
    assert.ok(compareCells(seats, null, 1) > 0);
  });
});

describe("a figure carries its unit, so its name does not", () => {
  it("whole percents have no decimals; the rest keep two", () => {
    const f = defineField("done_bp", "int", { unit: "bp" });
    assert.equal(formatCell(f, 6200), "62%");
    assert.equal(formatCell(f, 225), "2.25%");
  });
  it("a graph field is named without its unit, and a form says it", () => {
    const edg = parseEdg({ edg: 2, name: "x", schema: "x", tenant: "t_id", idempotency: true, audit: true, cursorPagination: true, tiers: {
      owner: "privileged" }, entities: { job: { path: "/jobs", table: "jobs", primaryKey: "id", fields: { id: "uuid public generated",
        done_bp: "int internal nullable", length_minutes: "int internal nullable" }, scopes: { all_rows: "" }, rules: ["allow owner * * @all_rows"] } } });
    const [, done, length] = edg.entities["job"]?.fields ?? [];
    assert.deepEqual([done?.label, length?.label], ["Done", "Length"]);
    assert.ok(length !== undefined && inputLabel(length) === "Length, in minutes");
  });
});

describe("linked records are read by name", () => {
  const patron = defineField("patron", "ref", { ref: "patron" });
  const row = { id: "o-1", values: { patron: "p-01" }, labels: { patron: "Ada Lovelace" } };

  it("the name is shown, and the id only when nobody gave a name", () => {
    assert.equal(showCell(patron, row), "Ada Lovelace");
    assert.equal(showCell(patron, { id: "o-1", values: { patron: "p-01" } }), "p-01");
    assert.equal(readCell(patron, { id: "o-1", values: {} }), null);
  });

  it("a record is named by its name or title, else its first required text", () => {
    const f = (key: string, required = false): ReturnType<typeof defineField> => defineField(key, "string", { required });
    assert.equal(titleField([f("id"), f("email", true), f("name", true)])?.key, "name");
    assert.equal(titleField([f("id", true), f("note"), f("address", true)])?.key, "address");
    assert.equal(titleField([defineField("n", "int")]), null);
  });
});
