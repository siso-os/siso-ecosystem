import { test } from "node:test";
import assert from "node:assert/strict";
import { checkProbeSyntax } from "../test-support/probe.ts";
import { readFileSync, readdirSync } from "node:fs";
import { compileScreenToHtml, parseEdg } from "../packages/compiler/index.ts";
import { parseJson } from "../packages/contract/index.ts";
import { inkBalance, judge, lintMicrocopy, measureExpression, readMeasure, tortureFixtures, verticalRails } from "../packages/crucible/index.ts";
import type { PageMetrics, PageRun } from "../packages/crucible/index.ts";
import { preset } from "../packages/dna/index.ts";
import { EXAMPLE_APPS } from "../bin/build-examples.ts";

test("rail clustering is order independent, inclusive at two pixels, and resists chaining", () => {
  assert.equal(verticalRails([8, 0, 2, 10, 4]), 3);
  assert.equal(verticalRails([]), 0);
  assert.equal(verticalRails(Array.from({ length: 9 }, (_, i) => i * 3)), 9);
});

test("ink union clips both axes, ignores overlap and distinguishes empty quadrants", () => {
  const box = { left: -10, top: -2, right: 50, bottom: 50 };
  const quarter = inkBalance([box, box, { ...box, left: 101, right: 150 }], 100, 100);
  assert.equal(quarter.inkRatio, 0.25);
  assert.ok(quarter.quadrantBalance > 3.5);
  assert.deepEqual(inkBalance([{ ...box, right: 110, bottom: 110 }], 100, 100), { inkRatio: 1, quadrantBalance: 1 });
  assert.throws(() => inkBalance([], 0, 100));
});

test("microcopy spots filler and lengthy actions without penalising useful labels", () => {
  for (const copy of ["Welcome to your Dashboard!", "Streamlined Hub", "Leverage   your team", "Click here to save"]) assert.ok(lintMicrocopy(copy).length);
  assert.deepEqual(lintMicrocopy("Approve the next scheduled payment", true), ["primary action exceeds four words"]);
  assert.deepEqual(lintMicrocopy("Approve the next payment", true), []);
  assert.deepEqual(lintMicrocopy("Approve the next scheduled payment"), []);
});

test("Chrome probe validates evidence before judging each craft defect", () => {
  checkProbeSyntax(measureExpression(390));
  const raw = { scrollWidth: 390, innerWidth: 390, viewportWidth: 390, interactiveCount: 0, verticalRails: 8, inkRatio: 0.2, quadrantBalance: 1, apca: [],
    tabular: [], copy: [] };
  assert.throws(() => readMeasure({ ...raw, apca: [true] }), /INVALID/);
  assert.throws(() => readMeasure({ ...raw, inkRatio: NaN }), /GEOMETRY/);
  const page = (over: Partial<PageMetrics>): PageRun => ({
    page: "test", viewport: "390", screenshot: { file: "x", sha256: "0".repeat(64), bytes: 10 },
    metrics: { ...readMeasure(raw), renderMs: 1, consoleErrors: 0, pageErrors: 0, horizontalOverflowPx: 0, clippedInteractiveCount: 0,
      ariaMissingLabels: 0, contrastFailures: 0, keyboardReachableCount: 0, ...over },
    evidence: { clipped: [], ariaMissing: [], contrast: [], consoleErrors: [], pageErrors: [], loadError: null },
  });
  assert.ok(judge(page({})).pass);
  assert.ok(judge(page({ uicritFailures: 3, saliencyFailures: 1 })).pass, "UIC and saliency counts are advisory");
  for (const defect of [{ verticalRails: 9 }, { apcaFailures: 1 }, { tabularFailures: 1 }, { copyFailures: 1 }]) {
    const result = judge(page(defect));
    assert.equal(result.pass, false);
    assert.equal(result.failures[0]?.split(":")[0], Object.keys(defect)[0]);
  }
});

test("all example EDGs produce five deterministic typed states and compile for every screen", () => {
  for (const app of EXAMPLE_APPS) {
    const root = new URL("../examples/" + app + "/", import.meta.url);
    const read = (file: string) => parseJson(readFileSync(new URL(file, root), "utf8"), file);
    const raw = read("edg.json"), edg = parseEdg(raw);
    const fixtures = tortureFixtures(raw);
    assert.deepEqual(fixtures, tortureFixtures(raw));
    assert.deepEqual(fixtures.map((f) => f.state), ["populated", "empty", "loading", "error", "torture-overflow"]);
    assert.equal(fixtures[2]?.loading, true);
    assert.ok(fixtures[3]?.error);
    for (const fixture of fixtures) {
      for (const rows of Object.values(fixture.data)) assert.equal(rows.length, ["populated", "torture-overflow"].includes(fixture.state) ? 1 : 0);
      for (const file of readdirSync(new URL("screens/", root))) {
        const html = compileScreenToHtml(read("screens/" + file), edg, preset("clinical-grid"), fixture);
        if (fixture.loading) assert.match(html, /aria-busy="true"/);
        if (fixture.error) assert.match(html, /role="alert" data-state="error">Permission denied/);
        assert.doesNotMatch(html, /\bNaN\b/);
      }
    }
    if (app === "agency-ops") {
      const values = fixtures[4]?.data["engagement"]?.[0]?.values;
      assert.equal(values?.["retainer"], 999_999_999_999n);
      assert.match(String(values?.["name"]), /^Đ.{89}$/u);
    }
  }
  assert.throws(() => tortureFixtures({}));
});
