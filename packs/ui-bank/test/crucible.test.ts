// The crucible's pure half (no browser): WCAG maths, judgement, overflow, AX reading, sealed receipts, the
// loopback server and the page matrix. The real-Chrome half runs in `npm run crucible:examples`
// (test/chrome/*.chrome.spec.ts + bin/run-crucible.ts).
import assert from "node:assert/strict";
import { checkProbeSyntax } from "../test-support/probe.ts";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildReceipt, contrastRatio, parseColor, horizontalOverflow, isTheme, judge, measureExpression, missingAxLabels, pageStem, readMeasure, THEMES,
  verifyReceipt, VIEWPORTS } from "../packages/crucible/index.ts";
import type { JudgedRun, PageRun, Theme } from "../packages/crucible/index.ts";
import { buildCruciblePages, checkControls, checkReceipt, parseCrucibleArgs, serveDir } from "../bin/run-crucible.ts";

const FIXTURES = fileURLToPath(new URL("../packages/crucible/fixtures/", import.meta.url));

// ---------------------------------------------------------------- pure half

test("contrast: the in-page WCAG maths (same source Chrome runs) matches known ratios", () => {
  assert.equal(Math.round(contrastRatio([0, 0, 0, 1], [255, 255, 255, 1]) * 100) / 100, 21);
  assert.equal(Math.round(contrastRatio([119, 119, 119, 1], [255, 255, 255, 1]) * 100) / 100, 4.48, "#777 on white just fails AA");
  assert.equal(contrastRatio([10, 20, 30, 1], [10, 20, 30, 1]), 1);
  assert.deepEqual(parseColor("rgba(1, 2, 3, 0.5)"), [1, 2, 3, 0.5]);
  assert.deepEqual(parseColor("rgb(1 2 3 / 0.25)"), [1, 2, 3, 0.25]);
  assert.equal(parseColor("color(srgb 1 0 0)"), null);
});

const baseRun = (over: Partial<PageRun["metrics"]> = {}, evidence: Partial<PageRun["evidence"]> = {}): PageRun => ({
  page: "x.html", viewport: "390",
  metrics: { consoleErrors: 0, pageErrors: 0, horizontalOverflowPx: 0, clippedInteractiveCount: 0, ariaMissingLabels: 0, contrastFailures: 0,
    interactiveCount: 2, keyboardReachableCount: 2, renderMs: 20, ...over },
  evidence: { consoleErrors: [], pageErrors: [], clipped: [], ariaMissing: [], contrast: [], loadError: null, ...evidence },
  screenshot: { file: "x-390.png", sha256: "0".repeat(64), bytes: 1 },
});

test("judge: zero on every axis passes; each axis alone fails with its own named reason", () => {
  assert.equal(judge(baseRun()).pass, true);
  const cases: Array<[Partial<PageRun["metrics"]>, RegExp]> = [
    [{ brokenImages: 1 }, /^brokenImages: 1/], [{ consoleErrors: 1 }, /^consoleErrors: 1/], [{ pageErrors: 1 }, /^pageErrors: 1/], [{
      horizontalOverflowPx: 1 }, /^horizontalOverflowPx: 1/],
    [{ clippedInteractiveCount: 1 }, /^clippedInteractiveCount/], [{ ariaMissingLabels: 1 }, /^ariaMissingLabels/],
    [{ contrastFailures: 1 }, /^contrastFailures/], [{ keyboardReachableCount: 0 }, /^keyboardReachableCount: 0/],
  ];
  for (const [metric, reason] of cases) {
    const judged = judge(baseRun(metric));
    assert.equal(judged.pass, false, JSON.stringify(metric));
    assert.equal(judged.failures.length, 1);
    assert.match(judged.failures[0] ?? "", reason);
  }
  assert.equal(judge(baseRun({ interactiveCount: 0, keyboardReachableCount: 0 })).pass, true, "a page with no controls owes no Tab stop");
  assert.match(judge(baseRun({}, { loadError: "navigate: net::ERR" })).failures.join(), /^load: navigate/);
  assert.match(judge({ ...baseRun(), screenshot: null }).failures.join(), /screenshot: missing/);
});

test("overflow uses the wider of innerWidth and the configured viewport (zoomed-out mobile cannot hide it)", () => {
  assert.equal(horizontalOverflow({ scrollWidth: 900, innerWidth: 900, viewportWidth: 390 }), 510);
  assert.equal(horizontalOverflow({ scrollWidth: 390, innerWidth: 390, viewportWidth: 390 }), 0);
  assert.throws(() => readMeasure({ scrollWidth: "1" }), /MEASURE_MISSING_NUMBERS/);
});

test("aria: unnamed interactive AX nodes count; named, ignored and non-interactive ones do not", () => {
  const tree = { nodes: [
    { nodeId: "1", role: { value: "button" }, name: { value: "" } },
    { nodeId: "2", role: { value: "button" }, name: { value: "Save" } },
    { nodeId: "3", role: { value: "textbox" } },
    { nodeId: "4", role: { value: "link" }, name: { value: "" }, ignored: true },
    { nodeId: "5", role: { value: "paragraph" }, name: { value: "" } },
  ] };
  assert.deepEqual(missingAxLabels(tree).map((s) => s.split(" ")[0]), ["button", "textbox"]);
});

test("receipt: sealed over canonical JSON; any edit breaks verification", () => {
  const runs: JudgedRun[] = [judge(baseRun()), judge({ ...baseRun({ consoleErrors: 1 }), viewport: "1280" })];
  const receipt = buildReceipt(runs, "Chrome/test", "2026-12-10T00:00:00Z");
  assert.equal(receipt.pass, false);
  assert.deepEqual(receipt.summary, { runs: 2, passed: 1, failed: 1 });
  assert.equal(verifyReceipt(JSON.parse(JSON.stringify(receipt))), true);
  assert.equal(verifyReceipt({ ...receipt, pass: true }), false);
  const keyed = buildReceipt(runs, "Chrome/test", "2026-12-10T00:00:00Z", "k");
  assert.equal(keyed.seal.alg, "hmac-sha256");
  assert.equal(verifyReceipt(keyed, "k"), true);
  assert.equal(verifyReceipt(keyed), false, "an HMAC seal never verifies without its key");
  assert.equal(pageStem("a/b c.html"), "a__b_c");
  // run-crucible --verify: fail closed on a missing key, a tampered body, or an unkeyed seal under --require-hmac.
  const plain = buildReceipt(runs, "Chrome/test", "2026-12-10T00:00:00Z");
  assert.deepEqual([checkReceipt(keyed, "k", true).ok, checkReceipt(keyed, "wrong", false).ok, checkReceipt(keyed, undefined, false).ok], [true, false,
    false]);
  assert.deepEqual([checkReceipt(plain, undefined, false).ok, checkReceipt(plain, undefined, true).ok, checkReceipt({ ...keyed, pass: !keyed.pass }, "k",
    false).ok], [true, false, false]);
  assert.equal(checkReceipt(null, "k", false).alg, "none");
});

test("loopback server refuses path traversal", async () => {
  const server = await serveDir(FIXTURES);
  try {
    const ok = await fetch(`${server.origin}/clean.html`);
    assert.equal(ok.status, 200);
    await ok.arrayBuffer();
    for (const [path, expected] of [["/%zz", 400], ["/missing.html", 404]] as const) {
      const response = await fetch(server.origin + path, { signal: AbortSignal.timeout(5_000) });
      assert.equal(response.status, expected);
      await response.arrayBuffer();
    }
    // Raw request: fetch() would normalise the dot segments away before they reach the server.
    const status = await new Promise<number | undefined>((done, fail) => {
      get(`${server.origin}/..%2f..%2fcrucible.core.ts`, (res) => { res.resume(); done(res.statusCode); }).on("error", fail);
    });
    assert.equal(status, 403);
  } finally {
    await server.close();
  }
});

test("probe: the in-page script parses and checks viewport, ancestor clipping, broken images and visually-hidden focus traps", () => {
  const src = measureExpression(390);
  checkProbeSyntax(src);
  assert.throws(() => checkProbeSyntax(src + ")"), /SyntaxError/);
  for (const needle of ["Math.min(window.innerWidth, 390)", "clipped by ", "inside visually-hidden ", "label clipped ", "first-contentful-paint",
    "img.complete && img.naturalWidth === 0", "img.decode", "brokenImageItems"]) assert.ok(src.includes(needle), needle);
});

test("viewport matrix includes mobile 390x844, tablet 768x1024, and desktop 1440x900", () => {
  assert.deepEqual(
    VIEWPORTS.map((v) => ({ name: v.name, width: v.width, height: v.height, mobile: v.mobile })),
    [
      { name: "390", width: 390, height: 844, mobile: true },
      { name: "768", width: 768, height: 1024, mobile: true },
      { name: "1440", width: 1440, height: 900, mobile: false },
    ],
  );
  const runs: JudgedRun[] = VIEWPORTS.map((v) => judge({ ...baseRun(), viewport: v.name, theme: "light" }));
  const receipt = buildReceipt(runs, "Chrome/test", "2026-12-15T00:00:00Z");
  assert.deepEqual(receipt.viewports, ["390x844", "768x1024", "1440x900"]);
  assert.deepEqual(receipt.runs.map((r) => r.viewport), ["390", "768", "1440"]);
  assert.equal(verifyReceipt(receipt), true);
});

test("theme axis: explicit light/dark in contract, receipt sorting, judge validation and CLI parsing", () => {
  assert.deepEqual(THEMES, ["light", "dark"]);
  assert.equal(isTheme("light"), true);
  assert.equal(isTheme("dark"), true);
  assert.equal(isTheme("sepia"), false);
  const badTheme = "sepia" as Theme;
  const judgedBad = judge({ ...baseRun(), theme: badTheme });
  assert.equal(judgedBad.pass, false);
  assert.match(judgedBad.failures[0] ?? "", /^theme: invalid \(sepia\)/);

  const runs: JudgedRun[] = [
    judge({ ...baseRun(), viewport: "768", theme: "dark" }),
    judge({ ...baseRun(), viewport: "390", theme: "dark" }),
    judge({ ...baseRun(), viewport: "768", theme: "light" }),
    judge({ ...baseRun(), viewport: "390", theme: "light" }),
  ];
  const receipt = buildReceipt(runs, "Chrome/test", "2026-12-15T00:00:00Z");
  assert.deepEqual(receipt.themes, ["light", "dark"]);
  assert.deepEqual(receipt.runs.map((r) => `${r.viewport}/${r.theme}`), ["390/light", "390/dark", "768/light", "768/dark"]);
  assert.equal(verifyReceipt(receipt), true);

  assert.deepEqual(parseCrucibleArgs([]), {});
  assert.deepEqual(parseCrucibleArgs(["--theme", "dark"]), { themes: ["dark"] });
  assert.deepEqual(parseCrucibleArgs(["--themes", "light,dark", "--viewports", "390,768,1440"]).themes, ["light", "dark"]);
  assert.deepEqual(parseCrucibleArgs(["--viewports", "768"]).viewports?.map((v) => v.name), ["768"]);
  assert.throws(() => parseCrucibleArgs(["--theme", "neon"]), /invalid theme/);
  assert.throws(() => parseCrucibleArgs(["--viewports", "999"]), /unknown viewport/);
});

test("brokenImages metric: readMeasure narrows evidence, preserves legacy omission, and judge fails when > 0", () => {
  const baseRaw = { scrollWidth: 768, innerWidth: 768, viewportWidth: 768, interactiveCount: 1, verticalRails: 2, inkRatio: 0.2, quadrantBalance: 1,
    apca: [], tabular: [], copy: [] };
  const legacy = readMeasure(baseRaw);
  assert.equal(legacy.brokenImages, 0);
  assert.deepEqual(legacy.brokenImageItems, []);

  const broken = readMeasure({ ...baseRaw, brokenImageItems: ["img#hero naturalWidth=0 src=/missing.png"] });
  assert.equal(broken.brokenImages, 1);
  assert.deepEqual(broken.brokenImageItems, ["img#hero naturalWidth=0 src=/missing.png"]);
  assert.throws(() => readMeasure({ ...baseRaw, brokenImageItems: [42] }), /MEASURE_INVALID_brokenImages/);

  const failRun = judge(baseRun({ brokenImages: 1 }, { brokenImages: ["img#hero naturalWidth=0 src=/missing.png"] }));
  assert.equal(failRun.pass, false);
  assert.deepEqual(failRun.failures, ["brokenImages: 1 (img#hero naturalWidth=0 src=/missing.png)"]);
  assert.equal(judge(baseRun({ brokenImages: 0 }, { brokenImages: [] })).pass, true);
});

test("controls: a blind crucible is refused (planted defects must fail on every axis, the clean page must pass)", () => {
  const blind = judge({ ...baseRun(), page: "broken.html" });
  assert.ok(checkControls([blind]).length >= 8, "a broken page that passes everything is 8+ missed axes");
  const caught = judge({ ...baseRun({ brokenImages: 1, consoleErrors: 1, pageErrors: 1, ariaMissingLabels: 1, contrastFailures: 1,
    clippedInteractiveCount: 3, horizontalOverflowPx: 510 }, { brokenImages: ["img naturalWidth=0"], clipped: ["button inside visually-hidden div",
      "button clipped by div x 1..2 of 0..1", "button outside x"] }), page: "broken.html" });
  assert.deepEqual(checkControls([caught, judge({ ...baseRun(), page: "clean.html" })]), []);
  assert.equal(checkControls([judge({ ...baseRun({ consoleErrors: 1 }), page: "clean.html" })]).length, 1);
  // Tablet 768 also enforces horizontalOverflowPx on broken.html
  const tabletMissedOverflow = judge({ ...baseRun({ brokenImages: 1, consoleErrors: 1, pageErrors: 1, ariaMissingLabels: 1, contrastFailures: 1,
    clippedInteractiveCount: 3, horizontalOverflowPx: 0 }, { brokenImages: ["img naturalWidth=0"], clipped: ["button inside visually-hidden div",
      "button clipped by div x 1..2 of 0..1", "button outside x"] }), viewport: "768", theme: "dark", page: "broken.html" });
  assert.match(checkControls([tabletMissedOverflow]).join(" "), /horizontalOverflowPx/);
});

test("matrix: every example screen plus record-table + ledger under all 4 DNA presets (18 pages)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "crucible-pages-"));
  try {
    const pages = await buildCruciblePages(dir);
    assert.equal(pages.length, 18);
    for (const dna of ["obsidian-studio", "warm-atelier", "clinical-grid", "signal-commerce"]) {
      for (const screen of ["engagements", "ledger"]) {
        const html = await readFile(join(dir, `showcase-${dna}`, `${screen}.html`), "utf8");
        assert.ok(html.includes(`data-dna="${dna}"`), `${dna}/${screen}`);
      }
    }
    assert.equal(pages.filter((p) => !p.startsWith("showcase-")).length, 10);
    assert.ok(!existsSync(join(dir, "agency-ops", "index.html")), "redirect stubs are not crucible pages");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Regressions the real-Chrome crucible caught in organ / DNA / compiler source (each failed in Chrome first).
test("regression: record-table keeps sort headers visible at 390px and 768px (no focusable controls in a clipped thead)", async () => {
  const { RECORD_TABLE_CSS } = await import("../packages/organs/index.ts");
  const mobile = RECORD_TABLE_CSS.slice(RECORD_TABLE_CSS.indexOf("@media (max-width: 820px)"));
  assert.doesNotMatch(mobile, /thead \{[^}]*(clip|width: 1px)/);
  assert.match(mobile, /\.ui-table thead tr \{ display: flex; flex-wrap: wrap;/);
  assert.match(RECORD_TABLE_CSS, /\.ui-table th \{[^}]*white-space: normal;/, "desktop headers wrap instead of clipping in the scroll box");
});

test("regression: display headings wrap and the aside yields to a wide organ (no 390px overflow, no 1280px clipping)", async () => {
  const { emitCss, preset } = await import("../packages/dna/index.ts");
  const css = emitCss(preset("signal-commerce"));
  assert.match(css, /h1, h2, h3 \{[^}]*overflow-wrap: anywhere;/);
  assert.match(css, /\.ui-main > \* \{ min-width: 0; \}/);
  assert.match(css, /h1 \{ font-size: min\(var\(--ui-step-3\), 10vw\); \}/);
  const { compileApp } = await import("../packages/compiler/index.ts");
  const { readFileSync } = await import("node:fs");
  const dir = fileURLToPath(new URL("../examples/agency-ops/", import.meta.url));
  const read = (p: string): unknown => JSON.parse(readFileSync(join(dir, p), "utf8"));
  const html = compileApp({ edg: read("edg.json"), brand: read("brand.json"),
    screens: [read("screens/engagements.spec.json")] }).files["engagements.html"] ?? "";
  assert.match(html, /\.ui-layout--aside \{ display: flex; flex-wrap: wrap;/);
});
