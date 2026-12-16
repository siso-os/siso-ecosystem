// Design DNA WCAG contrast, gamut, typography, motion and CSS emission tests.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AA_TEXT, DnaError, OPS_DNA, contrastRatio, emitDnaCss, validateDna } from './dna.ts';
import type { Dna, FontId } from './dna.ts';

describe('design DNA', () => {
  it('OPS_DNA passes WCAG AA with >=5 chart colours and deterministic CSS', () => {
    assert.deepEqual(validateDna(OPS_DNA), { ok: true, findings: [] });
    assert.ok(OPS_DNA.chart.light.length >= 5 && OPS_DNA.chart.dark.length >= 5);
    const css = emitDnaCss(OPS_DNA);
    assert.match(css, /^\/\* Design DNA "ops" \(surface: ops\)\./);
    assert.match(css, /color-scheme: light dark;/);
    assert.match(css, /--ui-on-accent: oklch\(/);
    assert.match(css, /--ui-chart-6: oklch\(/);
    assert.match(css, /--ui-text-md: 1rem;/);
    assert.match(css, /--ui-space-4: 16px;/);
    assert.match(css, /--ui-radius: 6px;/);
    assert.match(css, /--ui-row-h: 44px;/);
    assert.match(css, /--ui-motion-fast: 120ms;/);
    assert.match(css, /--ui-ease: cubic-bezier\(0\.2, 0, 0, 1\);/);
    assert.match(css, /@media \(prefers-color-scheme: dark\) \{\n {2}:root:not\(\[data-ui-theme="light"\]\)/);
    assert.match(css, /:root\[data-ui-theme="dark"\] \{\n {2}color-scheme: dark;/);
    assert.match(css, /:root\[data-ui-theme="light"\] \{\n {2}color-scheme: light;/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\n {2}:root \{\n {4}--ui-motion-fast: 0ms;/);
    assert.doesNotMatch(css, /https?:|url\(/);
  });

  it('supports brand surface and fade reduced-motion mode', () => {
    const brand: Dna = {
      ...OPS_DNA, id: 'brand', surface: 'brand',
      typography: { sans: 'inter', display: 'fraunces', mono: 'geist-mono', baseRem: 1.0625, ratio: 1.25 },
      motion: { fastMs: 120, baseMs: 240, slowMs: 420, easing: 'decelerate', reduced: 'fade' },
    };
    assert.equal(validateDna(brand).ok, true);
    const css = emitDnaCss(brand);
    assert.match(css, /--ui-radius: 16px;/);
    assert.match(css, /--ui-row-h: 56px;/);
    assert.match(css, /--ui-space-2: 12px;/);
    assert.match(css, /prefers-reduced-motion: reduce\) \{\n {2}:root \{\n {4}--ui-motion-shift: 0px;\n {2}\}/);
    const serifGeist: Dna = { ...OPS_DNA, typography: { ...OPS_DNA.typography, sans: 'geist-sans', display: 'system-serif' } };
    assert.equal(validateDna(serifGeist).ok, true);
    assert.match(emitDnaCss(serifGeist), /Geist Variable.*Georgia/s);
  });

  it('computes WCAG contrast ratio accurately (black on white = 21:1, same = 1:1)', () => {
    assert.ok(Math.abs(contrastRatio({ l: 0, c: 0, h: 0 }, { l: 1, c: 0, h: 0 }) - 21) < 0.01);
    assert.equal(contrastRatio({ l: 0.5, c: 0.1, h: 120 }, { l: 0.5, c: 0.1, h: 120 }), 1);
  });

  it('rejects low-contrast, out-of-gamut, chart, font, range and motion faults and throws DnaError', () => {
    const lowContrast: Dna = { ...OPS_DNA, colors: { ...OPS_DNA.colors, light: { ...OPS_DNA.colors.light, muted: { l: 0.75, c: 0.01, h: 260 } } } };
    const vLow = validateDna(lowContrast);
    assert.equal(vLow.ok, false);
    const hit = vLow.findings.find((f) => f.code === 'CONTRAST' && f.pair === 'muted/bg');
    assert.ok(hit?.ratio !== undefined && hit.ratio < AA_TEXT);
    assert.throws(
      () => emitDnaCss(lowContrast),
      (err: unknown) => err instanceof DnaError && err.name === 'DnaError' && err.findings.length > 0 && /DNA ops refused:/.test(err.message),
    );

    const darkLow: Dna = { ...OPS_DNA, colors: { ...OPS_DNA.colors, dark: { ...OPS_DNA.colors.dark, fg: { l: 0.3, c: 0, h: 0 } } } };
    assert.ok(validateDna(darkLow).findings.some((f) => f.mode === 'dark' && f.pair === 'fg/bg'));

    const fewCharts: Dna = { ...OPS_DNA, chart: { ...OPS_DNA.chart, light: OPS_DNA.chart.light.slice(0, 4) } };
    assert.ok(validateDna(fewCharts).findings.some((f) => f.code === 'CHART' && /needs >= 5/.test(f.message)));

    const lowChart: Dna = { ...OPS_DNA, chart: { ...OPS_DNA.chart, light: [{ l: 0.95, c: 0.01, h: 90 }, ...OPS_DNA.chart.light.slice(1)] } };
    assert.ok(validateDna(lowChart).findings.some((f) => f.code === 'CONTRAST' && f.pair === 'chart-1/bg'));

    const gamutChart: Dna = { ...OPS_DNA, chart: { ...OPS_DNA.chart, light: [{ l: 0.5, c: 0.4, h: 145 }, ...OPS_DNA.chart.light.slice(1)] } };
    assert.ok(validateDna(gamutChart).findings.some((f) => f.code === 'GAMUT' && /chart-1/.test(f.message)));

    const first = OPS_DNA.chart.dark[0] ?? { l: 0.7, c: 0.1, h: 10 };
    const twins: Dna = { ...OPS_DNA, chart: { ...OPS_DNA.chart, dark: [...OPS_DNA.chart.dark.slice(0, 5), first] } };
    assert.ok(validateDna(twins).findings.some((f) => f.code === 'CHART' && /not distinct/.test(f.message)));

    const outOfGamut: Dna = { ...OPS_DNA, colors: { ...OPS_DNA.colors, light: { ...OPS_DNA.colors.light, accent: { l: 0.5, c: 0.4, h: 145 } } } };
    assert.ok(validateDna(outOfGamut).findings.some((f) => f.code === 'GAMUT' && /light\.accent/.test(f.message)));

    const monoAsSans: Dna = { ...OPS_DNA, typography: { ...OPS_DNA.typography, sans: 'system-mono' } };
    assert.ok(validateDna(monoAsSans).findings.some((f) => f.code === 'FONT' && /wrong kind/.test(f.message)));

    const unknownFont: Dna = { ...OPS_DNA, typography: { ...OPS_DNA.typography, sans: 'bogus' as FontId } };
    assert.ok(validateDna(unknownFont).findings.some((f) => f.code === 'FONT' && /not in the font registry/.test(f.message)));

    const badBase: Dna = { ...OPS_DNA, typography: { ...OPS_DNA.typography, baseRem: 0.5 } };
    assert.ok(validateDna(badBase).findings.some((f) => f.code === 'RANGE' && /baseRem/.test(f.message)));

    const badRatio: Dna = { ...OPS_DNA, typography: { ...OPS_DNA.typography, ratio: 1.5 } };
    assert.ok(validateDna(badRatio).findings.some((f) => f.code === 'RANGE' && /ratio/.test(f.message)));

    const badMotion: Dna = { ...OPS_DNA, motion: { ...OPS_DNA.motion, slowMs: 601 } };
    assert.ok(validateDna(badMotion).findings.some((f) => f.code === 'MOTION'));
    const zeroFast: Dna = { ...OPS_DNA, motion: { ...OPS_DNA.motion, fastMs: 0 } };
    assert.ok(validateDna(zeroFast).findings.some((f) => f.code === 'MOTION'));
  });
});
