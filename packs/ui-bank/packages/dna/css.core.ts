// Deterministic CSS from a compiled DesignDna: custom properties, a reset, layout primitives and shared controls.
// Components read only var(--ui-*) tokens, so one stylesheet serves every brand.
import { COLOR_TOKENS } from "./brand.core.ts";
import type { DesignDna } from "./brand.core.ts";

/** The `:root` block of custom properties, one per line, in a fixed order. */
export function emitTokens(dna: DesignDna): string {
  const lines: string[] = [];
  for (const t of COLOR_TOKENS) lines.push(`--ui-${t}: ${dna.colors[t]};`);
  lines.push(
    `--ui-font-display: ${dna.fonts.display};`,
    `--ui-font-body: ${dna.fonts.body};`,
    `--ui-font-mono: ${dna.fonts.mono};`,
    `--ui-display-weight: ${dna.fonts.displayWeight};`,
    `--ui-tracking: ${dna.fonts.tracking};`,
    `--ui-label-case: ${dna.fonts.labelCase};`,
  );
  for (const [i, size] of dna.type.entries()) lines.push(`--ui-step-${i - 1 < 0 ? "n1" : i - 1}: ${size};`);
  for (const [i, size] of dna.space.entries()) lines.push(`--ui-space-${i + 1}: ${size};`);
  lines.push(
    `--ui-control: ${dna.control};`,
    `--ui-row: ${dna.rowHeight};`,
    `--ui-gutter: ${dna.gutter};`,
    `--ui-radius-control: ${dna.radius.control};`,
    `--ui-radius-card: ${dna.radius.card};`,
    `--ui-radius-inner: ${dna.radius.inner};`,
    `--ui-radius-chip: ${dna.radius.chip};`,
    `--ui-border-width: ${dna.borderWidth};`,
    `--ui-card-border: ${dna.cardBorder === "none" ? "0px solid transparent" : `${dna.borderWidth} solid var(--ui-${dna.cardBorder})`};`,
    `--ui-shadow-card: ${dna.shadow.card};`,
    "--ui-shadow-dock: 0 10px 30px rgb(0 0 0 / 0.18);",
    `--ui-shadow-overlay: ${dna.shadow.overlay};`,
    `--ui-duration: ${dna.motion.duration};`,
    `--ui-micro-hover: ${dna.motion.microHover};`,
    `--ui-tactile-press: ${dna.motion.tactilePress};`,
    `--ui-popover-enter: ${dna.motion.popoverEnter};`,
    `--ui-frequent-action: ${dna.motion.frequentAction};`,
    `--ui-easing: ${dna.motion.easing};`,
  );
  return `:root {\n  color-scheme: ${dna.polarity};\n${lines.map((l) => `  ${l}`).join("\n")}\n}\n`;
}

const BASE = `*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
body { margin: 0; min-height: 100vh; background: var(--ui-canvas); color: var(--ui-ink); font-family: var(--ui-font-body); font-size: var(--ui-step-0); \
line-height: 1.5; text-wrap: pretty; }
h1, h2, h3, h4, p, figure, dl, dd { margin: 0; }
h1, h2, h3, h4 { text-wrap: balance; }
h1, h2, h3 { font-family: var(--ui-font-display); font-weight: var(--ui-display-weight); letter-spacing: var(--ui-tracking); line-height: 1.15; \
overflow-wrap: anywhere; }
h1 { font-size: var(--ui-step-2); } h2 { font-size: var(--ui-step-1); } h3 { font-size: var(--ui-step-0); }
button, input, select, textarea { font: inherit; color: inherit; }
a { color: var(--ui-accent); }
::placeholder { color: var(--ui-muted); opacity: 1; }
:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: 2px; }
[hidden] { display: none !important; }
.ui-sr { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
.ui-skip { position: absolute; left: var(--ui-space-2); top: -100px; background: var(--ui-fill); color: var(--ui-on-fill); padding: var(--ui-space-2) \
var(--ui-space-3); border-radius: var(--ui-radius-control); z-index: 100; }
.ui-skip:focus { top: var(--ui-space-2); }
.ui-shell { display: grid; grid-template-columns: 232px minmax(0, 1fr); min-height: 100vh; }
.ui-rail { position: sticky; top: 0; align-self: start; display: flex; flex-direction: column; gap: var(--ui-space-4); height: 100dvh; overflow-y: auto; \
padding: var(--ui-space-4) var(--ui-space-3); background: var(--ui-surface); border-right: 1px solid var(--ui-line); }
.ui-app { display: flex; align-items: center; gap: var(--ui-space-2); min-height: 32px; padding: 0 var(--ui-space-2); font-weight: 600; }
.ui-app-mark { display: grid; place-items: center; width: 24px; height: 24px; border-radius: min(var(--ui-radius-control), 8px); background: \
var(--ui-fill); color: var(--ui-on-fill); font-size: var(--ui-step-n1); font-weight: 700; }
.ui-nav { display: grid; gap: 2px; }
.ui-nav a { display: flex; align-items: center; gap: var(--ui-space-2); min-height: 34px; padding: 0 var(--ui-space-2); border-radius: \
min(var(--ui-radius-control), 10px); color: var(--ui-muted); text-decoration: none; transition: background-color var(--ui-micro-hover); }
.ui-nav a:hover { background: var(--ui-raised); color: var(--ui-ink); }
.ui-nav a[aria-current="page"] { background: var(--ui-raised); color: var(--ui-ink); font-weight: 500; box-shadow: inset 0 0 0 1px var(--ui-line); }
.ui-i { flex: none; width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
.ui-page { display: flex; flex-direction: column; min-width: 0; min-height: 100vh; }
.ui-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--ui-space-2) var(--ui-space-4); min-height: 56px;\
 padding: var(--ui-space-2) var(--ui-gutter); border-bottom: 1px solid var(--ui-line); }
.ui-main { width: 100%; max-width: 1440px; padding: var(--ui-gutter); display: grid; gap: var(--ui-gutter); align-content: start; flex: 1; }
.ui-main:focus { outline: none; }
.ui-main > * { min-width: 0; }
/* The page already carries the title and the ground, so a lone screen sits straight on it. */
.ui-page .ui-main .ui-layout > .ui-card { background: transparent; border: 0; box-shadow: none; border-radius: 0; padding: 0; }
.ui-page .ui-layout > .ui-card > h2, .ui-page .ui-layout > .ui-card > .ui-toolbar > h2 { position: absolute; width: 1px; height: 1px; overflow: hidden; \
clip: rect(0 0 0 0); }
.ui-page .ui-layout > .ui-card > h2 + * { margin-top: 0; }
.ui-footer { padding: var(--ui-space-3) var(--ui-gutter); color: var(--ui-muted); font-size: var(--ui-step-n1); border-top: 1px solid var(--ui-line); }
.ui-card { background: var(--ui-surface); border: var(--ui-card-border); border-radius: var(--ui-radius-card); box-shadow: var(--ui-shadow-card); \
padding: var(--ui-space-4); }
/* One edge round the work: rows, a chart or a form sit in it and nothing inside is boxed again. */
.ui-frame { overflow: hidden; background: var(--ui-surface); border: 1px solid var(--ui-line); border-radius: var(--ui-radius-card); }
.ui-tile { display: grid; place-items: center; flex: none; width: 32px; height: 32px; border-radius: min(var(--ui-radius-control), 10px); background: \
color-mix(in oklab, var(--ui-accent) 10%, var(--ui-raised)); color: var(--ui-ink); font-size: var(--ui-step-n1); font-weight: 600; letter-spacing: 0; }
.ui-toolbar { display: flex; flex-wrap: wrap; gap: var(--ui-space-2); align-items: center; justify-content: space-between; }
.ui-row { display: flex; flex-wrap: wrap; gap: var(--ui-space-2); align-items: center; }
.ui-toolbar > .ui-row { flex: 1 1 auto; }
.ui-push { margin-left: auto; }
.ui-band { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--ui-space-2) var(--ui-space-4); margin-bottom: \
var(--ui-space-2); }
.ui-btn { display: inline-flex; align-items: center; justify-content: center; gap: var(--ui-space-1); min-height: var(--ui-control); padding: 0 \
var(--ui-space-3); border-radius: var(--ui-radius-control); border: 1px solid var(--ui-line); background: var(--ui-surface); color: var(--ui-ink); \
cursor: pointer; font-weight: 500; white-space: nowrap; transition: transform var(--ui-duration) var(--ui-easing), background-color var(--ui-micro-hover); }
.ui-btn:hover { background: var(--ui-raised); }
.ui-btn:active { transform: scale(0.975); transition: transform var(--ui-tactile-press); }
.ui-btn[disabled], .ui-btn[aria-disabled="true"] { cursor: not-allowed; opacity: 0.55; }
.ui-btn--primary { padding: 0 var(--ui-space-4); background: var(--ui-fill); color: var(--ui-on-fill); border-color: var(--ui-fill); }
.ui-btn--primary:hover { background: var(--ui-fill); filter: brightness(1.08); }
.ui-btn--danger { color: var(--ui-negative); }
.ui-input, .ui-select, .ui-textarea { width: 100%; min-height: var(--ui-control); padding: 0 var(--ui-space-3); border-radius: var(--ui-radius-control); \
border: 1px solid var(--ui-line-strong); background: var(--ui-surface); color: var(--ui-ink); }
.ui-textarea { padding: var(--ui-space-2) var(--ui-space-3); min-height: calc(var(--ui-control) * 2); border-radius: min(var(--ui-radius-control), 16px); }
.ui-input[aria-invalid="true"], .ui-select[aria-invalid="true"], .ui-textarea[aria-invalid="true"] { border-color: var(--ui-negative); }
.ui-label { display: grid; gap: var(--ui-space-1); font-weight: 500; }
.ui-hint { color: var(--ui-muted); font-size: var(--ui-step-n1); }
.ui-error { color: var(--ui-negative); font-size: var(--ui-step-n1); font-weight: 600; }
.ui-pill { display: inline-flex; align-items: center; gap: var(--ui-space-1); min-height: var(--ui-control); padding: 0 var(--ui-space-3); border-radius: \
var(--ui-radius-control); border: 1px solid var(--ui-line); background: transparent; color: var(--ui-muted); cursor: pointer; font-weight: 500; \
transition: background-color var(--ui-micro-hover); }
.ui-pill:hover { background: var(--ui-raised); color: var(--ui-ink); }
.ui-seg { display: inline-flex; padding: 2px; border-radius: var(--ui-radius-control); background: var(--ui-raised); }
.ui-seg .ui-pill { min-height: calc(var(--ui-control) - 6px); border-color: transparent; }
.ui-seg .ui-pill[aria-pressed="true"] { background: var(--ui-canvas); border-color: var(--ui-line); }
.ui-pill[aria-pressed="true"] { background: var(--ui-raised); color: var(--ui-ink); border-color: var(--ui-line-strong); }
.ui-filter { display: inline-flex; align-items: center; gap: var(--ui-space-1); min-height: var(--ui-control); padding-left: var(--ui-space-3); border: \
1px solid var(--ui-line); border-radius: var(--ui-radius-control); color: var(--ui-muted); }
.ui-filter .ui-select { width: auto; min-height: 0; height: calc(var(--ui-control) - 2px); padding: 0 var(--ui-space-2) 0 0; border: 0; background: \
transparent; font-weight: 500; }
.ui-chip { display: inline-flex; align-items: center; gap: 6px; padding: 1px var(--ui-space-2); border-radius: var(--ui-radius-chip); background: \
var(--ui-raised); color: var(--ui-muted); font-size: var(--ui-step-n1); font-weight: 500; line-height: 20px; white-space: nowrap; }
.ui-chip::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.ui-chip--plain::before { content: none; }
.ui-chip--positive { background: var(--ui-positive-soft); color: var(--ui-positive); } .ui-chip--caution { background: var(--ui-caution-soft); color: \
var(--ui-caution); } .ui-chip--negative { background: var(--ui-negative-soft); color: var(--ui-negative); }
.ui-tone-positive { color: var(--ui-positive); } .ui-tone-negative { color: var(--ui-negative); } .ui-tone-caution { color: var(--ui-caution); } \
.ui-tone-accent { color: var(--ui-accent); } .ui-tone-muted { color: var(--ui-muted); }
.ui-money, .ui-kpi-value, .ui-num, .ui-cell-num, [data-minor], [data-numeric] { font-variant-numeric: tabular-nums; }
.ui-num { white-space: nowrap; }
.ui-table-wrap { overflow-x: auto; margin-top: var(--ui-space-3); }
.ui-table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: var(--ui-step-0); }
.ui-table td { height: var(--ui-row); max-width: 320px; padding: 0 var(--ui-space-3); border-bottom: 1px solid var(--ui-line); white-space: nowrap; \
overflow: hidden; text-overflow: ellipsis; }
.ui-table tbody tr:last-child td { border-bottom: 0; }
.ui-table td:first-child { font-weight: 500; }
.ui-frame .ui-table-wrap { margin-top: 0; }
.ui-frame .ui-table th { background: var(--ui-surface); }
.ui-frame .ui-table :is(th, td):first-child { padding-left: var(--ui-space-4); }
.ui-frame .ui-table :is(th, td):last-child { padding-right: var(--ui-space-4); }
.ui-table td.ui-cell-num { text-align: right; }
.ui-table tbody tr:hover td { background: var(--ui-raised); }
.ui-table th { background: var(--ui-canvas); color: var(--ui-muted); text-align: left; font-size: var(--ui-step-n1); font-weight: 500; height: \
var(--ui-control); padding: 0 var(--ui-space-3); border-bottom: 1px solid var(--ui-line); white-space: nowrap; }
.ui-table th.ui-cell-num { text-align: right; }
.ui-state { padding: var(--ui-space-6) var(--ui-space-4); text-align: center; color: var(--ui-muted); }
.ui-live:empty { display: none; }
.ui-live { color: var(--ui-muted); font-size: var(--ui-step-n1); }
.ui-slot { border: 1px dashed var(--ui-line-strong); border-radius: var(--ui-radius-card); padding: var(--ui-space-3); color: var(--ui-muted); font-size: \
var(--ui-step-n1); }
@media (max-width: 900px) {
  .ui-shell { grid-template-columns: minmax(0, 1fr); align-content: start; }
  .ui-rail { position: static; height: auto; gap: var(--ui-space-2); padding: var(--ui-space-3) var(--ui-gutter) var(--ui-space-2); border-right: 0; \
border-bottom: 1px solid var(--ui-line); }
  .ui-app { padding: 0; }
  .ui-nav { display: flex; flex-wrap: wrap; gap: var(--ui-space-1); margin: 0 calc(-1 * var(--ui-space-2)); }
  .ui-page { min-height: 0; }
}
@media (max-width: 640px) {
  :root { --ui-control: 44px; --ui-gutter: 16px; }
  .ui-nav a { min-height: 44px; }
  .ui-bar { border-bottom: 0; padding-bottom: 0; }
  .ui-input, .ui-select, .ui-textarea { font-size: 16px; }
  .ui-filter, .ui-toolbar .ui-push { flex: 1 1 auto; margin-left: 0; }
  .ui-filter .ui-select { flex: 1; }
  .ui-seg .ui-pill { min-height: 40px; }
  h1 { font-size: min(var(--ui-step-3), 10vw); }
}
@media (prefers-reduced-motion: reduce) {
  :root { --ui-duration: 0ms; --ui-micro-hover: 0ms; --ui-tactile-press: 0ms; --ui-popover-enter: 0ms; }
  .ui-btn:active { transform: none; }
  *, *::before, *::after { transition-duration: 0ms !important; animation-duration: 0ms !important; }
}
`;

/** Tokens + reset + layout + shared controls. Byte-identical for the same DNA. */
export function emitCss(dna: DesignDna): string {
  return `/* siso-ui-bank DNA: ${dna.id} (${dna.polarity}) */\n${emitTokens(dna)}${
    dna.polarity === "dark" ? "body { -webkit-font-smoothing: antialiased; }\n" : ""}${BASE}`;
}
