import { test } from "node:test";
import assert from "node:assert/strict";
import { attentionGrid, GRID, importance, readSalient, topQuartileThreshold, verifySaliency } from "../packages/crucible/index.ts";
import type { SalientElement } from "../packages/crucible/index.ts";

const el = (id: string, kind: SalientElement["kind"], left: number, top: number, w: number, h: number, fontPx: number, lc: number,
  focus = false): SalientElement =>
  ({ id, kind, left, top, right: left + w, bottom: top + h, fontPx, lc, focus });

/** A hero: big dark heading, a short lede, a solid primary CTA with air around it, and a quiet footer note. */
const clean: SalientElement[] = [
  el("h1", "heading", 24, 96, 340, 88, 40, 100, true),
  el("lede", "text", 24, 200, 340, 48, 16, 80),
  el("cta", "cta", 24, 280, 200, 52, 18, 90, true),
  el("note", "text", 24, 760, 340, 20, 12, 60),
  el("stat1", "text", 24, 380, 100, 24, 14, 70), el("stat2", "text", 150, 380, 100, 24, 14, 70), el("stat3", "text", 270, 380, 100, 24, 14, 70),
  el("body1", "text", 24, 440, 340, 60, 14, 60), el("body2", "text", 24, 520, 340, 60, 14, 60), el("body3", "text", 24, 600, 340, 60, 14, 60),
];
const planted: Record<string, SalientElement[]> = {
  "CTA below the fold": clean.map((e) => (e.id === "cta" ? { ...e, top: 900, bottom: 952 } : e)),
  "CTA drowned by a louder banner": [...clean.filter((e) => e.id !== "cta"), el("banner", "media", 0, 260, 390, 420, 16, 108), el("cta", "cta", 24, 300, 90,
    28, 11, 40, true)],
  "hero heading tiny and faint": clean.map((e) => (e.id === "h1" ? el("h1", "heading", 24, 96, 120, 14, 12, 15, true) : e)).concat(el("banner", "media", 0,
    120, 390, 300, 16, 108)),
};

test("a well-formed first viewport puts the hero heading and primary CTA in the top-quartile region", () => {
  const result = verifySaliency(clean, 390, 844);
  assert.deepEqual(result.failures, []);
  assert.equal(result.checked, 2);
  assert.ok(result.focus.every((f) => f.pass && f.rank <= 3));
});

test("each planted attention failure is rejected loudly", () => {
  for (const [name, elements] of Object.entries(planted)) {
    const result = verifySaliency(elements, 390, 844);
    assert.equal(result.pass, false, name);
    assert.ok(result.failures.length > 0, name);
  }
  assert.match(verifySaliency(planted["CTA below the fold"] ?? [], 390, 844).failures[0] ?? "", /below the fold/);
  assert.match(verifySaliency(planted["CTA drowned by a louder banner"] ?? [], 390, 844).failures.join(), /top quartile/);
});

test("the grid is 64x64, deterministic, order independent and zero for below-fold content", () => {
  const a = attentionGrid(clean, 390, 844), b = attentionGrid(clean.toReversed(), 390, 844);
  assert.equal(a.length, GRID * GRID);
  assert.deepEqual(a, b);
  assert.deepEqual(attentionGrid(clean, 390, 844), a);
  assert.ok(a.every((v) => Number.isInteger(v) && v >= 0));
  assert.ok(attentionGrid([el("x", "text", 0, 900, 100, 20, 16, 90)], 390, 844).every((v) => v === 0));
  assert.throws(() => attentionGrid(clean, 0, 844));
  assert.equal(topQuartileThreshold([]), 0);
  assert.equal(topQuartileThreshold([5, 1]), 1);
  assert.equal(topQuartileThreshold([5, 4, 3, 2]), 3);
  assert.equal(topQuartileThreshold([9, 8, 7, 6, 5, 4, 3, 2, 1]), 7);
});

test("physics: more contrast, size and air raise importance; a crowded rival lowers it", () => {
  const solo = (lc: number, fontPx: number) => Math.max(...attentionGrid([el("a", "cta", 100, 100, 120, 40, fontPx, lc)], 390, 844));
  assert.ok(solo(90, 16) > solo(30, 16));
  assert.ok(solo(90, 24) > solo(90, 16));
  const a = el("a", "cta", 100, 100, 120, 40, 16, 90), rival = el("b", "text", 100, 142, 120, 40, 16, 90);
  assert.ok(importance(a, [a, rival], 390, 844) < importance(a, [a], 390, 844));
});

test("readSalient fails closed on malformed collector output", () => {
  assert.equal(readSalient(JSON.parse(JSON.stringify(clean))).length, clean.length);
  assert.throws(() => readSalient("no"), /SALIENT_INVALID/);
  assert.throws(() => readSalient([{ id: "x", kind: "blob", focus: false, left: 0, top: 0, right: 1, bottom: 1, fontPx: 1, lc: 1 }]), /SALIENT_INVALID/);
  assert.throws(() => readSalient([{ id: "x", kind: "cta", focus: false, left: NaN, top: 0, right: 1, bottom: 1, fontPx: 1, lc: 1 }]), /SALIENT_INVALID/);
});
