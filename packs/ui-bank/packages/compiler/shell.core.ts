// The shell: where an app keeps its menu. Six of them, chosen with one word in brand.json: { "look": "stripe", "shell": "rail" }.
// The page is the same in each; a shell is only styles, held by data-shell on <html>. `sidebar` is what the base stylesheet
// draws, so it has none of its own. A live preview carries all six, so it can change shell while you watch.
import { DnaError } from "../dna/core/dna.api.ts";
import { isRecord } from "../contract/index.ts";

export const SHELL_IDS = ["sidebar", "inset", "rail", "topbar", "tabs", "dock"] as const;
export type ShellId = (typeof SHELL_IDS)[number];

const DESK = "@media (min-width: 901px)", SMALL = "@media (max-width: 900px)", PHONE = "@media (max-width: 640px)";
const css = (id: ShellId, rules: string): string => rules.trim().replaceAll("&", `[data-shell="${id}"]`) + "\n";
/** One column, the menu above the page and the page in the middle. */
const STACKED = "& .ui-shell { grid-template-columns: minmax(0, 1fr); align-content: start; }\n  & .ui-page { min-height: 0; }";
/** Only the screen you are on says its name; the others are an icon to look at and still a name to a screen reader. */
const ICONS = `& .ui-nav a:not([aria-current="page"]) { flex: 1 1 40px; justify-content: center; min-width: 40px; padding: 0; }
  & .ui-nav a:not([aria-current="page"]) > span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  & .ui-nav a[aria-current="page"] { flex: 0 1 auto; min-width: 0; padding: 0 var(--ui-space-3); }
  & .ui-nav a[aria-current="page"] > span { overflow: hidden; text-overflow: ellipsis; }
  & .ui-nav .ui-i { width: 20px; height: 20px; }`;

const CSS: Readonly<Record<ShellId, string>> = {
  sidebar: "",
  // the menu lies on the ground and the page is a sheet beside it
  inset: css("inset", `${DESK} {
  & body { background: var(--ui-surface); }
  & .ui-rail { background: transparent; border-right: 0; }
  & .ui-page { min-height: calc(100dvh - 2 * var(--ui-space-2)); margin: var(--ui-space-2) var(--ui-space-2) var(--ui-space-2) 0; overflow: clip; \
background: var(--ui-canvas); border: 1px solid var(--ui-line); border-radius: var(--ui-radius-card); }
}`),
  // an icon with its name under it, so the work gets the width
  rail: css("rail", `${DESK} {
  & .ui-shell { grid-template-columns: 104px minmax(0, 1fr); }
  & .ui-rail { align-items: center; padding: var(--ui-space-3) var(--ui-space-2); }
  & .ui-app { padding: 0; }
  & .ui-app > span:last-child { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  & .ui-app-mark { width: 36px; height: 36px; font-size: var(--ui-step-0); }
  & .ui-nav { width: 100%; grid-template-columns: minmax(0, 1fr); gap: var(--ui-space-1); }
  & .ui-nav a { flex-direction: column; justify-content: center; gap: 4px; min-height: 58px; padding: 6px 2px; overflow-wrap: anywhere; font-size: \
var(--ui-step-n1); line-height: 1.2; text-align: center; }
  & .ui-nav .ui-i { width: 20px; height: 20px; }
}
${SMALL} {
  & .ui-shell { padding-bottom: 72px; }
  & .ui-rail { border-bottom: 0; padding-bottom: 0; }
  & .ui-nav { position: fixed; inset: auto 0 0; z-index: 20; flex-wrap: nowrap; gap: 0; margin: 0; padding: 6px var(--ui-space-2); background: \
var(--ui-surface); border-top: 1px solid var(--ui-line); }
  & .ui-nav a { position: relative; min-height: 48px; white-space: nowrap; }
  ${ICONS}
  & .ui-toast { bottom: 80px; }
}`),
  // one bar across the top, and the page in the middle under it
  topbar: css("topbar", `${DESK} {
  ${STACKED}
  & .ui-rail { z-index: 10; flex-direction: row; align-items: center; gap: var(--ui-space-6); height: 60px; overflow: visible; padding: 0 \
max(var(--ui-gutter), calc((100% - 1200px) / 2 + var(--ui-gutter))); border-right: 0; border-bottom: 1px solid var(--ui-line); }
  & .ui-app { flex: none; padding: 0; }
  & .ui-nav { display: flex; min-width: 0; overflow-x: auto; scrollbar-width: none; }
  & .ui-nav a { flex: none; padding: 0 var(--ui-space-3); white-space: nowrap; }
  & .ui-nav .ui-i { display: none; }
  & .ui-bar { width: 100%; max-width: 1200px; margin: 0 auto; padding-top: var(--ui-space-6); border-bottom: 0; }
  & .ui-main { max-width: 1200px; margin: 0 auto; }
}`),
  // the name above, the screens as tabs under it
  tabs: css("tabs", `${STACKED}
& .ui-rail { z-index: 10; height: auto; gap: var(--ui-space-1); padding: var(--ui-space-3) var(--ui-gutter) 0; border-right: 0; border-bottom: 1px solid \
var(--ui-line); }
& .ui-app { padding: 0; }
& .ui-nav { display: flex; flex-wrap: nowrap; gap: var(--ui-space-4); min-width: 0; margin: 0; overflow-x: auto; scrollbar-width: none; }
& .ui-nav a { position: relative; flex: none; min-height: 44px; padding: 0 2px; border-radius: 0; white-space: nowrap; }
& .ui-nav a:hover { background: transparent; }
& .ui-nav a[aria-current="page"] { background: transparent; box-shadow: inset 0 -2px 0 var(--ui-ink); }
& .ui-bar { border-bottom: 0; padding-top: var(--ui-space-4); }
${PHONE} {
  & .ui-nav { gap: 0; }
  ${ICONS}
  & .ui-nav a[aria-current="page"] { padding: 0 var(--ui-space-2) 0 2px; }
}`),
  // the menu floats at the foot, where a thumb is, and the page has the whole width
  dock: css("dock", `${STACKED}
& .ui-shell { padding-bottom: 96px; }
& .ui-rail { position: static; height: auto; width: 100%; max-width: 1120px; margin: 0 auto; padding: var(--ui-space-4) var(--ui-gutter) 0; background: \
transparent; border: 0; }
& .ui-app { padding: 0; }
& .ui-nav { position: fixed; left: 50%; bottom: 16px; z-index: 20; display: flex; flex-wrap: nowrap; gap: 2px; width: max-content; max-width: calc(100vw \
- 24px); margin: 0; padding: 6px; transform: translateX(-50%); background: var(--ui-surface); border: 1px solid var(--ui-line); border-radius: \
calc(var(--ui-radius-control) + 6px); box-shadow: var(--ui-shadow-dock); }
& .ui-nav a { position: relative; min-height: 44px; padding: 0 var(--ui-space-3); border-radius: var(--ui-radius-control); white-space: nowrap; }
& .ui-bar { width: 100%; max-width: 1120px; margin: 0 auto; border-bottom: 0; }
& .ui-main { max-width: 1120px; margin: 0 auto; }
& .ui-toast { bottom: 88px; }
${SMALL} {
  & .ui-nav { width: min(calc(100vw - 24px), 460px); }
  ${ICONS}
}`),
};

/** The styles for one shell, or for all six when a page may change shell. */
export const shellCss = (id: ShellId | "all"): string => (id === "all" ? SHELL_IDS.map((s) => CSS[s]).join("") : CSS[id]);

const isShellId = (v: unknown): v is ShellId => SHELL_IDS.some((s) => s === v);

/** Takes the shell out of a brand.json, and gives back the brand without it. No shell written means a sidebar. */
export function takeShell(raw: unknown): { readonly shell: ShellId; readonly brand: unknown } {
  if (!isRecord(raw) || !("shell" in raw)) return { shell: "sidebar", brand: raw };
  const { shell, ...brand } = raw;
  if (!isShellId(shell)) throw new DnaError(`shell: ${JSON.stringify(shell)} is not one of ${SHELL_IDS.join(", ")}`);
  return { shell, brand };
}
