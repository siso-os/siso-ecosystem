// HTML emitter: one complete, static preview page per screen, script-free unless asked to be live — DNA CSS, organ CSS, semantic
// landmarks and the organ markup. It is the crucible fixture and Genome v0 preview, never a product runtime.
import { escapeHtml, titleCase } from "../contract/index.ts";
import type { Capability } from "../contract/index.ts";
import { emitCss } from "../dna/core/dna.api.ts";
import type { DesignDna } from "../dna/index.ts";
import type { OrganId } from "../organs/index.ts";
import { screenIcon } from "./icons.core.ts";
import { LIVE_CSS, LIVE_JS } from "./live.core.ts";
import type { Edg } from "./schema.core.ts";
import { shellCss } from "./shell.core.ts";
import type { ShellId } from "./shell.core.ts";
import { organInput, validateScreen } from "./validate.core.ts";
import type { Dataset, ResolvedScreen } from "./validate.core.ts";

export interface NavLink {
  readonly id: string;
  readonly title: string;
  readonly href: string;
  /** The kind of screen, for its menu icon. */
  readonly organ?: OrganId;
}

export interface HtmlOptions {
  /** Preview data, already validated by parseDataset. */
  readonly data?: Dataset;
  /** Optional preview states, also accepted directly from a Crucible fixture. */
  readonly loading?: boolean;
  readonly error?: string | null;
  /** Capabilities the viewer holds. Defaults to every capability the EDG declares (full preview). */
  readonly grants?: readonly Capability[];
  readonly nav?: readonly NavLink[];
  readonly appTitle?: string;
  /** Where the menu is. A sidebar when not given. */
  readonly shell?: ShellId;
  /** Adds the small script that makes filters, tabs, forms and decisions answer. The crucible judges pages without it. */
  readonly live?: boolean;
}

function slots(screen: ResolvedScreen, region: "header" | "aside" | "footer"): string {
  return screen.spec.escapeSlots
    .filter((s) => s.region === region)
    .map((s) => `<div class="ui-slot" data-preview-slot="${escapeHtml(s.id)}" data-component="${escapeHtml(s.component)}" data-testid="slot-${
      escapeHtml(s.id)}">Custom slot preview <strong>${escapeHtml(s.component)}</strong>${s.note === "" ? "" : ` — ${escapeHtml(s.note)}`}</div>`)
    .join("");
}

/** Compiles a raw screen spec into a full HTML document. Validation failures throw ScreenSpecError. */
export function compileScreenToHtml(rawSpec: unknown, edg: Edg, dna: DesignDna, opts: HtmlOptions = {}): string {
  const screen = validateScreen(rawSpec, edg);
  const grants = new Set<Capability>(opts.grants ?? edg.capabilities);
  const body = opts.error
    ? `<p class="ui-state ui-tone-negative" role="alert" data-state="error">${escapeHtml(opts.error)}</p>`
    : opts.loading
      ? '<p class="ui-state" role="status" aria-busy="true" data-state="loading">Loading…</p>'
      : screen.organ.render(organInput(screen, opts.data ?? {}, grants));
  const id = screen.spec.id;
  const appTitle = opts.appTitle ?? titleCase(edg.name);
  const nav = (opts.nav ?? []).length === 0
    ? ""
    : `<nav class="ui-nav" aria-label="Screens">${(opts.nav ?? []).map((n) =>
      `<a href="${escapeHtml(
        n.href)}"${n.id === id ? ` aria-current="page"` : ""}>${n.organ === undefined ? "" : screenIcon(n.organ)}<span>${escapeHtml(n.title)}</span></" +
          "a>`).join("")}</nav>`;
  const shell = opts.shell ?? "sidebar";
  const aside = slots(screen, "aside"), footer = slots(screen, "footer");
  return `<!doctype html>
<html lang="en" data-dna="${escapeHtml(dna.id)}" data-polarity="${dna.polarity}" data-shell="${shell}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="siso-ui-bank compiler">
<meta name="color-scheme" content="${dna.polarity}">
<title>${escapeHtml(screen.spec.title)} · ${escapeHtml(appTitle)}</title>
<style>
${emitCss(dna)}${screen.organ.css}${opts.live === true ? LIVE_CSS : ""}${shellCss(opts.live === true ? "all" : shell)}.ui-layout { display: grid; \
grid-template-columns: minmax(0, 1fr); gap: var(--ui-gutter); }
.ui-layout--aside { display: flex; flex-wrap: wrap; align-items: flex-start; }
.ui-layout--aside > :first-child { flex: 999 1 0; }
.ui-layout--aside > aside { flex: 1 1 240px; }
@media (max-width: 900px) { .ui-layout--aside { display: grid; grid-template-columns: minmax(0, 1fr); } }
</style>
</head>
<body>
<a class="ui-skip" href="#main">Skip to content</a>
<div class="ui-shell">
<header class="ui-rail" role="banner">
<div class="ui-app"><span class="ui-app-mark" aria-hidden="true">${escapeHtml(appTitle.slice(0, 1).toUpperCase())}</span><span>\
${escapeHtml(appTitle)}</span></div>
${nav}
</header>
<div class="ui-page">
<div class="ui-bar"><h1>${escapeHtml(screen.spec.title)}</h1>${slots(screen, "header")}</div>
<main id="main" class="ui-main" tabindex="-1" data-screen="${escapeHtml(id)}" data-organ-root="${escapeHtml(screen.organ.id)}" \
data-capability="${escapeHtml(screen.capability)}" data-testid="screen-${escapeHtml(id)}">
<div class="ui-layout${aside === "" ? "" : " ui-layout--aside"}">
${body}
${aside === "" ? "" : `<aside aria-label="Notes">${aside}</aside>`}
</div>
</main>
${footer === "" ? "" : `<footer class="ui-footer" role="contentinfo">${footer}</footer>`}
</div>
</div>
${opts.live === true ? `<script>${LIVE_JS}</script>\n` : ""}</body>
</html>
`;
}
