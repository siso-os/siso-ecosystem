// Minimal Design DNA: one typed OKLCH token set (light + dark) with a WCAG solver and deterministic `--ui-*` CSS emission.
// A DNA that fails validateDna never reaches CSS: emitDnaCss throws, so a low-contrast brand cannot ship by accident.
export type Mode = 'light' | 'dark';
export type Surface = 'ops' | 'brand';
/** OKLCH: lightness 0..1, chroma 0..0.4, hue in degrees. */
export interface Oklch { readonly l: number; readonly c: number; readonly h: number }

const COLOR_ROLES = ['bg', 'surface', 'fg', 'muted', 'accent', 'onAccent', 'border', 'ring', 'danger', 'onDanger'] as const;
export type ColorRole = (typeof COLOR_ROLES)[number];
export type ModeTokens = Readonly<Record<ColorRole, Oklch>>;

const FONT_REGISTRY = {
  'system-sans': { stack: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif', kind: 'sans' },
  'system-serif': { stack: 'ui-serif, Georgia, Cambria, "Times New Roman", serif', kind: 'serif' },
  'system-mono': { stack: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', kind: 'mono' },
  inter: { stack: '"Inter Variable", ui-sans-serif, system-ui, sans-serif', kind: 'sans' },
  'geist-sans': { stack: '"Geist Variable", ui-sans-serif, system-ui, sans-serif', kind: 'sans' },
  'geist-mono': { stack: '"Geist Mono Variable", ui-monospace, Menlo, monospace', kind: 'mono' },
  fraunces: { stack: '"Fraunces Variable", ui-serif, Georgia, serif', kind: 'serif' },
} as const;
export type FontId = keyof typeof FONT_REGISTRY;

const EASINGS = { standard: 'cubic-bezier(0.2, 0, 0, 1)', decelerate: 'cubic-bezier(0, 0, 0, 1)' } as const;
export type Easing = keyof typeof EASINGS;

export interface Dna {
  readonly id: string;
  readonly surface: Surface;
  readonly colors: Readonly<Record<Mode, ModeTokens>>;
  readonly chart: Readonly<Record<Mode, readonly Oklch[]>>;
  readonly typography: { readonly sans: FontId; readonly display: FontId; readonly mono: FontId; readonly baseRem: number; readonly ratio: number };
  readonly motion: { readonly fastMs: number; readonly baseMs: number; readonly slowMs: number; readonly easing: Easing; readonly reduced: 'instant' | 'fade' };
}

export interface DnaFinding {
  readonly code: 'CONTRAST' | 'GAMUT' | 'CHART' | 'FONT' | 'MOTION' | 'RANGE';
  readonly message: string;
  readonly mode?: Mode;
  readonly pair?: string;
  readonly ratio?: number;
  readonly min?: number;
}
export interface DnaVerdict { readonly ok: boolean; readonly findings: readonly DnaFinding[] }

export class DnaError extends Error {
  readonly findings: readonly DnaFinding[];
  constructor(id: string, findings: readonly DnaFinding[]) {
    super(`DNA ${id} refused: ${findings.map((f) => f.message).join('; ')}`);
    this.name = 'DnaError';
    this.findings = findings;
  }
}

/** WCAG 2.2 1.4.3 (text) and 1.4.11 (UI components, large text). */
export const AA_TEXT = 4.5;
const AA_UI = 3;

function oklchToLinear(c: Oklch): readonly [number, number, number] {
  const a = c.c * Math.cos((c.h * Math.PI) / 180);
  const b = c.c * Math.sin((c.h * Math.PI) / 180);
  const l = (c.l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (c.l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (c.l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));
const GAMUT_EPS = 0.0005;
const inGamut = (c: Oklch): boolean => oklchToLinear(c).every((v) => v >= -GAMUT_EPS && v <= 1 + GAMUT_EPS);

function luminanceOfLinear(lin: readonly [number, number, number]): number {
  return 0.2126 * clamp01(lin[0]) + 0.7152 * clamp01(lin[1]) + 0.0722 * clamp01(lin[2]);
}

const ratioOf = (la: number, lb: number): number => (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
/** WCAG contrast ratio between two OKLCH colours, from the colour the browser will actually paint. */
export const contrastRatio = (a: Oklch, b: Oklch): number => ratioOf(luminanceOfLinear(oklchToLinear(a)), luminanceOfLinear(oklchToLinear(b)));

const oklabOf = (c: Oklch): readonly [number, number, number] => [c.l, c.c * Math.cos((c.h * Math.PI) / 180), c.c * Math.sin((c.h * Math.PI) / 180)];
function deltaOk(a: Oklch, b: Oklch): number {
  const [l1, a1, b1] = oklabOf(a);
  const [l2, a2, b2] = oklabOf(b);
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2);
}

const PAIRS: ReadonlyArray<readonly [ColorRole, ColorRole, number]> = [
  ['fg', 'bg', AA_TEXT], ['fg', 'surface', AA_TEXT], ['muted', 'bg', AA_TEXT], ['muted', 'surface', AA_TEXT],
  ['onAccent', 'accent', AA_TEXT], ['onDanger', 'danger', AA_TEXT], ['danger', 'bg', AA_TEXT], ['danger', 'surface', AA_TEXT],
  ['accent', 'bg', AA_UI], ['accent', 'surface', AA_UI], ['border', 'bg', AA_UI], ['border', 'surface', AA_UI],
  ['ring', 'bg', AA_UI], ['ring', 'surface', AA_UI],
];
const MIN_CHART_COLORS = 5;
const MIN_CHART_DISTANCE = 0.06;
const floor2 = (n: number): number => Math.floor(n * 100) / 100;

export function validateDna(dna: Dna): DnaVerdict {
  const findings: DnaFinding[] = [];
  for (const mode of ['light', 'dark'] as const) {
    const tokens = dna.colors[mode];
    for (const role of COLOR_ROLES) {
      if (!inGamut(tokens[role])) findings.push({ code: 'GAMUT', mode, message: `${mode}.${role} is outside sRGB; the browser would clip it` });
    }
    for (const [fg, bg, min] of PAIRS) {
      const ratio = floor2(contrastRatio(tokens[fg], tokens[bg]));
      if (ratio < min) findings.push({ code: 'CONTRAST', mode, pair: `${fg}/${bg}`, ratio, min, message: `${mode} ${fg}/${bg} ${ratio}:1 < ${min}:1` });
    }
    const chart = dna.chart[mode];
    if (chart.length < MIN_CHART_COLORS) findings.push({ code: 'CHART', mode, message: `${mode} chart palette needs >= ${MIN_CHART_COLORS} colours` });
    for (const [i, color] of chart.entries()) {
      if (!inGamut(color)) findings.push({ code: 'GAMUT', mode, message: `${mode} chart-${i + 1} is outside sRGB` });
      for (const bg of ['bg', 'surface'] as const) {
        const ratio = floor2(contrastRatio(color, tokens[bg]));
        if (ratio < AA_UI) {
          const pair = `chart-${i + 1}/${bg}`;
          findings.push({ code: 'CONTRAST', mode, pair, ratio, min: AA_UI, message: `${mode} ${pair} ${ratio}:1 < ${AA_UI}:1` });
        }
      }
      for (const [j, other] of chart.entries()) {
        if (j > i && deltaOk(color, other) < MIN_CHART_DISTANCE) {
          findings.push({ code: 'CHART', mode, message: `${mode} chart-${i + 1} and chart-${j + 1} are not distinct` });
        }
      }
    }
  }
  const t = dna.typography;
  for (const [slot, id] of [['sans', t.sans], ['display', t.display], ['mono', t.mono]] as const) {
    const font = Object.hasOwn(FONT_REGISTRY, id) ? FONT_REGISTRY[id] : undefined;
    if (font === undefined) findings.push({ code: 'FONT', message: `typography.${slot} "${id}" is not in the font registry` });
    else if ((slot === 'mono') !== (font.kind === 'mono')) {
      findings.push({ code: 'FONT', message: `typography.${slot} "${id}" has the wrong kind (${font.kind})` });
    }
  }
  if (!(t.baseRem >= 0.875 && t.baseRem <= 1.125)) findings.push({ code: 'RANGE', message: 'typography.baseRem must be 0.875..1.125' });
  if (!(t.ratio >= 1.1 && t.ratio <= 1.4)) findings.push({ code: 'RANGE', message: 'typography.ratio must be 1.1..1.4' });
  const m = dna.motion;
  if (!(m.fastMs > 0 && m.fastMs < m.baseMs && m.baseMs < m.slowMs && m.slowMs <= 600)) {
    findings.push({ code: 'MOTION', message: 'motion needs 0 < fastMs < baseMs < slowMs <= 600' });
  }
  return { ok: findings.length === 0, findings };
}

const kebab = (s: string): string => s.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
const trim = (n: number, digits: number): string => String(Number(n.toFixed(digits)));
const oklchCss = (c: Oklch): string => `oklch(${trim(c.l, 4)} ${trim(c.c, 4)} ${trim(c.h, 2)})`;

function modeDecls(tokens: ModeTokens, chart: readonly Oklch[]): string[] {
  return [
    ...COLOR_ROLES.map((r) => `--ui-${kebab(r)}: ${oklchCss(tokens[r])};`),
    ...chart.map((c, i) => `--ui-chart-${i + 1}: ${oklchCss(c)};`),
  ];
}

const SURFACES = { ops: { unit: 4, radius: 6, rowH: 44 }, brand: { unit: 6, radius: 16, rowH: 56 } } as const;

function staticDecls(dna: Dna): string[] {
  const s = SURFACES[dna.surface], t = dna.typography, m = dna.motion;
  const steps = [['xs', -2], ['sm', -1], ['md', 0], ['lg', 1], ['xl', 2], ['2xl', 3]] as const;
  return [
    `--ui-font-sans: ${FONT_REGISTRY[t.sans].stack};`,
    `--ui-font-display: ${FONT_REGISTRY[t.display].stack};`,
    `--ui-font-mono: ${FONT_REGISTRY[t.mono].stack};`,
    ...steps.map(([name, n]) => `--ui-text-${name}: ${trim(t.baseRem * t.ratio ** n, 3)}rem;`),
    '--ui-leading: 1.5;',
    ...[1, 2, 3, 4, 6, 8].map((n, i) => `--ui-space-${i + 1}: ${n * s.unit}px;`),
    `--ui-radius: ${s.radius}px;`,
    `--ui-row-h: ${s.rowH}px;`,
    '--ui-tap-min: 44px;',
    `--ui-motion-fast: ${m.fastMs}ms;`,
    `--ui-motion-base: ${m.baseMs}ms;`,
    `--ui-motion-slow: ${m.slowMs}ms;`,
    `--ui-ease: ${EASINGS[m.easing]};`,
    '--ui-motion-shift: 8px;',
  ];
}

/** Deterministic CSS: light by default, dark via prefers-color-scheme, and `data-ui-theme` on <html> forces either. */
export function emitDnaCss(dna: Dna): string {
  const verdict = validateDna(dna);
  if (!verdict.ok) throw new DnaError(dna.id, verdict.findings);
  const light = modeDecls(dna.colors.light, dna.chart.light);
  const dark = modeDecls(dna.colors.dark, dna.chart.dark);
  const block = (selector: string, decls: readonly string[], indent = ''): string[] => [
    `${indent}${selector} {`, ...decls.map((d) => `${indent}  ${d}`), `${indent}}`,
  ];
  const reduced = dna.motion.reduced === 'instant'
    ? ['--ui-motion-fast: 0ms;', '--ui-motion-base: 0ms;', '--ui-motion-slow: 0ms;', '--ui-motion-shift: 0px;']
    : ['--ui-motion-shift: 0px;'];
  return [
    `/* Design DNA "${dna.id}" (surface: ${dna.surface}). Generated; edit the DNA, not this file. */`,
    ...block(':root', ['color-scheme: light dark;', ...staticDecls(dna), ...light]),
    '@media (prefers-color-scheme: dark) {',
    ...block(':root:not([data-ui-theme="light"])', dark, '  '),
    '}',
    ...block(':root[data-ui-theme="dark"]', ['color-scheme: dark;', ...dark]),
    ...block(':root[data-ui-theme="light"]', ['color-scheme: light;', ...light]),
    '@media (prefers-reduced-motion: reduce) {',
    ...block(':root', reduced, '  '),
    '}',
    '',
  ].join('\n');
}

const k = (l: number, c: number, h: number): Oklch => ({ l, c, h });

/** Dense operator surface: system fonts, 6px radius. */
export const OPS_DNA: Dna = {
  id: 'ops',
  surface: 'ops',
  colors: {
    light: {
      bg: k(0.985, 0.003, 95), surface: k(1, 0, 0), fg: k(0.2, 0.02, 260), muted: k(0.45, 0.02, 260), accent: k(0.5, 0.19, 262),
      onAccent: k(0.99, 0, 0), border: k(0.6, 0.01, 260), ring: k(0.5, 0.19, 262), danger: k(0.5, 0.19, 27), onDanger: k(0.99, 0, 0),
    },
    dark: {
      bg: k(0.16, 0.01, 260), surface: k(0.2, 0.012, 260), fg: k(0.95, 0.005, 260), muted: k(0.72, 0.02, 260), accent: k(0.7, 0.15, 262),
      onAccent: k(0.15, 0.02, 262), border: k(0.55, 0.015, 260), ring: k(0.72, 0.14, 262), danger: k(0.72, 0.17, 25), onDanger: k(0.15, 0.02, 25),
    },
  },
  chart: {
    light: [k(0.5, 0.19, 262), k(0.58, 0.13, 55), k(0.5, 0.11, 155), k(0.5, 0.19, 335), k(0.52, 0.08, 205), k(0.5, 0.17, 27)],
    dark: [k(0.72, 0.14, 262), k(0.78, 0.15, 65), k(0.75, 0.15, 155), k(0.74, 0.16, 335), k(0.78, 0.1, 205), k(0.72, 0.17, 25)],
  },
  typography: { sans: 'system-sans', display: 'system-sans', mono: 'system-mono', baseRem: 1, ratio: 1.2 },
  motion: { fastMs: 120, baseMs: 200, slowMs: 360, easing: 'standard', reduced: 'instant' },
};
