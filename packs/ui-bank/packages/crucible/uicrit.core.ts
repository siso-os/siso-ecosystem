// Deterministic layout-defect probes in the spirit of UICrit (UX critique of rendered screens).
// Clean-room: plain geometry and published thresholds only; no dataset text, labels or weights ship here.
//   UIC-01 crowded targets       UIC-02 weak primary/secondary hierarchy
//   UIC-03 orphaned action rails UIC-04 unscannable text wall
// Pure: rectangles in, findings out. `layoutExpression` is the in-page collector that feeds these probes.
import { apcaRgb } from "../dna/core/dna.api.ts";
import { CONTRAST_JS, INTERACTIVE_SELECTOR } from "./crucible.core.ts";

export type Rect = { left: number; top: number; right: number; bottom: number };
export type Tier = "primary" | "secondary" | "tertiary";
/** `emphasis`: 0 ghost or text only, 1 outlined, 2 solid fill. `group` ids the shared parent container. */
export type Target = Rect & { id: string; group: string; tier: Tier; emphasis: 0 | 1 | 2; inline?: boolean };
/** A run of prose. `breaks` counts headings, paragraphs, list items and rules inside it. */
export type TextBlock = Rect & { id: string; chars: number; fontPx: number; lineHeightPx: number; breaks: number };
export type RailItem = Rect & { id: string; group: string };
export type UicLayout = { width: number; height: number; targets: readonly Target[]; blocks: readonly TextBlock[]; rails: readonly RailItem[] };
export type UicRule = "UIC-01" | "UIC-02" | "UIC-03" | "UIC-04";
export type UicFinding = { rule: UicRule; id: string; message: string };

/** Minimum comfortable target edge and neighbour gap in CSS px. */
export const MIN_TARGET_PX = 36;
export const MIN_GAP_PX = 6;
/** Primary must out-weigh its strongest sibling by this area ratio when both carry the same emphasis. */
export const PRIMARY_AREA_RATIO = 1.25;
export const RAIL_TOLERANCE_PX = 2;
/** Bringhurst: 45-75 characters is the comfortable measure; past 90 the eye loses its line. */
export const MAX_MEASURE_CPL = 90;
const MAX_UNBROKEN_LINES = 12;
const WALL_MIN_CHARS = 200;

const w = (r: Rect): number => r.right - r.left;
const h = (r: Rect): number => r.bottom - r.top;
const area = (r: Rect): number => Math.max(0, w(r)) * Math.max(0, h(r));
const px = (n: number): string => String(Math.round(n * 10) / 10);

/** Edge-to-edge gap between axis-aligned neighbours: negative on overlap, null for diagonal pairs. */
export function neighbourGap(a: Rect, b: Rect): number | null {
  const dx = Math.max(a.left - b.right, b.left - a.right), dy = Math.max(a.top - b.bottom, b.top - a.bottom);
  if (dx < 0 && dy < 0) return Math.max(dx, dy);
  if (dy < 0) return dx;
  if (dx < 0) return dy;
  return null;
}

export function crowdedTargets(targets: readonly Target[]): UicFinding[] {
  const out: UicFinding[] = [];
  for (const t of targets) {
    if (t.inline === true) continue;
    if (w(t) < MIN_TARGET_PX || h(t) < MIN_TARGET_PX) out.push({ rule: "UIC-01", id: t.id, message: `target ${px(w(t))}x${px(h(t))} is under ${
      MIN_TARGET_PX}px` });
  }
  const groups = new Map<string, Target[]>();
  for (const t of targets) if (t.inline !== true) groups.set(t.group, [...(groups.get(t.group) ?? []), t]);
  for (const members of groups.values()) {
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        const a = members[i], b = members[j];
        if (a === undefined || b === undefined) continue;
        const gap = neighbourGap(a, b);
        if (gap !== null && gap < MIN_GAP_PX) out.push({ rule: "UIC-01", id: a.id + "|" + b.id,
          message: `neighbours ${gap < 0 ? "overlap" : "sit " + px(gap) + "px apart"}; need ${MIN_GAP_PX}px` });
      }
    }
  }
  return out;
}

export function weakHierarchy(targets: readonly Target[]): UicFinding[] {
  const out: UicFinding[] = [];
  const groups = new Map<string, Target[]>();
  for (const t of targets) groups.set(t.group, [...(groups.get(t.group) ?? []), t]);
  for (const members of groups.values()) {
    const primary = members.filter((t) => t.tier === "primary").toSorted((a, b) => b.emphasis - a.emphasis || area(b) - area(a))[0];
    const rivals = members.filter((t) => t.tier === "secondary");
    if (primary === undefined || rivals.length === 0) continue;
    const emphasis = Math.max(...rivals.map((t) => t.emphasis)), bulk = Math.max(...rivals.map(area));
    const weaker = primary.emphasis < emphasis;
    const tied = primary.emphasis === emphasis && area(primary) < PRIMARY_AREA_RATIO * bulk;
    if (weaker || tied) out.push({ rule: "UIC-02", id: primary.id,
      message: weaker ? "primary is visually quieter than a secondary" :
        `primary matches secondary weight (needs ${PRIMARY_AREA_RATIO}x area or stronger fill)` });
  }
  return out;
}

/** Anchored clustering: a chain of near hits cannot hide drift. Returns clusters as [anchor, member indexes]. */
function tracks(keys: readonly number[]): { anchor: number; members: number[] }[] {
  const order = keys.map((k, i) => ({ k, i })).toSorted((a, b) => a.k - b.k || a.i - b.i);
  const out: { anchor: number; members: number[] }[] = [];
  for (const { k, i } of order) {
    const last = out.at(-1);
    if (last !== undefined && k - last.anchor <= RAIL_TOLERANCE_PX) last.members.push(i);
    else out.push({ anchor: k, members: [i] });
  }
  return out;
}

export function orphanedRails(items: readonly RailItem[]): UicFinding[] {
  const out: UicFinding[] = [];
  const groups = new Map<string, RailItem[]>();
  for (const it of items) groups.set(it.group, [...(groups.get(it.group) ?? []), it]);
  for (const members of groups.values()) {
    if (members.length < 4) continue;
    // Stacked items share a left edge, side-by-side items share a centre line.
    let stacked = 0, pairs = 0;
    for (let i = 0; i < members.length; i++) for (let j = i + 1; j < members.length; j++) {
      const a = members[i], b = members[j];
      if (a === undefined || b === undefined) continue;
      pairs++;
      if (Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) < 0.5 * Math.min(h(a), h(b))) stacked++;
    }
    const column = stacked * 2 >= pairs;
    const keys = members.map((m) => (column ? m.left : (m.top + m.bottom) / 2));
    const clusters = tracks(keys);
    const main = clusters.reduce((best, c) => (c.members.length > best.members.length ? c : best), clusters[0] ?? { anchor: 0, members: [] });
    if (main.members.length < 3 || main.members.length * 10 < members.length * 6) continue;
    for (const c of clusters) {
      if (c === main) continue;
      for (const i of c.members) {
        const item = members[i];
        if (item === undefined) continue;
        const drift = Math.abs((keys[i] ?? 0) - main.anchor);
        out.push({ rule: "UIC-03", id: item.id, message: `${column ? "left edge" : "centre line"} sits ${px(drift)}px off the ${
          main.members.length}-item rail` });
      }
    }
  }
  return out;
}

export function textWalls(blocks: readonly TextBlock[]): UicFinding[] {
  const out: UicFinding[] = [];
  for (const b of blocks) {
    if (b.chars < WALL_MIN_CHARS || !(b.fontPx > 0) || !(b.lineHeightPx > 0)) continue;
    const lines = Math.max(1, Math.round(h(b) / b.lineHeightPx));
    const cpl = b.chars / lines;
    if (cpl > MAX_MEASURE_CPL) out.push({ rule: "UIC-04", id: b.id, message: `measure ${px(cpl)} characters per line exceeds ${MAX_MEASURE_CPL}` });
    else if (lines > MAX_UNBROKEN_LINES && b.breaks === 0) out.push({ rule: "UIC-04", id: b.id, message: `${lines} unbroken lines; add headings,
      lists or paragraph breaks` });
  }
  return out;
}

/** Every probe, ordered by rule then id so receipts are byte-stable. */
export function auditLayout(layout: UicLayout): UicFinding[] {
  return [...crowdedTargets(layout.targets), ...weakHierarchy(layout.targets), ...orphanedRails(layout.rails), ...textWalls(layout.blocks)]
    .toSorted((a, b) => (a.rule === b.rule ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.rule < b.rule ? -1 : 1));
}

/** Narrows what came back from Runtime.evaluate; anything malformed throws instead of passing. */
export function readLayout(value: unknown): UicLayout {
  const bad = (): never => { throw new Error("LAYOUT_INVALID"); };
  const obj = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null &&
    !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : bad());
  const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : bad());
  const s = (v: unknown): string => (typeof v === "string" ? v : bad());
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : bad());
  const rect = (o: Record<string, unknown>): Rect => ({ left: n(o["left"]), top: n(o["top"]), right: n(o["right"]), bottom: n(o["bottom"]) });
  const root = obj(value);
  const width = n(root["width"]), height = n(root["height"]);
  if (!(width > 0 && height > 0)) bad();
  const tier = (v: unknown): Tier => (v === "primary" || v === "secondary" || v === "tertiary" ? v : bad());
  const emphasis = (v: unknown): 0 | 1 | 2 => (v === 0 || v === 1 || v === 2 ? v : bad());
  return {
    width, height,
    targets: list(root["targets"]).map((t): Target => { const o = obj(t); return { id: s(o["id"]), group: s(o["group"]), tier: tier(o["tier"]),
      emphasis: emphasis(o["emphasis"]), inline: o["inline"] === true, ...rect(o) }; }),
    blocks: list(root["blocks"]).map((t): TextBlock => { const o = obj(t); return { id: s(o["id"]), chars: n(o["chars"]), fontPx: n(o["fontPx"]),
      lineHeightPx: n(o["lineHeightPx"]), breaks: n(o["breaks"]), ...rect(o) }; }),
    rails: list(root["rails"]).map((t): RailItem => { const o = obj(t); return { id: s(o["id"]), group: s(o["group"]), ...rect(o) }; }),
  };
}

/**
 * In-page collector for the probes above and for saliency. It returns plain JSON (`UicLayout` plus
 * `salient`), so the Node side can narrow it with `readLayout` / `readSalient`.
 */
export function layoutExpression(viewportWidth: number): string {
  return `(() => {
${CONTRAST_JS}
  const apcaRgb = ${apcaRgb.toString()};
  const vw = Math.min(window.innerWidth, ${Math.floor(viewportWidth)}), vh = window.innerHeight;
  const visible = (el) => (typeof el.checkVisibility === "function" ? el.checkVisibility({ checkVisibilityCSS: true }) : el.getClientRects().length > 0);
  const rectOf = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
  const groups = new Map();
  const groupOf = (el) => { const p = el.parentElement || document.body; if (!groups.has(p)) groups.set(p, "g" + groups.size); return groups.get(p); };
  const tag = (el, i) => el.tagName.toLowerCase() + "#" + i;
  const backdrop = (el) => {
    const layers = [];
    for (let n = el; n; n = n.parentElement) { const c = parseColor(getComputedStyle(n).backgroundColor); if (c && c[3] > 0) { layers.push(c); if (c[3] >\
= 1) break; } }
    let bg = [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i -= 1) bg = over(layers[i], bg);
    return bg;
  };
  const lcOf = (el) => { const bg = backdrop(el); return Math.abs(apcaRgb(over(parseColor(getComputedStyle(el).color) || [0, 0, 0, 1], bg), bg)); };
  let ctaSeen = false;
  const interactive = [...document.querySelectorAll(${JSON.stringify(INTERACTIVE_SELECTOR)})].filter(visible);
  const targets = [], rails = [], salient = [];
  interactive.forEach((el, i) => {
    const style = getComputedStyle(el), type = (el.getAttribute("type") || "").toLowerCase();
    let box = el.getBoundingClientRect();
    if ((type === "checkbox" || type === "radio") && el.closest("label")) box = el.closest("label").getBoundingClientRect();
    if (box.width < 1 || box.height < 1) return;
    const inText = el.tagName === "A" && [...(el.parentElement ? el.parentElement.childNodes : [])].some((n) => n.nodeType === 3 && n.textContent.trim() \
!== "");
    const primary = el.matches(".ui-btn--primary, [data-primary], button[type=submit], button.primary");
    const own = parseColor(style.backgroundColor), parent = el.parentElement ? parseColor(getComputedStyle(el.parentElement).backgroundColor) : null;
    const solid = own && own[3] > 0.5 && (!parent || parent[3] < 0.5 || own[0] !== parent[0] || own[1] !== parent[1] || own[2] !== parent[2]);
    const emphasis = solid ? 2 : parseFloat(style.borderTopWidth) > 0 && style.borderTopStyle !== "none" ? 1 : 0;
    const secondary = !primary && (el.tagName === "BUTTON" || el.getAttribute("role") === "button" || el.matches("a.ui-btn"));
    const id = tag(el, i), group = groupOf(el);
    targets.push({ id, group, tier: primary ? "primary" : secondary ? "secondary" : "tertiary", emphasis, inline: inText, ...rectOf(box) });
    rails.push({ id, group, ...rectOf(box) });
    salient.push({ id, kind: primary ? "cta" : "control", focus: primary && !ctaSeen, ...rectOf(box), fontPx: parseFloat(style.fontSize) || 16, lc: \
lcOf(el) });
    if (primary) ctaSeen = true;
  });
  const blocks = [];
  const all = document.body ? [...document.body.querySelectorAll("p,li,div,section,article,blockquote,dd,td")].slice(0, 3000) : [];
  let first = true;
  all.forEach((el, i) => {
    if (!visible(el)) return;
    const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(" ").replace(/\\s+/g, " ").trim();
    const box = el.getBoundingClientRect();
    if (box.width < 1 || box.height < 1) return;
    const style = getComputedStyle(el), fontPx = parseFloat(style.fontSize) || 16, lh = parseFloat(style.lineHeight);
    if (own.length >= 200) {
      blocks.push({ id: tag(el, i), chars: own.length, fontPx, lineHeightPx: Number.isFinite(lh) ? lh : fontPx * 1.2, breaks: el.querySelectorAll("p,h1,\
h2,h3,h4,ul,ol,li,br,hr,table").length, ...rectOf(box) });
    }
    if (own.length > 0 && own.length <= 40 && el.children.length === 0) {
      rails.push({ id: tag(el, i), group: groupOf(el), ...rectOf(box) });
    }
  });
  for (const el of document.querySelectorAll("h1,h2,h3,img,svg,canvas,video,p")) {
    if (!visible(el)) continue;
    const box = el.getBoundingClientRect();
    if (box.width < 1 || box.height < 1) continue;
    const style = getComputedStyle(el), heading = /^H[123]$/.test(el.tagName), media = !heading && el.tagName !== "P";
    const hero = el.tagName === "H1" && first;
    if (hero) first = false;
    if (el.tagName === "H1" && !hero) continue;
    salient.push({ id: el.tagName.toLowerCase() + "@" + Math.round(box.top), kind: media ? "media" : heading ? "heading" : "text", focus: hero, \
...rectOf(box), fontPx: parseFloat(style.fontSize) || 16, lc: media ? 60 : lcOf(el) });
  }
  return { width: vw, height: vh, targets, blocks, rails, salient };
})()`;
}
