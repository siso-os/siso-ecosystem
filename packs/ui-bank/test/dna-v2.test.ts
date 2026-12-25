import { test } from "node:test";
import assert from "node:assert/strict";
import { apcaContrast, compileDna, concentricRadius, emitCss, extractDna, fromOklch, mix, mixOklch, parseBrandDna, parseHex, PRESET_IDS, preset, presetSpec,
  toOklch } from "../packages/dna/index.ts";

const hex = (color: string) => parseHex(color, "test");
const black = hex("#000000"), white = hex("#ffffff");

test("OKLCH reference red, neutral midpoint, short hue arc and exact sRGB round trips", () => {
  assert.deepEqual(toOklch(hex("#ff0000")), { l: 0.627955, c: 0.257683, h: 29.233885 });
  assert.equal(mix(black, white, 500), "#808080");
  assert.equal(mixOklch(black, white, 500), "#636363");
  for (const color of [black, white, hex("#3498db"), hex("#ff0000"), hex("#099601")]) {
    assert.equal(fromOklch(toOklch(color)), color);
    assert.equal(mixOklch(color, white, 0), color);
    assert.equal(mixOklch(black, color, 1000), color);
  }
  const midpoint = mixOklch(fromOklch({ l: 0.6, c: 0.1, h: 350 }), fromOklch({ l: 0.6, c: 0.1, h: 10 }), 500);
  assert.ok(Math.cos(toOklch(midpoint).h * Math.PI / 180) > 0.99);
  for (const p of [-1, 0.5, 1001, NaN]) assert.throws(() => mixOklch(black, white, p));
  assert.throws(() => fromOklch({ l: 1.5, c: 0, h: 0 }));
});

test("APCA is signed, clamps near black and accompanies all WCAG checks", () => {
  assert.equal(apcaContrast(black, white), 106.04);
  assert.equal(apcaContrast(white, black), -107.88);
  assert.equal(apcaContrast(black, hex("#010101")), 0);
  for (const id of PRESET_IDS) {
    const dna = preset(id);
    assert.deepEqual(dna.apcaChecks.map((c) => c.pair), dna.contrast.map((c) => c.pair));
    for (const pair of dna.apcaChecks) assert.ok(pair.pass && Math.abs(pair.lc) >= pair.min, id + pair.pair);
  }
});

test("concentric corners, fixed choreography and typography follow the compiled brand", () => {
  assert.equal(concentricRadius(20, 8), 12);
  assert.equal(concentricRadius(6, 8), 0);
  assert.throws(() => concentricRadius(8, -1));
  const spec = presetSpec("signal-commerce");
  const dna = compileDna({ ...spec, density: "compact" });
  assert.equal(dna.radius.inner, "8px");
  assert.equal(dna.motion.frequentAction, "0ms");
  assert.match(dna.motion.tactilePress, /^80ms/);
  assert.match(dna.motion.popoverEnter, /^180ms/);
  assert.match(dna.motion.microHover, /^90ms/);
  assert.equal(compileDna({ ...spec, motion: "still" }).motion.tactilePress, "0ms");
  const css = emitCss(dna);
  for (const part of ["--ui-radius-inner: 8px", "prefers-reduced-motion: reduce", "text-wrap: pretty", "text-wrap: balance",
    "tabular-nums"]) assert.ok(css.includes(part));
  assert.doesNotMatch(css, /font-smoothing/);
  assert.match(emitCss(preset("obsidian-studio")), /-webkit-font-smoothing: antialiased/);
});

for (const [name, canvas, ink, surface, accent, font, height, radius, duration, ratio] of [
  ["Linear", "rgb(10, 11, 14)", "#ededed", "#1b1c22", "#696bf1", "Inter", 32, 6, "120ms", 1.2],
  ["Stripe", "#ffffff", "#0a2540", "#f3f6fa", "#635bff", "Helvetica Neue", 40, 4, "0.2s", 1.25],
  ["Atelier", "#faf5ec", "#2b1d14", "#eee6d9", "#a53313", "Georgia", 48, 24, "0s", 4 / 3],
] as const) {
  test("extracts a verified " + name + "-like computed style palette and harmonic scale", () => {
    const samples = [
      { tag: "body", area: 900000, style: { color: ink, backgroundColor: canvas, fontSize: "16px", fontFamily: font } },
      { tag: "section", area: 320000, backgroundColor: surface },
      { tag: "h2", fontSize: 16 * ratio, fontWeight: "600" },
      { tag: "h1", fontSize: 16 * ratio ** 2, fontWeight: "700" },
      { tag: "button", height, borderRadius: radius + "px", backgroundColor: accent, transitionDuration: duration },
    ];
    const result = extractDna({ samples });
    assert.deepEqual(result, extractDna(samples));
    assert.equal(result.ladder.surface, surface);
    assert.equal(result.ladder.accent, accent);
    assert.equal(result.brand.polarity, name === "Linear" ? "dark" : "light");
    assert.equal(result.brand.density, name === "Linear" ? "compact" : name === "Stripe" ? "balanced" : "airy");
    assert.equal(result.brand.motion, name === "Linear" ? "snappy" : name === "Stripe" ? "smooth" : "still");
    assert.equal(result.brand.typeScale.ratio, name === "Linear" ? "minor-third" : name === "Stripe" ? "major-third" : "perfect-fourth");
    assert.equal(result.brand.typography.body, font);
    assert.deepEqual(compileDna(parseBrandDna(result.brand)), result.dna);
    assert.ok(result.dna.contrast.every((c) => c.pass));
  });
}

test("extractor refuses missing paint, malformed channels and injected fonts, repairs weak ink", () => {
  const body = { tag: "body", backgroundColor: "#ffffff", color: "#bbbbbb" };
  assert.throws(() => extractDna([]));
  assert.throws(() => extractDna([{ ...body, color: "rgb(300,0,0)" }]));
  assert.throws(() => extractDna([{ ...body, fontFamily: "x; color: red" }]));
  assert.notEqual(extractDna([body]).brand.seeds.ink, body.color);
});
