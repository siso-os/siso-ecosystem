/**
 * The crucible's pure half: viewports, the in-page measurement script, the accessibility-tree
 * reading, the pass/fail judgement and the sealed receipt. No browser, no files, no clock here;
 * bin/run-crucible.ts does the I/O and feeds results back through these functions.
 */
import { canonicalJson, isRecord, sealOf, verifySeal, withoutSeal } from "../shared/core/shared.api.ts";
import { apcaRgb } from "../dna/core/dna.api.ts";
import { verticalRails, inkBalance, lintMicrocopy } from "./craft.core.ts";
import type { CraftMetrics, CraftEvidence } from "./craft.core.ts";
import type { Seal } from "../shared/index.ts";

export type ViewportName = "390" | "768" | "1440" | "1280";
export type Viewport = { name: ViewportName; width: number; height: number; mobile: boolean };
export const VIEWPORTS: readonly Viewport[] = [
  { name: "390", width: 390, height: 844, mobile: true },
  { name: "768", width: 768, height: 1024, mobile: true },
  { name: "1440", width: 1440, height: 900, mobile: false },
];

export type Theme = "light" | "dark";
export const THEMES: readonly Theme[] = ["light", "dark"];
export const isTheme = (value: unknown): value is Theme => value === "light" || value === "dark";

/** `uicritFailures` and `saliencyFailures` are advisory: recorded in the receipt, never part of `judge`. */
export type PageMetrics = Partial<CraftMetrics> & {
  uicritFailures?: number;
  saliencyFailures?: number;
  brokenImages?: number;
  consoleErrors: number;
  pageErrors: number;
  horizontalOverflowPx: number;
  clippedInteractiveCount: number;
  ariaMissingLabels: number;
  contrastFailures: number;
  interactiveCount: number;
  keyboardReachableCount: number;
  renderMs: number | null;
};
/** The evidence behind each count: first few offending messages / element descriptions. */
export type PageEvidence = Partial<CraftEvidence> & { uicrit?: string[]; saliency?: string[]; brokenImages?: string[]; consoleErrors: string[];
  pageErrors: string[]; clipped: string[]; ariaMissing: string[]; contrast: string[]; loadError: string | null };
export type PageRun = { page: string; viewport: Viewport["name"]; theme?: Theme; metrics: PageMetrics; evidence: PageEvidence; screenshot: { file: string;
  sha256: string; bytes: number } | null };
export type JudgedRun = PageRun & { pass: boolean; failures: string[] };

const EVIDENCE_CAP = 10;
export const cap = (items: readonly string[]): string[] => items.slice(0, EVIDENCE_CAP).map((s) => s.slice(0, 240));

type Rgba = readonly [number, number, number, number];

/** CSS RGB channels are 0..255 and alpha is 0..1. These functions also run inside Chrome. */
export function parseColor(text: string): Rgba | null {
  const channels = /rgba?\(([^)]+)\)/.exec(text)?.[1];
  if (!channels) return null;
  const [r, g, b, alpha] = channels.split(/[\s,/]+/).filter(Boolean).map(Number);
  if (r === undefined || g === undefined || b === undefined || ![r, g, b].every(Number.isFinite)) return null;
  return [r, g, b, alpha !== undefined && Number.isFinite(alpha) ? alpha : 1];
}

function over(top: Rgba, bottom: Rgba): Rgba {
  const a = top[3] + bottom[3] * (1 - top[3]);
  if (a === 0) return [0, 0, 0, 0];
  const mix = (i: 0 | 1 | 2) => (top[i] * top[3] + bottom[i] * bottom[3] * (1 - top[3])) / a;
  return [mix(0), mix(1), mix(2), a];
}

function luminance(c: Rgba): number {
  const ch = (v: number) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
  return 0.2126 * ch(c[0]) + 0.7152 * ch(c[1]) + 0.0722 * ch(c[2]);
}

export function contrastRatio(fg: Rgba, bg: Rgba): number {
  const a = luminance(fg), b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

export const CONTRAST_JS = [parseColor, over, luminance, contrastRatio].map((fn) => fn.toString()).join("\n");

export const INTERACTIVE_SELECTOR = [
  "a[href]", "button", 'input:not([type="hidden"])', "select", "textarea", "summary",
  '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="tab"]', '[role="menuitem"]', '[role="switch"]',
  '[tabindex]:not([tabindex="-1"])', '[contenteditable="true"]',
].join(",");

/**
 * The in-page measurement. Marks every visible interactive element with data-crucible-i so the Tab
 * walk can identify what got focus. Overflow and clipping are measured against the configured
 * viewport width as well as innerWidth, because a mobile page that is zoomed out to fit overflowing
 * content reports a wider innerWidth and would otherwise hide its own overflow.
 */
export function measureExpression(viewportWidth: number): string {
  return `(async () => {
${CONTRAST_JS}
  const apcaRgb = ${apcaRgb.toString()};
  const verticalRails = ${verticalRails.toString()};
  const inkBalance = ${inkBalance.toString()};
  const lintMicrocopy = ${lintMicrocopy.toString()};
  const vw = Math.min(window.innerWidth, ${Math.floor(viewportWidth)});
  const doc = document.documentElement;
  const visible = (el) => (typeof el.checkVisibility === "function" ? el.checkVisibility({ checkVisibilityCSS: true }) : el.getClientRects().length > 0);
  const describe = (el) => {
    const cls = (el.getAttribute("class") || "").trim().split(/\\s+/).filter(Boolean).slice(0, 2).join(".");
    const text = (el.textContent || "").trim().slice(0, 24);
    return el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (cls ? "." + cls : "") + (text ? ' "' + text + '"' : "");
  };
  const interactive = [...document.querySelectorAll(${JSON.stringify(INTERACTIVE_SELECTOR)})].filter(visible);
  const clipped = [];
  interactive.forEach((el, i) => {
    el.setAttribute("data-crucible-i", String(i));
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) clipped.push(describe(el) + " zero-size " + Math.round(r.width) + "x" + Math.round(r.height));
    else if (r.right > vw + 0.5 || r.left < -0.5) clipped.push(describe(el) + " outside x " + Math.round(r.left) + ".." + Math.round(r.right) + " of " \
+ vw);
    else if ((el.tagName === "BUTTON" || el.getAttribute("role") === "button") && (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > \
el.clientHeight + 1)) clipped.push(describe(el) + " label clipped " + el.scrollWidth + "x" + el.scrollHeight + " in " + el.clientWidth + "x" + \
el.clientHeight);
    else {
      // Clipped by an ancestor: outside a horizontal overflow box (hidden/auto/scroll/clip), or focusable inside a
      // visually-hidden (<= 1px) container, where a keyboard user would land on a control nobody can see.
      for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
        const cs = getComputedStyle(a);
        if (cs.overflowX === "visible") continue;
        const ar = a.getBoundingClientRect();
        if (ar.width <= 1 || ar.height <= 1) { clipped.push(describe(el) + " inside visually-hidden " + describe(a)); break; }
        if (r.right > ar.right + 0.5 || r.left < ar.left - 0.5) { clipped.push(describe(el) + " clipped by " + describe(a) + " x " + Math.round(r.left) + \
".." + Math.round(r.right) + " of " + Math.round(ar.left) + ".." + Math.round(ar.right)); break; }
      }
    }
  });
  const contrast = [], apca = [], tabular = [], copy = [], edges = [];
  const boxes = interactive.map((el) => el.getBoundingClientRect());
  const range = document.createRange();
  const all = document.body ? [...document.body.querySelectorAll("*")].slice(0, 3000) : [];
  for (const el of all) {
    const ownText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim() !== "");
    if (!visible(el)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.bottom > 0 && rect.top < window.innerHeight && rect.width > 0 && rect.left >= 0 && rect.left < vw &&
        el.matches("main,header,footer,section,article,aside,form,nav,h1,h2,h3,table,fieldset,[data-rail],[role=region],.card,.panel,.ui-card,.ui-kpi,\
body > div")) edges.push(rect.left);
    const primary = el.matches(".ui-btn--primary, [data-primary], button[type=submit], button.primary");
    if (primary || ownText) {
      const label = primary ? el.innerText : [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(" ");
      for (const issue of lintMicrocopy(label || "", primary)) copy.push(describe(el) + " " + issue);
    }
    if (!ownText) continue;
    if (rect.width < 1 || rect.height < 1) continue;
    const style = getComputedStyle(el);
    for (const node of el.childNodes) {
      if (node.nodeType !== 3 || !node.textContent.trim()) continue;
      range.selectNodeContents(node);
      boxes.push(...range.getClientRects());
    }
    const label = el.textContent.trim();
    const numeric = el.closest(".ui-num,.ui-kpi-value,[data-minor],[data-numeric],.money,.numeric") ||
      (el.closest("td, dd, [role=cell], [role=gridcell]") && /^(?:[A-Z]{3}\\s*)?[-+−(\\s$£€₫¥]*\\d[\\d.,\\s]*(?:%|[A-Z]{3}|[$£€₫¥]|min)?\\)?$/.test(label));
    if (numeric && /\\d/.test(label) && !style.fontVariantNumeric.includes("tabular-nums")) tabular.push(describe(el));
    const layers = [];
    for (let n = el; n; n = n.parentElement) {
      const c = parseColor(getComputedStyle(n).backgroundColor);
      if (c && c[3] > 0) { layers.push(c); if (c[3] >= 1) break; }
    }
    let bg = [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i -= 1) bg = over(layers[i], bg);
    const raw = parseColor(style.color);
    if (!raw) continue;
    const fg = over(raw, bg);
    const size = parseFloat(style.fontSize);
    const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
    const ratio = contrastRatio(fg, bg);
    const need = large ? 3 : 4.5;
    const lc = apcaRgb(fg, bg), target = large ? 60 : 75;
    if (Math.abs(lc) < target) apca.push(describe(el) + " Lc " + lc + " (target " + target + ")");
    if (ratio + 1e-9 < need) contrast.push(describe(el) + " " + ratio.toFixed(2) + ":1 < " + need + ":1");
  }
  const brokenImageItems = [];
  for (const img of document.querySelectorAll("img")) {
    if (getComputedStyle(img).display === "none") continue;
    const src = (img.currentSrc || img.getAttribute("src") || "").slice(0, 120);
    const lazyOffscreen = img.loading === "lazy" && !img.complete && img.getBoundingClientRect().top > window.innerHeight;
    if (lazyOffscreen) continue;
    if (img.complete && img.naturalWidth === 0) {
      brokenImageItems.push(describe(img) + " naturalWidth=0" + (src ? " src=" + src : ""));
      continue;
    }
    if (typeof img.decode === "function") {
      try {
        await Promise.race([img.decode(), new Promise((_, rej) => setTimeout(() => rej(new Error("decode timeout")), 1500))]);
        if (img.naturalWidth === 0) brokenImageItems.push(describe(img) + " naturalWidth=0" + (src ? " src=" + src : ""));
      } catch {
        brokenImageItems.push(describe(img) + " decode failed" + (src ? " src=" + src : ""));
      }
    } else if (!img.complete || img.naturalWidth === 0) {
      brokenImageItems.push(describe(img) + " naturalWidth=0" + (src ? " src=" + src : ""));
    }
  }
  const paint = performance.getEntriesByType("paint").find((e) => e.name === "first-contentful-paint");
  const nav = performance.getEntriesByType("navigation")[0];
  return {
    scrollWidth: doc.scrollWidth,
    innerWidth: window.innerWidth,
    viewportWidth: ${Math.floor(viewportWidth)},
    interactiveCount: interactive.length,
    clipped,
    contrast,
    brokenImageItems,
    apca, tabular, copy,
    verticalRails: verticalRails(edges),
    ...inkBalance(boxes, vw, window.innerHeight),
    fcp: paint ? paint.startTime : null,
    load: nav && nav.loadEventEnd > 0 ? nav.loadEventEnd : null,
  };
})()`;
}

export type RawMeasure = CraftEvidence & CraftMetrics & {
  scrollWidth: number; innerWidth: number; viewportWidth: number; interactiveCount: number;
  clipped: string[]; contrast: string[]; brokenImageItems: string[]; brokenImages: number; fcp: number | null; load: number | null;
};

const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v: unknown): v is string => typeof v === "string") : []);

/** Narrows what came back from Runtime.evaluate; anything malformed is an error, not a pass. */
export function readMeasure(value: unknown): RawMeasure {
  if (!isRecord(value)) throw new Error("MEASURE_NOT_OBJECT");
  const scrollWidth = num(value["scrollWidth"]);
  const innerWidth = num(value["innerWidth"]);
  const viewportWidth = num(value["viewportWidth"]);
  const interactiveCount = num(value["interactiveCount"]);
  if (scrollWidth === null || innerWidth === null || viewportWidth === null || interactiveCount === null) throw new Error("MEASURE_MISSING_NUMBERS");
  const rails = num(value["verticalRails"]), ink = num(value["inkRatio"]), balance = num(value["quadrantBalance"]);
  const evidence = (key: string): string[] => {
    const raw = value[key];
    if (!Array.isArray(raw) || raw.some((s: unknown) => typeof s !== "string")) throw new Error("MEASURE_INVALID_" + key);
    return strings(raw);
  };
  if (rails === null || !Number.isSafeInteger(rails) || rails < 0 || ink === null || ink < 0 || ink > 1 || balance === null ||
    balance < 1) throw new Error("MEASURE_INVALID_GEOMETRY");
  const apca = evidence("apca"), tabular = evidence("tabular"), copy = evidence("copy");
  const rawBroken = value["brokenImageItems"] ?? value["brokenImages"];
  let brokenImageItems: string[] = [];
  if (rawBroken !== undefined) {
    if (!Array.isArray(rawBroken) || rawBroken.some((s: unknown) => typeof s !== "string")) throw new Error("MEASURE_INVALID_brokenImages");
    brokenImageItems = strings(rawBroken);
  }
  return { verticalRails: rails, inkRatio: ink, quadrantBalance: balance, apca, tabular, copy,
    apcaFailures: apca.length, tabularFailures: tabular.length, copyFailures: copy.length,
    brokenImageItems, brokenImages: brokenImageItems.length,
    scrollWidth, innerWidth, viewportWidth, interactiveCount, clipped: strings(value["clipped"]), contrast: strings(value["contrast"]),
      fcp: num(value["fcp"]), load: num(value["load"]) };
}

export const horizontalOverflow = (m: Pick<RawMeasure, "scrollWidth" | "innerWidth" | "viewportWidth">): number =>
  Math.max(m.scrollWidth - m.innerWidth, m.scrollWidth - m.viewportWidth);

const AX_CONTROL_TYPES = new Set(["button", "link", "textbox", "searchbox", "combobox", "listbox", "checkbox", "radio", "switch", "slider", "spinbutton",
  "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "option", "treeitem"]);

/** Reads Accessibility.getFullAXTree output: interactive, non-ignored nodes whose computed name is empty. */
export function missingAxLabels(tree: unknown): string[] {
  const nodes = isRecord(tree) && Array.isArray(tree["nodes"]) ? tree["nodes"] : [];
  const out: string[] = [];
  for (const node of nodes) {
    if (!isRecord(node) || node["ignored"] === true) continue;
    const controlType = isRecord(node["role"]) ? node["role"]["value"] : undefined;
    if (typeof controlType !== "string" || !AX_CONTROL_TYPES.has(controlType)) continue;
    const name = isRecord(node["name"]) ? node["name"]["value"] : undefined;
    if (typeof name === "string" && name.trim() !== "") continue;
    const idStr = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v) : "?");
    out.push(`${controlType} (axNode ${idStr(node["nodeId"])}, dom ${idStr(node["backendDOMNodeId"])})`);
  }
  return out;
}

/** Every rule the crucible enforces. A run passes only with zero failures. */
export function judge(run: PageRun): JudgedRun {
  const m = run.metrics;
  const e = run.evidence;
  const failures: string[] = [];
  const first = (items: readonly string[]): string => (items[0] ? ` (${items[0]})` : "");
  if (run.theme !== undefined && !isTheme(run.theme)) failures.push(`theme: invalid (${String(run.theme)})`);
  if (e.loadError) failures.push(`load: ${e.loadError}`);
  if (m.consoleErrors > 0) failures.push(`consoleErrors: ${m.consoleErrors}${first(e.consoleErrors)}`);
  if (m.pageErrors > 0) failures.push(`pageErrors: ${m.pageErrors}${first(e.pageErrors)}`);
  if (m.horizontalOverflowPx > 0) failures.push(`horizontalOverflowPx: ${m.horizontalOverflowPx}`);
  if (m.clippedInteractiveCount > 0) failures.push(`clippedInteractiveCount: ${m.clippedInteractiveCount}${first(e.clipped)}`);
  if (m.ariaMissingLabels > 0) failures.push(`ariaMissingLabels: ${m.ariaMissingLabels}${first(e.ariaMissing)}`);
  if (m.contrastFailures > 0) failures.push(`contrastFailures: ${m.contrastFailures}${first(e.contrast)}`);
  if ((m.brokenImages ?? 0) > 0) failures.push(`brokenImages: ${m.brokenImages}${first(e.brokenImages ?? [])}`);
  if (m.interactiveCount > 0 && m.keyboardReachableCount < 1) failures.push("keyboardReachableCount: 0 (Tab reaches no control)");
  if ((m.verticalRails ?? 0) > 8) failures.push(`verticalRails: ${m.verticalRails} > 8`);
  if (m.apcaFailures) failures.push(`apcaFailures: ${m.apcaFailures}${first(e.apca ?? [])}`);
  if (m.tabularFailures) failures.push(`tabularFailures: ${m.tabularFailures}${first(e.tabular ?? [])}`);
  if (m.copyFailures) failures.push(`copyFailures: ${m.copyFailures}${first(e.copy ?? [])}`);
  if (!run.screenshot) failures.push("screenshot: missing");
  return { ...run, pass: failures.length === 0, failures };
}

export const CRUCIBLE_SCHEMA = "siso.ui-bank.crucible/1" as const;
export type CrucibleReceipt = {
  schema: typeof CRUCIBLE_SCHEMA;
  generatedAt: string;
  browser: string;
  viewports: string[];
  themes: Theme[];
  pass: boolean;
  summary: { runs: number; passed: number; failed: number };
  runs: JudgedRun[];
  seal: Seal;
};

export function buildReceipt(
  runs: readonly JudgedRun[],
  browser: string,
  generatedAt: string,
  key?: string,
  opts?: { viewports?: readonly Viewport[]; themes?: readonly Theme[] },
): CrucibleReceipt {
  const themeOrder = (t: Theme | undefined): number => (t === "light" ? 0 : t === "dark" ? 1 : -1);
  const sorted = runs.toSorted((a, b) => (
    a.page !== b.page ? (a.page < b.page ? -1 : 1)
      : a.viewport !== b.viewport ? Number(a.viewport) - Number(b.viewport)
        : themeOrder(a.theme) - themeOrder(b.theme)
  ));
  const passed = sorted.filter((r) => r.pass).length;
  const seenThemes = [...new Set(sorted.map((r) => r.theme).filter((t): t is Theme => isTheme(t)))];
  const themes: Theme[] = opts?.themes ? [...opts.themes] : seenThemes.length > 0 ? THEMES.filter((t) => seenThemes.includes(t)) : [...THEMES];
  const viewports = (opts?.viewports ?? VIEWPORTS).map((v) => `${v.width}x${v.height}`);
  const body = {
    schema: CRUCIBLE_SCHEMA, generatedAt, browser, viewports, themes,
    pass: sorted.length > 0 && passed === sorted.length,
    summary: { runs: sorted.length, passed, failed: sorted.length - passed },
    runs: sorted,
  };
  // Round-trip through canonical JSON so the sealed bytes are exactly what lands on disk.
  const parsed: unknown = JSON.parse(canonicalJson(body));
  return { ...body, seal: sealOf(parsed, key) };
}

export function verifyReceipt(receipt: unknown, key?: string): boolean {
  if (!isRecord(receipt)) return false;
  const seal = receipt["seal"];
  if (!isRecord(seal) || (seal["alg"] !== "sha256" && seal["alg"] !== "hmac-sha256") || typeof seal["digest"] !== "string") return false;
  return verifySeal(withoutSeal(receipt), { alg: seal["alg"], digest: seal["digest"] }, key);
}

/** `pages/a/b.html` -> `pages__a__b`: a flat, filesystem-safe screenshot stem. */
export const pageStem = (relativePath: string): string => relativePath.replace(/\.html?$/i, "").replace(/[\\/]+/g, "__").replace(/[^A-Za-z0-9._-]/g, "_");
