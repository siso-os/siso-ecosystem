// The anti-rewrite gate (UIB-01..07): planted violations, clean fixtures, rule edges, the bin, and Proof A:
// the gate over every React 19 module this repo compiles into .out/examples/ finds ZERO violations.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gateFixtures } from "../test-support/gate-fixtures.ts";
import { makeGapReceipt, parseGapLog } from "../packages/shared/index.ts";
import { maskComments, scanSource } from "../packages/gate/index.ts";
import type { RuleId } from "../packages/gate/index.ts";
import { EXAMPLE_APPS, loadExample } from "../bin/build-examples.ts";
import { runGate } from "../bin/siso-ui-gate.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FIXTURES = gateFixtures();
const BIN = fileURLToPath(new URL("../bin/siso-ui-gate.ts", import.meta.url));
const run = promisify(execFile);
const scanFixture = async (name: string) => scanSource(`app/${name}`, await readFile(join(FIXTURES, name), "utf8"), "house-a");
const rules = (findings: ReadonlyArray<{ rule: RuleId }>): RuleId[] => [...new Set(findings.map((f) => f.rule))].toSorted();

// ---------------------------------------------------------------- the 7 planted violations

const PLANTED: Array<[string, RuleId[], number]> = [
  ["uib-01-raw-table.tsx", ["UIB-01"], 5],
  ["uib-02-fetch-in-effect.tsx", ["UIB-02"], 5],
  ["uib-03-float-money.ts", ["UIB-03"], 2],
  ["uib-04-raw-modal.tsx", ["UIB-04"], 4],
  ["uib-05-hex-colors.css", ["UIB-05"], 2],
  ["uib-06-wizard-state.tsx", ["UIB-06"], 4],
  ["uib-07-unsigned-exception.tsx", ["UIB-01", "UIB-07"], 4],
];

for (const [fixture, expected, firstLine] of PLANTED) {
  test(`planted ${fixture} is caught by exactly ${expected.join(" + ")}`, async () => {
    const result = await scanFixture(fixture);
    assert.deepEqual(rules(result.findings), expected);
    assert.equal(result.findings[0]?.line, firstLine);
    assert.ok(result.findings.every((f) => f.suggest.length > 0), "every finding names the fix");
    assert.deepEqual(result.exceptions, [], "no planted violation is excused");
  });
}

test("uib-07: the unsigned hatch does NOT suppress the table under it", async () => {
  const result = await scanFixture("uib-07-unsigned-exception.tsx");
  assert.deepEqual(result.findings.map((f) => `${f.rule}@${f.line}`), ["UIB-07@4", "UIB-01@5"]);
  assert.match(result.findings[0]?.message ?? "", /missing or malformed gap id/);
  assert.deepEqual(result.gapInputs, []);
});

// ---------------------------------------------------------------- the 2 clean fixtures

test("clean: organ usage, comments, an apostrophe, an anchor href and a URL raise nothing", async () => {
  const result = await scanFixture("clean-organ-usage.tsx");
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.exceptions, []);
});

test("clean: a valid signed exception suppresses its rule AND emits a gap receipt", async () => {
  const result = await scanFixture("clean-signed-exception.tsx");
  assert.deepEqual(result.findings, []);
  assert.equal(result.exceptions.length, 1);
  assert.equal(result.exceptions[0]?.gapId, "gap-7f3a2c");
  assert.deepEqual(result.exceptions[0]?.suppressed.map((f) => f.rule), ["UIB-01"]);
  const [input] = result.gapInputs;
  assert.ok(input);
  assert.equal(input.blockedOrgan, "record-table");
  assert.match(input.reason, /^UIB-01 print-only remittance slip/);
  const receipt = makeGapReceipt(input, "gate", "2026-12-10T00:00:00Z");
  assert.equal(parseGapLog(JSON.stringify(receipt)).receipts.length, 1, "the gate's receipt is a valid, sealed GapReceipt");
});

// ---------------------------------------------------------------- rule edges, each rule both ways

const tsx = (body: string) => scanSource("app/x.tsx", body).findings.map((f) => f.rule);

test("UIB-01: role=grid counts; the Bank's organ source may write tables; a repo name never exempts a path", () => {
  assert.deepEqual(tsx(`<div role="grid">`), ["UIB-01"]);
  assert.deepEqual(scanSource("packages/organs/record-table/table.tsx", "<table>").findings, []);
  assert.deepEqual(scanSource("/home/user/siso-ui-bank/app/table.tsx", "<table>").findings.map((f) => f.rule), ["UIB-01"]);
});

test("UIB-02: fetch in a non-effect handler is fine; axios in an effect is not", () => {
  assert.deepEqual(tsx(`const onClick = () => fetch("/x");`), []);
  assert.deepEqual(tsx(`useEffect(() => {\n  axios.get("/x");\n}, []);`), ["UIB-02"]);
});

test("UIB-03: toFixed(2) only bites near money words", () => {
  assert.deepEqual(scanSource("a.ts", "const pct = ratio.toFixed(2);").findings, []);
  assert.deepEqual(scanSource("a.ts", "const label = balance.toFixed(2);").findings.map((f) => f.rule), ["UIB-03"]);
});

test("UIB-04: role=dialog is caught; fixed without inset-0 is not", () => {
  assert.deepEqual(tsx(`<div role="dialog" aria-label="x">`), ["UIB-04"]);
  assert.deepEqual(tsx(`<header className="fixed top-0 z-50">`), []);
});

test("UIB-05: hex in TSX is caught; brand.json and DNA files may hold colours; private #fields are not colours", () => {
  assert.deepEqual(tsx(`<p className="text-[#ff0000]">`), ["UIB-05"]);
  assert.deepEqual(scanSource("brand/dna/palette.dna.css", "--siso-fg: #111;").findings, []);
  assert.deepEqual(scanSource("brand.json", `{"fg":"#111"}`).findings, []);
  assert.deepEqual(scanSource("a.ts", "this.#abc = 1;").findings, []);
});

test("UIB-06: step state without a <form> is not a wizard", () => {
  assert.deepEqual(tsx(`const [currentStep] = useState(1);\nreturn <div />;`), []);
});

test("UIB-07: hatches need gap id AND reason; a scoped hatch only covers its own rule", () => {
  assert.deepEqual(tsx(`// ui-bank-exception: gap-42\n<table>`), ["UIB-07", "UIB-01"], "gap id without a reason");
  assert.deepEqual(tsx(`// ui-bank-exception:\n<table>`), ["UIB-07", "UIB-01"]);
  const scoped = scanSource("x.tsx", `// ui-bank-exception: gap-42 UIB-04 vendor overlay\n<table role="dialog">`);
  assert.deepEqual(scoped.findings.map((f) => f.rule), ["UIB-01"]);
  assert.deepEqual(scoped.exceptions[0]?.suppressed.map((f) => f.rule), ["UIB-04"]);
  const unscoped = scanSource("x.tsx", `<table role="dialog"> {/* ui-bank-exception: gap-42 vendor overlay */}`);
  assert.deepEqual(unscoped.findings, []);
  assert.deepEqual(unscoped.exceptions[0]?.suppressed.map((f) => f.rule), ["UIB-01", "UIB-04"]);
  assert.deepEqual(tsx(`const s = "ui-bank-exception: gap-42 not a comment";\n<table>`), ["UIB-01"], "a string is not a hatch");
  assert.deepEqual(tsx(`// ui-bank-exception: gap-42 too far away\n\n<table>`), ["UIB-01"], "a hatch covers its line and the next only");
});

test("maskComments keeps line structure and strings", () => {
  const src = `a // b\nc /* d\ne */ f "g // h" 'i'`;
  const masked = maskComments(src);
  assert.equal(masked.split("\n").length, src.split("\n").length);
  assert.equal(masked.length, src.length);
  assert.ok(masked.includes(`"g // h"`));
  assert.ok(!masked.includes("b") && !masked.includes("d"));
});

// ---------------------------------------------------------------- the bin

test("bin: exits 1 on the fixtures dir, 0 on a clean file, and emits sealed gap receipts", async () => {
  const root = await mkdtemp(join(tmpdir(), "ui-gate-"));
  try {
    const dirty = await run(process.execPath, [BIN, FIXTURES, "--json", "--repo-id", "house-a", "--emit-gaps", root]).then(
      () => assert.fail("fixtures must fail the gate"),
      (error: unknown) => error,
    );
    const stdout = typeof dirty === "object" && dirty !== null && "stdout" in dirty ? String(dirty.stdout) : "";
    const report: unknown = JSON.parse(stdout);
    assert.ok(typeof report === "object" && report !== null && "findings" in report && Array.isArray(report.findings));
    assert.deepEqual(rules(report.findings), ["UIB-01", "UIB-02", "UIB-03", "UIB-04", "UIB-05", "UIB-06", "UIB-07"]);
    const log = parseGapLog(await readFile(join(root, ".siso", "ui-bank-gaps.jsonl"), "utf8"));
    assert.equal(log.receipts.length, 1);
    assert.equal(log.receipts[0]?.gapId, "gap-7f3a2c");
    assert.equal(log.receipts[0]?.source, "gate");
    const clean = await run(process.execPath, [BIN, join(FIXTURES, "clean-organ-usage.tsx")]);
    assert.match(clean.stdout, /0 finding\(s\)/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Proof A: the self-gate

/** Compiles every example exactly like `npm run build:examples` and writes it to .out/examples/. */
function buildExamples(): string[] {
  const tsxFiles: string[] = [];
  for (const app of EXAMPLE_APPS) {
    const out = join(ROOT, ".out", "examples", app);
    mkdirSync(out, { recursive: true });
    for (const [name, text] of Object.entries(loadExample(app).files)) {
      writeFileSync(join(out, name), text);
      if (name.endsWith(".tsx")) tsxFiles.push(join(".out", "examples", app, name));
    }
  }
  return tsxFiles.toSorted();
}

test("PROOF A: the gate finds ZERO violations in all 10 compiled React 19 screens in .out/examples/", async () => {
  const files = buildExamples();
  assert.equal(files.length, 10, files.join(", "));
  const results = await runGate(files, "siso-ui-bank", ROOT);
  assert.equal(results.length, 10);
  for (const r of results) {
    assert.equal(r.sealed, true, `${r.file} carries a valid siso-ui-bank seal`);
    assert.deepEqual(r.findings.map((f) => `${f.file}:${f.line} ${f.rule} ${f.message}`), [], r.file);
    assert.deepEqual(r.exceptions, [], `${r.file} needs no escape hatch`);
  }
});

test("PROOF A teeth: the exemption comes from the seal, not the path; one hand-edited byte brings every rule back", async () => {
  const engagements = loadExample("agency-ops").files["Engagements.tsx"] ?? "";
  const path = ".out/examples/agency-ops/Engagements.tsx";
  assert.deepEqual(scanSource(path, engagements).findings, []);
  const unsealed = engagements.slice(engagements.indexOf("\n") + 1);
  assert.deepEqual([...new Set(scanSource(path, unsealed).findings.map((f) => f.rule))], ["UIB-01"],
    "the same markup without its seal is a hand-written table");
  const edited = engagements.replace("Export CSV", "Export CSV!");
  assert.notEqual(edited, engagements);
  const tampered = scanSource(path, edited).findings;
  assert.equal(tampered[0]?.rule, "UIB-07");
  assert.match(tampered[0]?.message ?? "", /broken siso-ui-bank seal/);
  assert.ok(tampered.some((f) => f.rule === "UIB-01"), "a broken seal exempts nothing");
  const patrons = loadExample("atelier-os").files["Patrons.tsx"] ?? "";
  const hex = patrons.replace("export function Patrons", "const BRAND = \"#ff0000\";\nexport function Patrons");
  assert.ok(scanSource(".out/examples/atelier-os/Patrons.tsx", hex).findings.some((f) => f.rule === "UIB-07"),
    "edits are caught even when they add other violations");
});
