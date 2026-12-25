import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AA_LARGE_OR_UI, AA_TEXT, ContrastViolationError, DnaError, PRESET_IDS, compileDna, contrastRatio, emitCss, mix, parseBrandDna,
  parseHex, preset, presetSpec, relativeLuminance,
} from "../packages/dna/index.ts";
import type { BrandDnaSpec, Hex } from "../packages/dna/index.ts";

const hex = (v: string): Hex => parseHex(v, "test");

describe("dna: WCAG 2.1 math", () => {
  it("matches the reference luminance and contrast values", () => {
    assert.equal(relativeLuminance(hex("#ffffff")), 1);
    assert.equal(relativeLuminance(hex("#000000")), 0);
    assert.equal(contrastRatio(hex("#000000"), hex("#ffffff")), 21);
    assert.equal(contrastRatio(hex("#ffffff"), hex("#000000")), 21);
    assert.equal(Math.floor(contrastRatio(hex("#777777"), hex("#ffffff")) * 100) / 100, 4.47); // the classic near-miss
    assert.equal(Math.floor(contrastRatio(hex("#767676"), hex("#ffffff")) * 100) / 100, 4.54);
  });
  it("mixes colours with integer rounding", () => {
    assert.equal(mix(hex("#000000"), hex("#ffffff"), 500), "#808080");
    assert.equal(mix(hex("#102030"), hex("#102030"), 333), "#102030");
    assert.throws(() => mix(hex("#000000"), hex("#ffffff"), 1001), DnaError);
  });
});

describe("dna: the four presets", () => {
  for (const id of PRESET_IDS) {
    it(`${id} passes every WCAG AA pair`, () => {
      const dna = preset(id);
      assert.ok(dna.contrast.length >= 20, "checks text, UI boundary and focus pairs");
      for (const c of dna.contrast) {
        assert.ok(c.pass, `${c.pair} ${c.ratio}`);
        assert.ok(contrastRatio(c.fg, c.bg) >= c.min, `${c.pair} raw ratio below ${c.min}`);
      }
      const mins = new Set(dna.contrast.map((c) => c.min));
      assert.ok(mins.has(AA_TEXT) && mins.has(AA_LARGE_OR_UI));
      for (const pair of ["ink/canvas", "muted/surface", "on-accent/accent", "focus/canvas", "line-strong/surface"]) assert.ok(dna.contrast.some((c) =>
        c.pair === pair), pair);
    });
  }
  it("are wildly distinct: every pair differs on at least 4 of 8 design axes", () => {
    const axes = (s: BrandDnaSpec): string[] => [s.polarity, s.density, JSON.stringify(s.radius), s.border, s.elevation, s.motion, s.typography.display,
      s.typeScale.ratio];
    for (const a of PRESET_IDS) for (const b of PRESET_IDS) {
      if (a >= b) continue;
      const xa = axes(presetSpec(a)), xb = axes(presetSpec(b));
      const differ = xa.filter((v, i) => v !== xb[i]).length;
      assert.ok(differ >= 4, `${a} vs ${b} differ on only ${differ} axes`);
      assert.notEqual(preset(a).colors.accent, preset(b).colors.accent);
    }
  });
  it("emitCss is deterministic and carries every token", () => {
    const css = emitCss(preset("signal-commerce"));
    assert.equal(css, emitCss(preset("signal-commerce")));
    for (const v of ["--ui-canvas:", "--ui-on-accent:", "--ui-focus:", "--ui-step-4:", "--ui-radius-control: 999px", "--ui-easing:",
      "prefers-reduced-motion", "@media (max-width: 640px)", ":focus-visible"]) assert.ok(css.includes(v), v);
    assert.ok(emitCss(preset("clinical-grid")).includes("--ui-radius-control: 0px"));
    assert.ok(emitCss(preset("obsidian-studio")).includes("color-scheme: dark"));
  });
});

describe("dna: fails closed", () => {
  const base = presetSpec("warm-atelier");
  it("a planted low-contrast DNA throws ContrastViolationError naming the pairs", () => {
    const planted: BrandDnaSpec = { ...base, id: "planted-grey", seeds: { ...base.seeds, ink: hex("#8a8a8a"), canvas: hex("#9a9a9a") } };
    assert.throws(() => compileDna(planted), (err: unknown) => {
      assert.ok(err instanceof ContrastViolationError);
      assert.equal(err.dnaId, "planted-grey");
      assert.ok(err.violations.length > 0);
      assert.ok(err.violations.every((v) => !v.pass));
      return true;
    });
  });
  it("a weak focus ring alone is enough to fail", () => {
    const planted: BrandDnaSpec = { ...base, id: "weak-focus", seeds: { ...base.seeds, focus: hex("#efe6da") } };
    assert.throws(() => compileDna(planted), (err: unknown) => err instanceof ContrastViolationError && err.violations.some((v) =>
      v.pair.startsWith("focus/")));
  });
  it("a light accent that cannot carry text fails", () => {
    const planted: BrandDnaSpec = { ...base, id: "pale-accent", seeds: { ...base.seeds, accent: hex("#f0b27a") } };
    assert.throws(() => compileDna(planted), (err: unknown) => err instanceof ContrastViolationError && err.violations.some((v) =>
      v.pair === "accent/canvas"));
  });
  it("parseBrandDna rejects bad colours, unknown enums and CSS injection in fonts", () => {
    const raw = { ...JSON.parse(JSON.stringify(base)) as Record<string, unknown> };
    assert.throws(() => parseBrandDna({ ...raw, seeds: { ...base.seeds, ink: "red" } }), DnaError);
    assert.throws(() => parseBrandDna({ ...raw, density: "cozy" }), /density/);
    assert.throws(() => parseBrandDna({ ...raw, typography: { ...base.typography, body: "x; } body { background: url(evil)" } }), /font stack/);
    assert.throws(() => parseBrandDna({ ...raw, name: "<img src=x onerror=alert(1)>" }), /safe plain text/);
    assert.deepEqual(parseBrandDna(raw), base);
  });
});
