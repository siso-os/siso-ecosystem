import { test } from "node:test";
import assert from "node:assert/strict";
import { checkProbeSyntax } from "../test-support/probe.ts";
import { auditLayout, crowdedTargets, layoutExpression, neighbourGap, orphanedRails, readLayout, textWalls,
  weakHierarchy } from "../packages/crucible/index.ts";
import type { RailItem, Target, TextBlock, UicLayout } from "../packages/crucible/index.ts";

const rect = (left: number, top: number, w: number, h: number) => ({ left, top, right: left + w, bottom: top + h });
const target = (id: string, group: string, tier: Target["tier"], emphasis: Target["emphasis"], r: ReturnType<typeof rect>): Target => ({ id, group, tier,
  emphasis, ...r });
const column = (lefts: readonly number[]): RailItem[] => lefts.map((x, i) => ({ id: "r" + i, group: "rail", ...rect(x, 40 * i, 120, 32) }));
const prose = (over: Partial<TextBlock> = {}): TextBlock => ({ id: "p", chars: 400, fontPx: 16, lineHeightPx: 24, breaks: 0, ...rect(0, 0, 560, 168),
  ...over });

/** A clean confirm dialog footer plus a settings rail and readable prose, shaped like the shipped examples. */
const clean: UicLayout = {
  width: 390, height: 844,
  targets: [target("cancel", "foot", "secondary", 1, rect(16, 760, 120, 44)), target("save", "foot", "primary", 2, rect(148, 760, 200, 48))],
  blocks: [prose()],
  rails: column([16, 16, 16, 16, 17]),
};
const planted: Record<string, UicLayout> = {
  "UIC-01": { ...clean, targets: [target("tiny", "bar", "secondary", 1, rect(16, 16, 24, 24)), target("a", "row", "secondary", 1, rect(16, 100, 80, 44)),
    target("b", "row", "secondary", 1, rect(100, 100, 80, 44))] },
  "UIC-02": { ...clean, targets: [target("no", "foot", "secondary", 2, rect(16, 760, 160, 44)), target("yes", "foot", "primary", 2, rect(200, 760, 160,
    44))] },
  "UIC-03": { ...clean, rails: column([16, 16, 16, 23]) },
  "UIC-04": { ...clean, blocks: [prose({ chars: 2400, bottom: 168 }), prose({ id: "q", chars: 900, bottom: 400, lineHeightPx: 24 })] },
};

test("a clean layout passes all four UICrit probes", () => {
  assert.deepEqual(auditLayout(clean), []);
});

test("every UICrit probe bites on its planted defect and only that rule", () => {
  for (const [rule, layout] of Object.entries(planted)) {
    const rules = new Set(auditLayout(layout).map((f) => f.rule));
    assert.deepEqual([...rules], [rule], rule);
  }
});

test("UIC-01 flags undersized targets and cramped neighbours, but exempts inline links", () => {
  assert.equal(crowdedTargets(planted["UIC-01"]?.targets ?? []).length, 2);
  const row = (gap: number) => [target("a", "g", "secondary", 1, rect(0, 0, 80, 44)), target("b", "g", "secondary", 1, rect(80 + gap, 0, 80, 44))];
  assert.equal(crowdedTargets(row(5.9)).length, 1);
  assert.equal(crowdedTargets(row(6)).length, 0);
  assert.equal(crowdedTargets(row(-4)).length, 1);
  assert.equal(crowdedTargets([{ ...target("l", "p", "tertiary", 0, rect(0, 0, 60, 18)), inline: true }]).length, 0);
  assert.equal(crowdedTargets([target("a", "g1", "secondary", 1, rect(0, 0, 80, 44)), target("b", "g2", "secondary", 1, rect(82, 0, 80, 44))]).length, 0);
  assert.equal(neighbourGap(rect(0, 0, 10, 10), rect(20, 20, 10, 10)), null);
  assert.equal(neighbourGap(rect(0, 0, 10, 10), rect(14, 3, 10, 10)), 4);
  assert.equal(neighbourGap(rect(0, 0, 10, 10), rect(3, 14, 10, 10)), 4);
});

test("UIC-02 needs primary to be stronger in fill or 1.25x in area", () => {
  const pair = (p: Target["emphasis"], s: Target["emphasis"], pw: number) => [target("s", "g", "secondary", s, rect(0, 0, 100, 40)), target("p", "g",
    "primary", p, rect(110, 0, pw, 40))];
  assert.equal(weakHierarchy(pair(2, 2, 100)).length, 1);
  assert.equal(weakHierarchy(pair(2, 2, 124)).length, 1);
  assert.equal(weakHierarchy(pair(2, 2, 125)).length, 0);
  assert.equal(weakHierarchy(pair(2, 1, 100)).length, 0);
  assert.equal(weakHierarchy(pair(1, 2, 200)).length, 1);
  assert.equal(weakHierarchy([target("p", "g", "primary", 2, rect(0, 0, 100, 40))]).length, 0);
});

test("UIC-03 reports drift from a dominant rail and ignores two-column or tiny groups", () => {
  assert.deepEqual(orphanedRails(column([16, 16, 16, 23])).map((f) => f.id), ["r3"]);
  assert.deepEqual(orphanedRails(column([16, 17, 18, 16])), []);
  assert.deepEqual(orphanedRails(column([16, 16, 16, 90, 90, 90])), []);
  assert.deepEqual(orphanedRails(column([16, 16, 23])), []);
  const row = [0, 1, 2, 9].map((dy, i): RailItem => ({ id: "c" + i, group: "row", ...rect(i * 130, dy, 120, 32) }));
  assert.deepEqual(orphanedRails(row).map((f) => f.id), ["c3"]);
});

test("UIC-04 enforces the Bringhurst measure and unbroken-run limits", () => {
  assert.deepEqual(textWalls([prose()]), []);
  assert.equal(textWalls([prose({ chars: 1200, bottom: 120 })]).length, 1);
  assert.equal(textWalls([prose({ chars: 600, bottom: 24 * 14 })]).length, 1);
  assert.deepEqual(textWalls([prose({ chars: 600, bottom: 24 * 14, breaks: 3 })]), []);
  assert.deepEqual(textWalls([prose({ chars: 150, bottom: 24 })]), []);
});

test("readLayout narrows collector output and fails closed", () => {
  assert.deepEqual(readLayout(JSON.parse(JSON.stringify(clean))).targets.length, 2);
  assert.throws(() => readLayout({ ...clean, width: 0 }), /LAYOUT_INVALID/);
  assert.throws(() => readLayout({ ...clean, targets: [{ id: "x" }] }), /LAYOUT_INVALID/);
  assert.throws(() => readLayout(null), /LAYOUT_INVALID/);
  checkProbeSyntax(layoutExpression(390));
});
