import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AA_TEXT, DnaError, LOOK_IDS, contrastRatio, emitCss, isLookId, look, lookSpec, parseBrandDna, parseLooks } from "../packages/dna/index.ts";
import { SHELL_IDS, compileApp, resolveBrand } from "../packages/compiler/index.ts";
import { chipTone } from "../packages/organs/index.ts";

describe("UI Hub's looks as brands", () => {
  it("every look compiles, and its words, links, chips and buttons can all be read", () => {
    assert.ok(LOOK_IDS.length >= 130, String(LOOK_IDS.length));
    for (const id of LOOK_IDS) {
      const { colors: c, contrast } = look(id);
      assert.ok(contrast.every((x) => x.pass), id);
      for (const [words, ground] of [[c.ink, c.canvas], [c.muted, c.raised], [c.accent, c.surface], [c["on-fill"], c.fill], [c.positive,
        c["positive-soft"]], [c.negative, c["negative-soft"]], [c.caution, c["caution-soft"]]] as const) {
        assert.ok(contrastRatio(words, ground) >= AA_TEXT, `${id}: ${words} on ${ground}`);
      }
    }
  });
  it("keeps the look's own button colour, corners and panels", () => {
    const { colors, radius } = look("stripe");
    assert.deepEqual([colors.fill, colors["on-fill"], colors.surface, radius.control], ["#533afd", "#ffffff", "#f6f9fc", "8px"]);
    assert.equal(lookSpec("linear.app").id, "linear-app");
    assert.equal(lookSpec("linear.app").name, "In the style of Linear");
    assert.match(emitCss(look("linear.app")), /color-scheme: dark/);
  });
  it('is chosen in brand.json with { "look": "<id>" }, and is a plain brand underneath', () => {
    assert.equal(resolveBrand({ look: "stripe" }).id, "stripe");
    assert.deepEqual(parseBrandDna(JSON.parse(JSON.stringify(lookSpec("stripe")))), lookSpec("stripe"));
    assert.throws(() => resolveBrand({ look: "nobody" }), DnaError);
    assert.ok(!isLookId("nobody") && !isLookId(null));
    assert.throws(() => compileApp({ edg: {}, brand: { look: "stripe", accent: "#fff" }, screens: [] }));
  });
  it("refuses a row with no name or a broken colour", () => {
    assert.throws(() => parseLooks({ looks: [{ i: "x" }] }), /an id and a name/);
    assert.throws(() => parseLooks({ looks: [{ i: "x", n: "X", c: "red" }] }), /#rrggbb/);
    assert.throws(() => parseLooks([]), DnaError);
  });
});

describe("shells", () => {
  const read = (p: string): unknown => JSON.parse(readFileSync(new URL(`../examples/clinic-portal/${p}`, import.meta.url), "utf8"));
  const app = (brand: unknown, live = false): string => compileApp({ edg: read("edg.json"), brand, data: read("data.json"),
    screens: [read("screens/ops.spec.json"), read("screens/changes.spec.json")], live }).files["ops.html"] ?? "";
  it("is one word in brand.json, and changes where the menu is and nothing else", () => {
    const bare = (h: string): string => h.replace(/ data-shell="\w+"/, "").replace(/<style>[^]*?<\/style>/, "");
    const plain = app({ look: "stripe" });
    assert.match(plain, /<html [^>]*data-shell="sidebar">/, "a sidebar when none is written");
    for (const shell of SHELL_IDS) {
      const page = app({ look: "stripe", shell });
      assert.match(page, new RegExp(`<html [^>]*data-shell="${shell}">`));
      assert.equal(bare(page), bare(plain), shell);
      for (const other of SHELL_IDS) assert.equal(page.includes(
        `[data-shell="${other}"] .ui-`), other === shell && shell !== "sidebar", `${shell} page, ${other} styles`);
    }
  });
  it("goes with a preset or a whole brand too, and is refused when there is no such shell", () => {
    assert.match(app({ preset: "clinical-grid", shell: "dock" }), /data-shell="dock"/);
    assert.match(app({ ...lookSpec("stripe"), shell: "tabs" }), /data-shell="tabs"/);
    assert.throws(() => app({ look: "stripe", shell: "drawer" }), /shell: "drawer" is not one of sidebar, inset, rail, topbar, tabs, dock/);
  });
  it("is all six in a live preview, so it can change while you watch", () => {
    const page = app({ look: "stripe" }, true);
    for (const id of SHELL_IDS) if (id !== "sidebar") assert.ok(page.includes(`[data-shell="${id}"] .ui-rail`), id);
  });
});

describe("status words", () => {
  it("take the colour they mean, and none when they do not say", () => {
    assert.deepEqual(["cleared", "In progress", "one_way_door", "no-show", "casting"].map(chipTone), ["positive", "caution", "negative", "negative",
      "muted"]);
  });
});
