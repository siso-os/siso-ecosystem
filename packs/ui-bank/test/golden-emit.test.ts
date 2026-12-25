// Deterministic byte-stability digests and boundary checks for packs/ui-bank emitters, DNA physics,
// crucible/UICrit probes, compiler schema/validation, contract helpers, organs, MCP, gate and genome.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXAMPLE_APPS, loadExample } from "../bin/build-examples.ts";
import { compileApp, compileScreenToHtml, compileScreenToReact, Issues, parseDataset, parseEdg, parseScreenSpec, ScreenSpecError, SHELL_IDS,
  validateScreen } from "../packages/compiler/index.ts";
import { assertNever, compareCells, defineField, FIELD_KINDS, FieldError, formatMinor, formatPeriod, isSlug, parseCell, parseCurrency, ParseError,
  parseJson, toMinor } from "../packages/contract/index.ts";
import type { Row } from "../packages/contract/index.ts";
import { attentionGrid, auditLayout, crowdedTargets, cull, GRID, layoutExpression, measureExpression, MIN_TARGET_PX, missingAxLabels, orphanedRails,
  readLayout, tortureFixtures, validateCalibration, variants, verifySaliency } from "../packages/crucible/index.ts";
import type { Entry, Target } from "../packages/crucible/index.ts";
import { BORDERS, brandFromLook, compileDna, concentricRadius, contrastRatio, DENSITIES, DnaError, ELEVATIONS, emitCss, emitTokens, extractDna,
  fromOklch, MOTIONS, parseBrandDna, parseHex, parseLooks, POLARITIES, preset, PRESET_IDS, presetSpec, RADII, SCALE_RATIOS,
  toOklch } from "../packages/dna/index.ts";
import { scanSource } from "../packages/gate/index.ts";
import { BLOCK_TIERS, checkGenome, lockGenome, MODULES_SCHEMA, MODULES_SCHEMAS } from "../packages/genome/index.ts";
import { buildCatalog, cleanFields, fitBudget, handleMessage, queryBank, RPC, starterSpec, TOOLS, validateSpec } from "../packages/mcp/index.ts";
import { barsOf, createDrawer, createQueue, createTable, isStatusField, ORGAN_IDS, reduceQueue, reduceTable, renderApprovalQueue,
  renderLedger, sparkline, visibleRows } from "../packages/organs/index.ts";
import type { OrganInput } from "../packages/organs/index.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const readJson = (rel: string): unknown => parseJson(readFileSync(join(ROOT, rel), "utf8"), rel);

test("example apps emit byte-stable live HTML and React modules", () => {
  const expected: Readonly<Record<string, string>> = {
    "agency-ops": "0833591160d7e8c388596dd9cba93679d7be9723f402ef52f6976c37d868c11b",
    "atelier-os": "d37e38d449cc425eba2bf0e333e3ddb35687ee4329887f563991889b24018b4c",
    "clinic-portal": "f5a1fe4061476635cf283d6c11414a6364c9df0b497755ac4da8c02edbaa33f5",
  };
  assert.deepEqual(EXAMPLE_APPS, ["agency-ops", "atelier-os", "clinic-portal"]);
  for (const app of EXAMPLE_APPS) {
    const compiled = loadExample(app, true);
    const body = Object.entries(compiled.files).toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}\0${v}`).join("\0\0");
    assert.equal(sha(body), expected[app], `golden digest mismatch for ${app}`);
  }
});

test("escape slots across all six organs and every shell/icon compile byte-stably", () => {
  const agEdg = parseEdg(readJson("examples/agency-ops/edg.json"));
  const atEdg = parseEdg(readJson("examples/atelier-os/edg.json"));
  const agData = parseDataset(readJson("examples/agency-ops/data.json"), agEdg);
  const dna = preset("signal-commerce");
  const slots = [
    { id: "head-slot", region: "header", component: "HeadBanner", note: "Top slot" },
    { id: "side-slot", region: "aside", component: "SidePanel", note: "" },
    { id: "foot-slot", region: "footer", component: "FootNote", note: "Close */ safely" },
  ];
  const parts: string[] = [];
  const targets: readonly [typeof agEdg, string][] = [
    [agEdg, "examples/agency-ops/screens/engagements.spec.json"],
    [agEdg, "examples/agency-ops/screens/ledger.spec.json"],
    [agEdg, "examples/agency-ops/screens/approvals.spec.json"],
    [agEdg, "examples/agency-ops/screens/pulse.spec.json"],
    [atEdg, "examples/atelier-os/screens/patrons.spec.json"],
    [atEdg, "examples/atelier-os/screens/intake.spec.json"],
  ];
  for (const [edg, rel] of targets) {
    const raw = readJson(rel);
    assert.ok(typeof raw === "object" && raw !== null);
    parts.push(compileScreenToReact({ ...raw, escapeSlots: slots }, edg, dna));
  }
  assert.equal(sha(parts.join("\0")), "c2a02fca4551a284051e963db363c4a04a509f6cbf76bc65882b06ee8ac8ad1d");

  const engSpec = readJson("examples/agency-ops/screens/engagements.spec.json");
  const nav = ORGAN_IDS.map((organ, i) => ({ id: i === 0 ? "engagements" : `s-${i}`, title: organ, href: `./p${i}.html`, organ }));
  const expectedShells: Readonly<Record<string, string>> = {
    sidebar: "cd91269da1944a740f753afeea9743596aae294aab4103569d0a1fab59fcc671",
    inset: "10c24467ce9314467ccacbef5f5d9a58de8cd2d1700b0f6fa7244cb3e9af32e5",
    rail: "db440b712c18c5aabb5773ebb0dbc73e4b443848aa1f5c144f362c30e10775e7",
    topbar: "f10ff7dec8ba8dfbec43139f0b79350ba3553acf2c1271cd05bd32d1c7b87af9",
    tabs: "4d1a53d11d027f06ca38dc2073916633105270376d1d3cb8ce8641a27a136fdf",
    dock: "6f000136a50fe95b916d2006eff867eae327fd7cab21d22e7b6490268bc2489a",
  };
  for (const shell of SHELL_IDS) {
    const html = compileScreenToHtml(engSpec, agEdg, dna, { data: agData, nav, shell, live: true });
    assert.equal(sha(html), expectedShells[shell], `shell ${shell} digest mismatch`);
  }
});

test("Design DNA axes, full matrix output, extraction fallbacks and look conversion are deterministic", () => {
  assert.deepEqual(POLARITIES, ["light", "dark"]);
  assert.deepEqual(DENSITIES, ["compact", "comfortable", "balanced", "airy"]);
  assert.deepEqual(RADII, ["sharp", "soft", "pill"]);
  assert.deepEqual(BORDERS, ["hairline", "solid", "none"]);
  assert.deepEqual(ELEVATIONS, ["flat", "soft", "deep"]);
  assert.deepEqual(MOTIONS, ["snappy", "smooth", "still"]);
  assert.deepEqual(SCALE_RATIOS, ["minor-third", "major-third", "perfect-fourth", "golden"]);
  assert.equal(concentricRadius(0, 0), 0);

  const base = presetSpec("signal-commerce");
  const darkBase = presetSpec("obsidian-studio");
  assert.throws(() => parseBrandDna({ ...base, typography: { ...base.typography, body: 42 } }), DnaError);
  const parsed = parseBrandDna(base);
  assert.equal(parsed.name, base.name);

  const variants = [
    ...PRESET_IDS.map((id) => preset(id)),
    ...DENSITIES.map((density) => compileDna({ ...base, density })),
    ...RADII.map((radius) => compileDna({ ...base, radius })),
    compileDna({ ...base, radius: { control: 6, card: 16 } }),
    ...BORDERS.map((border) => compileDna({ ...base, border })),
    ...ELEVATIONS.map((elevation) => compileDna({ ...base, elevation })),
    ...ELEVATIONS.map((elevation) => compileDna({ ...darkBase, elevation })),
    ...MOTIONS.map((motion) => compileDna({ ...base, motion })),
    ...SCALE_RATIOS.map((ratio) => compileDna({ ...base, typeScale: { basePx: 15, ratio } })),
    compileDna({
      ...base,
      seeds: {
        ...base.seeds,
        fill: parseHex("#1d4ed8", "fill"),
        surface: parseHex("#f6f7f9", "surface"),
        raised: parseHex("#eef0f4", "raised"),
        line: parseHex("#d1d5db", "line"),
      },
    }),
  ];
  const digest = sha(variants.map((d) => `${JSON.stringify(d)}\0${emitCss(d)}\0${emitTokens(d)}`).join("\0\0"));
  assert.equal(digest, "d3b44e805baacd61baf7243d76f41fe426f468165b3ee6876472fe2bd8b002c1");

  const noneShadow = extractDna([
    { tag: "section", area: 400_000, style: { backgroundColor: "#ffffff", color: "#111111", boxShadow: "none" } },
    { tag: "button", area: 12_000, style: { backgroundColor: "#1d4ed8", color: "#ffffff", boxShadow: "none" } },
  ]);
  assert.equal(noneShadow.brand.elevation, "flat");
  assert.equal(noneShadow.ladder.canvas, "#ffffff");
  assert.equal(noneShadow.ladder.ink, "#111111");
  const withShadow = extractDna([
    { tag: "section", area: 400_000, style: { backgroundColor: "#ffffff", color: "#111111", boxShadow: "0 4px 12px rgba(0,0,0,0.12)" } },
    { tag: "button", area: 12_000, style: { backgroundColor: "#1d4ed8", color: "#ffffff" } },
  ]);
  assert.notEqual(withShadow.brand.elevation, "flat");

  const looks = parseLooks(readJson("packages/dna/looks.json"));
  const darkLook = looks.find((l) => l.dark) ?? looks[0];
  assert.ok(darkLook !== undefined);
  const fallbackBrand = brandFromLook({ ...darkLook, surface: darkLook.ink, raised: darkLook.ink });
  assert.equal(compileDna(fallbackBrand).polarity, darkLook.dark ? "dark" : "light");
});

test("crucible probes, UICrit messages, saliency, tournament and torture cover boundary cases", () => {
  assert.equal(sha(measureExpression(1440)), "09e3f09cb72bfc0b1f525bae5dce9a88a77171c49467cba0352c9769eec644ed");
  assert.equal(sha(layoutExpression(1440)), "07911fc62a34c242ee11b4deac73693ffc9d5aaed7cf28877a9a1a54d57c337c");

  const numericAx = missingAxLabels({ nodes: [{ nodeId: 7, role: { value: "button" }, name: { value: "" }, ignored: false }] });
  assert.equal(numericAx.length, 1);
  assert.ok(numericAx[0]?.includes("axNode 7"));

  const overlapTargets: Target[] = [
    { id: "a", group: "g", tier: "primary", emphasis: 2, left: 0, top: 0, right: 50, bottom: 40 },
    { id: "b", group: "g", tier: "secondary", emphasis: 1, left: 45, top: 0, right: 95, bottom: 40 },
  ];
  assert.match(crowdedTargets(overlapTargets)[0]?.message ?? "", /overlap/);
  const tightTargets: Target[] = [
    { id: "a", group: "g", tier: "primary", emphasis: 2, left: 0, top: 0, right: 50, bottom: 40 },
    { id: "b", group: "g", tier: "secondary", emphasis: 1, left: 52, top: 0, right: 102, bottom: 40 },
  ];
  assert.match(crowdedTargets(tightTargets)[0]?.message ?? "", /sit 2px apart/);

  const colRails = orphanedRails([
    { id: "r1", group: "col", left: 10, top: 0, right: 110, bottom: 30 },
    { id: "r2", group: "col", left: 10, top: 40, right: 110, bottom: 70 },
    { id: "r3", group: "col", left: 10, top: 80, right: 110, bottom: 110 },
    { id: "r4", group: "col", left: 26, top: 120, right: 126, bottom: 150 },
  ]);
  assert.match(colRails[0]?.message ?? "", /left edge/);
  const rowRails = orphanedRails([
    { id: "h1", group: "row", left: 0, top: 10, right: 50, bottom: 40 },
    { id: "h2", group: "row", left: 60, top: 10, right: 110, bottom: 40 },
    { id: "h3", group: "row", left: 120, top: 10, right: 170, bottom: 40 },
    { id: "h4", group: "row", left: 180, top: 24, right: 230, bottom: 54 },
  ]);
  assert.match(rowRails[0]?.message ?? "", /centre line/);

  const parsedLayout = readLayout({
    width: 800,
    height: 600,
    targets: [
      { id: "t0", group: "g", tier: "primary", emphasis: 0, left: 0, top: 0, right: 44, bottom: 44 },
      { id: "t1", group: "g", tier: "secondary", emphasis: 1, left: 60, top: 0, right: 104, bottom: 44 },
      { id: "t2", group: "g", tier: "tertiary", emphasis: 2, left: 120, top: 0, right: 164, bottom: 44 },
    ],
    blocks: [{ id: "b1", chars: 300, fontPx: 16, lineHeightPx: 24, breaks: 0, left: 0, top: 100, right: 700, bottom: 148 }],
    rails: [{ id: "r1", group: "nav", left: 0, top: 0, right: 100, bottom: 30 }],
  });
  assert.equal(parsedLayout.blocks.length, 1);
  assert.equal(parsedLayout.rails.length, 1);
  assert.ok(auditLayout(parsedLayout).some((f) => f.rule === "UIC-04"));
  assert.throws(() => readLayout({ width: 800, height: 600, targets: [{ id: "bad", group: "g", tier: "primary", emphasis: 3, left: 0, top: 0, right: 40,
    bottom: 40 }], blocks: [], rails: [] }), /LAYOUT_INVALID/);

  const sal = verifySaliency([
    { id: "cta", kind: "cta", left: 0, top: 0, right: 200, bottom: 80, fontPx: 20, lc: 95, focus: true },
    { id: "noise", kind: "text", left: 200, top: 80, right: 800, bottom: 600, fontPx: 14, lc: 45, focus: false },
  ], 800, 600);
  assert.equal(sal.failures.length, 0);

  const baseBrand = presetSpec("signal-commerce");
  const pool: Entry[] = variants(baseBrand).map((v, i) => ({ ...v, score: 100 - i }));
  const firstPool = pool[0];
  assert.ok(firstPool !== undefined);
  const culled = cull([...pool, { ...firstPool, id: "dup-low", score: 1 }]);
  assert.equal(culled.some((e) => e.id === "dup-low"), false);
  assert.ok(culled.some((e) => e.id === firstPool.id));
  assert.throws(() => validateCalibration({
    judgeModel: "m",
    promptHash: "h",
    pairs: [{ id: "p1", humanPass: true, judgePass: true, judgeRun2Pass: "yes" }],
  }), /Invalid human\/judge pair/);

  const rawAtEdg = readJson("examples/atelier-os/edg.json");
  const euroFixtures = tortureFixtures(rawAtEdg);
  const pop = euroFixtures.find((f) => f.state === "populated");
  assert.ok(pop !== undefined);
  assert.equal(pop.data["commission"]?.[0]?.values["currency"], "EUR");
});

test("compiler schema/validation, contract, organs, MCP, gate and genome boundary checks", () => {
  const agEdgRaw = readJson("examples/agency-ops/edg.json");
  assert.ok(typeof agEdgRaw === "object" && agEdgRaw !== null);
  assert.throws(() => parseEdg({ ...agEdgRaw, entities: {} }), ScreenSpecError);

  const parsedSpec = parseScreenSpec({
    id: "ok-screen",
    title: "Metrics",
    organ: "kpi-telemetry-strip",
    entity: "metric",
    capability: "metric:list",
    bind: { date: "day" },
    metrics: [{ field: "churn", label: "Churn", better: "lower" }],
    relations: [{ id: "rel-a", label: "Items", entity: "item", via: "metric_id", columns: ["name"] }],
  });
  assert.equal(parsedSpec.metrics[0]?.better, "lower");
  assert.equal(parsedSpec.relations[0]?.id, "rel-a");
  const badIssues = new Issues();
  parseScreenSpec({
    id: "BAD_ID",
    title: "Bad",
    organ: "kpi-telemetry-strip",
    entity: "metric",
    capability: "metric:list",
    metrics: [{ field: "x", label: "X" }],
    relations: [{ id: "BAD_REL", label: "R", entity: "item", via: "a", columns: [] }],
  }, badIssues);
  assert.ok(badIssues.list.some((i) => i.path === "screen.id"));
  assert.ok(badIssues.list.some((i) => i.path === "screen.relations[0].id"));
  assert.throws(() => badIssues.done(), ScreenSpecError);

  const agEdg = parseEdg(agEdgRaw);
  assert.throws(() => validateScreen({
    id: "bad-metric",
    title: "Bad",
    organ: "kpi-telemetry-strip",
    entity: "daily_metric",
    capability: "daily_metric:list",
    bind: { date: "day" },
    metrics: [{ field: "does_not_exist", label: "Missing" }],
  }, agEdg), ScreenSpecError);

  const atEdg = parseEdg(readJson("examples/atelier-os/edg.json"));
  const atData = parseDataset(readJson("examples/atelier-os/data.json"), atEdg);
  const linked = atData["commission"]?.find((r) => r.labels !== undefined);
  assert.ok(linked !== undefined && Object.keys(linked.labels ?? {}).length > 0, "expected ref labels on commission rows");
  assert.throws(() => parseDataset({
    client: [
      { id: "dup-1", name: "Alpha", health: "healthy", tier: "retainer" },
      { id: "dup-1", name: "Beta", health: "healthy", tier: "retainer" },
    ],
  }, agEdg), ScreenSpecError);
  const badDecimal = readJson("test/fixtures/decimal-money.json");
  assert.throws(() => parseDataset({
    ledger_entry: [{ id: "e1", entry_date: "2026-01-01", description: "x", amount_minor: badDecimal, status: "posted", txn_id: "t1", receipt: "r1" }],
  }, agEdg), ScreenSpecError);

  assert.throws(() => assertNever("unexpected" as never), /Unexpected variant/);
  const moneyField = defineField("amt", "money_minor", { label: "Amt", currency: parseCurrency("USD") });
  assert.throws(() => parseCell(moneyField, badDecimal), FieldError);
  const strField = defineField("note", "string", { label: "Note" });
  assert.equal(parseCell(strField, "hello"), "hello");
  const boolField = defineField("ok", "boolean", { label: "Ok" });
  assert.equal(compareCells(boolField, true, false), 1);
  assert.equal(compareCells(boolField, false, true), -1);
  const zeroMinor = toMinor(0);
  assert.equal(formatMinor(zeroMinor, parseCurrency("USD")), "$0.00");
  assert.equal(formatPeriod("2026-03-15"), "15 Mar 2026");
  assert.equal(formatPeriod("2026-03"), "Mar 2026");
  try {
    parseJson("{bad", "bad.json");
    assert.fail("expected ParseError");
  } catch (err) {
    assert.ok(err instanceof ParseError);
    assert.equal(err.path, "bad.json");
  }

  const statusEnum = defineField("status", "enum", { label: "Status", values: ["open", "closed"] });
  const statusText = defineField("status", "string", { label: "Status" });
  assert.equal(isStatusField(statusEnum), true);
  assert.equal(isStatusField(statusText), false);
  const apInput: OrganInput = {
    screenId: "ap",
    entityLabel: "Approvals",
    fields: [
      defineField("title", "string", { label: "Title" }),
      defineField("reversibility", "enum", { label: "Rev", values: ["reversible", "money", "one_way_door"] }),
      defineField("before", "string", { label: "Before" }),
      defineField("after", "string", { label: "After" }),
    ],
    columns: [],
    sections: [],
    editable: [],
    bind: {
      title: defineField("title", "string", { label: "Title" }),
      reversibility: defineField("reversibility", "enum", { label: "Rev", values: ["reversible", "money", "one_way_door"] }),
      before: defineField("before", "string", { label: "Before" }),
      after: defineField("after", "string", { label: "After" }),
    },
    metrics: [],
    relations: [],
    actions: [],
    rows: [
      { id: "a1", values: { title: "Rev", reversibility: "reversible", before: "a", after: "b" } },
      { id: "a2", values: { title: "Pay", reversibility: "money", before: "a", after: "b" } },
      { id: "a3", values: { title: "Del", reversibility: "one_way_door", before: "a", after: "b" } },
    ],
    grants: new Set(),
  };
  const apHtml = renderApprovalQueue(apInput);
  assert.ok(apHtml.includes('data-state="pending"'));
  assert.ok(apHtml.includes("ui-chip--positive") && apHtml.includes("ui-chip--caution") && apHtml.includes("ui-chip--negative"));
  assert.deepEqual(barsOf([{ period: "2026-01", inflow: zeroMinor, outflow: zeroMinor, net: zeroMinor, count: 1 }]), [{ in: 0, out: 0 }]);

  const catalog = buildCatalog();
  const qRes = queryBank(catalog, { intent: "ledger of stories with totals" });
  assert.equal(qRes.result.organ, "ledger-money-view");
  assert.equal(qRes.result.spec?.entity, "story");
  const pieRes = queryBank(catalog, { intent: "table of pies" });
  assert.equal(pieRes.result.spec?.entity, "pie");
  const ledgerOrgan = catalog.find((o) => o.id === "ledger-money-view");
  assert.ok(ledgerOrgan !== undefined);
  const lSpec = starterSpec(ledgerOrgan, "invoice", ["total_minor", "state", "posted_on"]);
  assert.deepEqual(lSpec.bind, { amount: "total_minor", status: "state", date: "posted_on" });
  const fitted = fitBudget({ organ: "record-table", conf: "high", why: "matched", alt: ["ledger-money-view"] }, 1000);
  assert.deepEqual(fitted.result.alt, ["ledger-money-view"]);
  const queryTool = TOOLS.find((t) => t.name === "ui_bank_query");
  assert.ok(queryTool !== undefined && JSON.stringify(queryTool.inputSchema).includes('"maximum":3'));
  const throwingEdg = {
    name: "x",
    tenant: "org_id",
    tiers: { member: "" },
    get entities(): unknown { throw new Error("BOOM_UNEXPECTED"); },
  };
  assert.throws(() => validateSpec({ id: "x" }, throwingEdg), /BOOM_UNEXPECTED/);

  const okTransition = scanSource("src/a.css", ".btn { transition-duration: 650ms; }", "test");
  assert.equal(okTransition.findings.some((f) => f.rule === "UIB-22"), false);
  const slowTransition = scanSource("src/a.css", ".btn { transition-duration: 651ms; }", "test");
  assert.equal(slowTransition.findings.some((f) => f.rule === "UIB-22"), true);
  const slotScan = scanSource("src/slot.tsx", "\n\nexport const X = () => <CustomSlot><div /></CustomSlot>;", "test");
  const slotFinding = slotScan.findings.find((f) => f.rule === "UIB-14");
  assert.ok(slotFinding !== undefined && slotFinding.line === 3);

  const agFiles: Record<string, string> = {
    "edg.json": readFileSync(join(ROOT, "examples/agency-ops/edg.json"), "utf8"),
    "brand.json": readFileSync(join(ROOT, "examples/agency-ops/brand.json"), "utf8"),
    "modules.json": readFileSync(join(ROOT, "examples/agency-ops/modules.json"), "utf8"),
    "screens/engagements.spec.json": readFileSync(join(ROOT, "examples/agency-ops/screens/engagements.spec.json"), "utf8"),
  };
  const noDataReport = checkGenome(agFiles);
  assert.equal(noDataReport.screens.length, 1);
  const compiledNoData = compileApp({ edg: agEdgRaw, brand: readJson("examples/agency-ops/brand.json"), screens: [readJson(
    "examples/agency-ops/screens/engagements.spec.json")] });
  assert.ok(Object.keys(compiledNoData.files).includes("engagements.html"));
});

test("targeted survivor kills: brand physics, compiler errors, genome, mcp, gate, extract, organs and crucible", async () => {
  // 1. brand.core.ts (8 survivors)
  const baseLight = presetSpec("signal-commerce");
  const customBrandRaw = {
    ...baseLight,
    id: "custom-brand",
    motion: "smooth",
    elevation: "deep",
    radius: { control: 6, card: 12 },
    typeScale: { basePx: 15, ratio: "golden" },
  };
  const parsedBrand = parseBrandDna(customBrandRaw);
  assert.deepEqual(parsedBrand.radius, { control: 6, card: 12 });
  const noFocus = parseBrandDna({ ...customBrandRaw, seeds: { ...baseLight.seeds, focus: undefined } });
  assert.equal(noFocus.seeds.focus, baseLight.seeds.accent);
  assert.throws(() => parseBrandDna({ ...customBrandRaw, seeds: { ...baseLight.seeds, positive: "nope" } }), /brand\.seeds\.positive/);
  const compiledLight = compileDna(parsedBrand);
  assert.equal(compiledLight.motion.duration, "260ms");
  assert.equal(compiledLight.motion.easing, "cubic-bezier(0.16, 1, 0.3, 1)");
  assert.ok(compiledLight.shadow.card.includes("/ 10%)") && compiledLight.shadow.card.includes("/ 14%)"));
  assert.ok(compiledLight.shadow.overlay.includes("/ 28%)"));
  assert.equal(compiledLight.type[0], "0.75rem");
  assert.equal(compiledLight.type[2], "1.5169rem");
  assert.ok(contrastRatio(compiledLight.colors.focus, compiledLight.colors.canvas) >= 3);
  const darkDeep = compileDna({ ...presetSpec("obsidian-studio"), elevation: "deep", motion: "smooth" });
  assert.ok(darkDeep.shadow.card.includes("0 0 0 / 40%)") && darkDeep.shadow.card.includes("0 0 0 / 45%)"));
  assert.ok(darkDeep.shadow.overlay.includes("0 0 0 / 60%)"));
  // Raw positive #15803d passes WCAG AA (5.1:1) on #ffffff canvas & #f8fafc surface, but misses APCA 75 until tuned.
  const rawBorderline = compileDna({
    ...baseLight,
    seeds: { ...baseLight.seeds, canvas: parseHex("#ffffff", "c"), surface: parseHex("#f8fafc", "s"), positive: parseHex("#15803d", "p") },
  });
  assert.notEqual(rawBorderline.colors.positive, parseHex("#15803d", "p"));

  // 2. contrast.core.ts (sRGB linear boundary + OKLCH round-trip)
  assert.equal(fromOklch(toOklch(parseHex("#010101", "d"))), "#010101");
  assert.equal(fromOklch(toOklch(parseHex("#0c0c0c", "m"))), "#0c0c0c");

  // 3. extract.core.ts (near-color merge, plane-only fg fallback, radius != 0 filter)
  const extractedNear = extractDna([
    { tag: "body", area: 500_000, style: { color: "#111111", backgroundColor: "#ffffff", borderRadius: "0px", fontSize: "16px", fontFamily: "Inter" } },
    { tag: "main", area: 400_000, style: { color: "#1d4ed8", backgroundColor: "#fefefe", borderRadius: "0px", fontSize: "16px" } },
    { tag: "div", area: 50_000, style: { color: "#111111", backgroundColor: "#f3f4f6", borderRadius: "10px" } },
  ]);
  assert.equal(extractedNear.brand.seeds.accent, "#1d4ed8");
  assert.notEqual(extractedNear.brand.radius, "sharp");

  // 4. compiler/schema.core.ts + validate.core.ts
  const catchIssues = (fn: () => unknown) => {
    try {
      fn();
      assert.fail("expected ScreenSpecError");
    } catch (err) {
      assert.ok(err instanceof ScreenSpecError);
      return err.issues;
    }
  };
  const schemaIssues = catchIssues(() => parseEdg({
    edg: 2,
    name: "bad-edg",
    schema: "app",
    tenant: "org_id",
    idempotency: false,
    audit: true,
    cursorPagination: true,
    tiers: { member: "" },
    entities: {
      item: {
        path: "/items",
        table: "items",
        primaryKey: "id",
        scopes: {},
        rules: [],
        fields: {
          id: "uuid public generated",
          qty: "int public required min=1.5",
          price: "bigint minor_money required",
          blob: "blob public required",
        },
      },
    },
  }));
  assert.ok(schemaIssues.some((i) => i.path.includes("qty.min") && i.message.includes("min/max must be integers")));
  assert.ok(schemaIssues.some((i) => i.message.includes('minor_money needs a "currency" text field')));
  assert.ok(schemaIssues.some((i) => i.message.includes("Idempotency-Key")));
  assert.ok(schemaIssues.some((i) => i.code === "unsupported-kind"));

  const agEdg = parseEdg(readJson("examples/agency-ops/edg.json"));
  const badEditable = catchIssues(() => validateScreen({
    id: "bad-ed", title: "Bad", entity: "engagement", organ: "record-table", capability: "engagement:list",
    columns: ["client"], editable: ["nonexistent"], actions: [],
  }, agEdg));
  assert.ok(badEditable.some((i) => i.path === "screen.editable[0]"));
  const badMetrics = catchIssues(() => validateScreen({
    id: "bad-met", title: "Bad", entity: "engagement", organ: "kpi-telemetry-strip", capability: "engagement:list",
    metrics: [{ field: "nonexistent", label: "M" }], actions: [],
  }, agEdg));
  assert.ok(badMetrics.some((i) => i.path === "screen.metrics[0].field"));

  // 5. genome.core.ts + genome/index.ts
  assert.deepEqual(MODULES_SCHEMAS, ["siso.modules/1", "siso.modules/2"]);
  assert.deepEqual(BLOCK_TIERS, ["native", "adapter", "strangle"]);
  const v1Files: Record<string, string> = {
    "edg.json": readFileSync(join(ROOT, "examples/agency-ops/edg.json"), "utf8"),
    "brand.json": readFileSync(join(ROOT, "examples/agency-ops/brand.json"), "utf8"),
    "screens/engagements.spec.json": readFileSync(join(ROOT, "examples/agency-ops/screens/engagements.spec.json"), "utf8"),
    "modules.json": JSON.stringify({
      $schema: MODULES_SCHEMA,
      mode: "live",
      modules: [{ id: "eng", screens: ["engagements"], source: "/engagements" }],
      screens: { engagements: { claim: "bank-screen", escapeSlotLoc: 0, estimatedRawLoc: 0 } },
    }),
  };
  const lockedText = lockGenome(v1Files);
  const v1Ok = checkGenome({ ...v1Files, "genome.lock": lockedText });
  assert.equal(v1Ok.ok, true, JSON.stringify(v1Ok.issues));
  const v1BadLoc = checkGenome({
    ...v1Files,
    "modules.json": JSON.stringify({
      $schema: MODULES_SCHEMA,
      mode: "live",
      modules: [{ id: "eng", screens: ["engagements"], source: "/engagements" }],
      screens: { engagements: { claim: "bank-screen", escapeSlotLoc: -1, estimatedRawLoc: 0 } },
    }),
  });
  assert.ok(v1BadLoc.issues.some((i) => i.code === "bad-modules" && i.message.includes("0..1000000")));
  const lockedObj = parseJson(lockedText, "genome.lock");
  assert.ok(typeof lockedObj === "object" && lockedObj !== null);
  const badLock = checkGenome({ ...v1Files, "genome.lock": JSON.stringify({ ...lockedObj, genome: "0".repeat(64) }) });
  assert.ok(badLock.issues.some((i) => i.code === "lock-mismatch"));

  // 6. mcp/protocol.core.ts + mcp/query.core.ts
  for (const t of TOOLS) {
    assert.ok(t.description.length > 10);
    assert.equal(t.inputSchema["additionalProperties"], false);
  }
  const catalog = buildCatalog();
  const badRpc = await handleMessage({ jsonrpc: "1.0", id: 7, method: "ping" }, {
    catalog, readGapLog: () => Promise.resolve(""), appendGapLine: () => Promise.resolve(), now: () => "2026-12-25T00:00:00Z",
  });
  assert.deepEqual(badRpc, { jsonrpc: "2.0", id: 7, error: { code: RPC.invalidRequest, message: "not a JSON-RPC 2.0 request" } });
  const wizardOrgan = catalog.find((o) => o.id === "form-wizard");
  assert.ok(wizardOrgan !== undefined);
  const wizardStarter = starterSpec(wizardOrgan, "account", ["name", "email", "tier", "status"]);
  assert.equal(wizardStarter.sections?.length, 2);
  assert.equal(wizardStarter.sections?.[0]?.fields.length, 2);
  assert.equal(wizardStarter.sections?.[1]?.fields.length, 2);

  // 7. gate/craft.core.ts (nested parens in gradient, duration-650 boundary, closing tag continue)
  const slopGrad = scanSource("src/g.css", ".x { background: linear-gradient(rgb(139, 92, 246), rgb(236, 72, 153)); }", "test");
  assert.equal(slopGrad.findings.some((f) => f.rule === "UIB-08"), true);
  assert.equal(scanSource("src/d.tsx", '<div className="duration-650">ok</div>', "test").findings.some((f) => f.rule === "UIB-22"), false);
  assert.equal(scanSource("src/d.tsx", '<div className="duration-651">slow</div>', "test").findings.some((f) => f.rule === "UIB-22"), true);
  const closeTag = scanSource("src/t.tsx", '<div className="select-none"><span /></div>', "test");
  assert.equal(closeTag.findings.some((f) => f.rule === "UIB-12"), false);

  // 8. contract/field.core.ts + text.core.ts
  assert.deepEqual(FIELD_KINDS, ["string", "int", "money_minor", "date", "enum", "boolean", "ref"]);
  assert.equal(new FieldError("bad").name, "FieldError");
  assert.equal(isSlug("ok-1"), true);
  assert.equal(isSlug(123), false);

  // 9. organs: ledger-money-view, record-table, approval-queue, entity-detail-drawer, kpi-telemetry-strip
  const usd = parseCurrency("USD");
  const amtField = defineField("amount", "money_minor", { label: "Amount", currency: usd });
  const stField = defineField("status", "enum", { label: "Status", values: ["posted"] });
  const dtField = defineField("posted_on", "date", { label: "Date" });
  const txnField = defineField("txn", "string", { label: "Txn" });
  const mkLedger = (rows: readonly Row[]): string => renderLedger({
    screenId: "led", entityLabel: "Ledger", fields: [amtField, stField, dtField, txnField],
    columns: [amtField, stField, dtField, txnField], sections: [], editable: [],
    bind: { amount: amtField, status: stField, date: dtField, txn: txnField },
    metrics: [], relations: [], actions: [], rows, grants: new Set(),
  });
  const balancedHtml = mkLedger([
    { id: "r0", values: { amount: toMinor(0), status: "posted", posted_on: "2026-01-01", txn: "T1" } },
    { id: "r1", values: { amount: toMinor(500), status: "posted", posted_on: "2026-01-01", txn: "T2" } },
    { id: "r2", values: { amount: toMinor(-500), status: "posted", posted_on: "2026-01-01", txn: "T2" } },
  ]);
  assert.ok(balancedHtml.includes('data-minor="0"') && !balancedHtml.includes('class="ui-num ui-tone-positive" data-minor="0"'));
  assert.ok(balancedHtml.includes('data-balanced="true"') && !balancedHtml.includes("</strong> by "));
  const unbalHtml = mkLedger([
    { id: "r1", values: { amount: toMinor(500), status: "posted", posted_on: "2026-01-01", txn: "T2" } },
  ]);
  assert.ok(unbalHtml.includes('data-balanced="false"') && unbalHtml.includes("</strong> by "));

  const tblCols = [defineField("a", "string", { label: "A" }), defineField("b", "string", { label: "B" })];
  const tblRows = [{ id: "1", values: { a: "x", b: "y" } }];
  let tbl = createTable(tblCols, tblRows);
  tbl = reduceTable(tbl, { type: "filter", key: "a", values: [] });
  assert.equal(visibleRows(tbl).length, 1);
  tbl = reduceTable(tbl, { type: "focus", row: 0, col: 99 });
  assert.equal(tbl.cursor.col, 1);

  const q0 = createQueue([{ id: "i1", title: "Approve", reversibility: "reversible", before: "a", after: "b" }]);
  const q1 = reduceQueue(q0, { type: "approve", itemId: "i1", confirmed: false });
  assert.equal(q1.decisions[0]?.verdict, "approve");

  assert.deepEqual(createDrawer([]).tabs, ["fields"]);
  assert.deepEqual(createDrawer(["summary", "log"]).tabs, ["summary", "log"]);

  assert.equal(sparkline([], null).path, "");
  assert.notEqual(sparkline([1n, 2n, 3n], null).path, "");

  // 10. crucible/saliency.core.ts + uicrit.core.ts
  const grid = attentionGrid([{ id: "tr", kind: "cta", left: 800, top: 0, right: 1000, bottom: 200, fontPx: 20, lc: 90, focus: true }], 1000, 1000);
  const rightPeak = Math.max(...grid.filter((_, idx) => (idx % GRID) >= 48));
  const leftPeak = Math.max(...grid.filter((_, idx) => (idx % GRID) < 16));
  assert.ok(rightPeak > 0 && leftPeak === 0);

  const mkTarget = (w: number, h: number): Target => ({ id: "btn", group: "g", tier: "primary", emphasis: 2, left: 0, top: 0, right: w, bottom: h });
  const exactTarget = auditLayout({ width: 1440, height: 900, targets: [mkTarget(MIN_TARGET_PX, MIN_TARGET_PX)], blocks: [], rails: [] });
  assert.equal(exactTarget.some((f) => f.rule === "UIC-01"), false);
  const smallTarget = auditLayout({ width: 1440, height: 900, targets: [mkTarget(MIN_TARGET_PX - 1, MIN_TARGET_PX)], blocks: [], rails: [] });
  assert.equal(smallTarget.some((f) => f.rule === "UIC-01"), true);

  // 11. Round-3 precision kills: schema paths, money fallthrough, saliency y1, craft tags/slice/radius, genome per-file hash, mcp, table outbox
  const nullIssues = new Issues();
  assert.throws(() => parseScreenSpec(null, nullIssues), ScreenSpecError);
  assert.ok(nullIssues.list.some((i) => i.code === "bad-shape" && i.path === "screen"));
  const detailIssues = new Issues();
  parseScreenSpec({
    id: "ok-s", title: "Ok", organ: "form-wizard", entity: "e", capability: "e:list",
    sections: [{ id: "BAD_SEC", title: "S", fields: [] }],
    bind: { amount: 123 },
    metrics: [{ field: "x", label: "X", floor: parseJson("1.5", "f") }],
  }, detailIssues);
  assert.ok(detailIssues.list.some((i) => i.path === "screen.sections[0].id"));
  assert.ok(detailIssues.list.some((i) => i.path === "screen.bind.amount"));
  assert.ok(detailIssues.list.some((i) => i.path === "screen.metrics[0].floor"));

  assert.throws(() => parseCell(amtField, parseJson("19.99", "d")), (err) => err instanceof FieldError && !err.message.includes("not an integer"));

  const bandGrid = attentionGrid([{ id: "top", kind: "cta", left: 0, top: 0, right: 1000, bottom: 100, fontPx: 20, lc: 90, focus: true }], 1000, 1000);
  assert.equal(bandGrid[8 * GRID + 10], 0);

  assert.equal(scanSource("src/m1.css", ".spinner {\n  &:hover { color: blue; }\n  transition: opacity 200ms linear;\n}", "test").findings
    .some((f) => f.rule === "UIB-17"), false);
  assert.equal(scanSource("src/m2.css", ".spinner { color: red; }\n.ok {\n  transition: opacity 200ms linear;\n}", "test").findings
    .some((f) => f.rule === "UIB-17"), true);
  assert.equal(scanSource("src/n.tsx", '<div style="border-radius: 16px; padding: 4px"><span style="border-radius: 12px"></span>' +
    '<em style="border-radius: 2px"></em></div>', "test").findings.some((f) => f.rule === "UIB-15"), true);
  assert.equal(scanSource("src/r.tsx", '<div style="border-radius: 16px; padding: 4px"><span style="border-radius: 10px">ok</span></div>',
    "test").findings.some((f) => f.rule === "UIB-15"), false);

  const lockRec = parseJson(lockedText, "genome.lock");
  assert.ok(typeof lockRec === "object" && lockRec !== null && "files" in lockRec && typeof lockRec.files === "object" && lockRec.files !== null);
  const tamperedFiles: Record<string, string> = {};
  for (const [k, v] of Object.entries(lockRec.files)) tamperedFiles[k] = String(v);
  tamperedFiles["edg.json"] = "f".repeat(64);
  const perFileLock = checkGenome({ ...v1Files, "genome.lock": JSON.stringify({ ...lockRec, files: tamperedFiles }) });
  assert.ok(perFileLock.issues.some((i) => i.code === "lock-mismatch" && i.path === "genome.lock.files.edg.json"));
  const badDigestLock = checkGenome({ ...v1Files, "genome.lock": JSON.stringify({ ...lockRec, genome: "0".repeat(64) }) });
  assert.ok(badDigestLock.issues.some((i) => i.code === "lock-mismatch" && i.path === "genome.lock.genome"));

  const valTool = TOOLS.find((t) => t.name === "ui_bank_validate_spec");
  assert.ok(valTool !== undefined && JSON.stringify(valTool.inputSchema.properties).includes('"edg":{"type":"object"}'));
  const notifRes = await handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, {
    catalog, readGapLog: () => Promise.resolve(""), appendGapLine: () => Promise.resolve(), now: () => "2026-12-25T00:00:00Z",
  });
  assert.equal(notifRes, null);
  assert.equal(cleanFields(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"]).length, 8);
  assert.equal(queryBank(catalog, { intent: "table ledger approvals kpi wizard drawer", maxResults: 2 }).result.alt?.length, 1);

  let editTbl = createTable(tblCols, tblRows, ["a", "b"]);
  editTbl = reduceTable(editTbl, { type: "key", key: "Enter" });
  editTbl = reduceTable(editTbl, { type: "edit-input", draft: "x2" });
  editTbl = reduceTable(editTbl, { type: "edit-commit" });
  editTbl = reduceTable(editTbl, { type: "focus", row: 0, col: 1 });
  editTbl = reduceTable(editTbl, { type: "key", key: "Enter" });
  editTbl = reduceTable(editTbl, { type: "edit-input", draft: "y2" });
  editTbl = reduceTable(editTbl, { type: "edit-commit" });
  assert.equal(editTbl.outbox.length, 2);
});
