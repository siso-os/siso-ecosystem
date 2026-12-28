// Lexical checks over comment-masked source. Match whole declarations and tags across line breaks.
import { apcaRgb, concentricRadius } from "../dna/core/dna.api.ts";
import { extractBalanced, isTokenizedGradient, parseAttrs, scanTags, type TagToken, type ParsedAttrs } from "./tag-scan.core.ts";
import type { RuleId } from "./ui-bank-gate.core.ts";

export type RawHit = { rule: RuleId; line: number; message: string };

const EXEMPT_MOTION = /\b(?:spin(?:ner)?|progress(?:bar)?|load(?:er|ing)|marquee|ticker|skeleton|meter|indeterminate)\b|animate-(?:spin|pulse)/i;
const SLOP_START_A = /\b(?:purple|indigo|violet|blueviolet|rebeccapurple|mediumpurple)\b|\bhsla?\(\s*(?:2[3-8]\d|290)\b/i;
const SLOP_START_B = /#(?:6366f1|4f46e5|4338ca|8b5cf6|7c3aed|6d28d9|a855f7|9333ea|7e22ce|c084fc|818cf8)\b/i;
const SLOP_END_A = /\b(?:pink|deeppink|hotpink|fuchsia|magenta|purple|violet)\b|\bhsla?\(\s*(?:2[789]\d|3[0-4]\d)\b/i;
const SLOP_END_B = /#(?:ec4899|db2777|be185d|f472b6|d946ef|c026d3|e879f9|a855f7|9333ea|8b5cf6)\b/i;
const isSlopStart = (s: string): boolean => SLOP_START_A.test(s) || SLOP_START_B.test(s);
const isSlopEnd = (s: string): boolean => SLOP_END_A.test(s) || SLOP_END_B.test(s);

function motionContext(source: string, offset: number): string {
  const lineStart = source.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
  const lineEnd = source.indexOf("\n", offset);
  const line = source.slice(lineStart, lineEnd < 0 ? source.length : lineEnd);
  const lo = Math.max(0, offset - 400);
  let depth = 0;
  let selector = "";
  for (let i = offset - 1; i >= lo; i -= 1) {
    const ch = source.charAt(i);
    if (ch === "}") depth += 1;
    else if (ch === "{") {
      if (depth === 0) {
        const before = source.slice(lo, i);
        const cut = Math.max(before.lastIndexOf("}"), before.lastIndexOf(";"));
        selector = before.slice(cut + 1);
        break;
      }
      depth -= 1;
    }
  }
  return line + " " + selector;
}

function splitTopLevelCommas(args: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < args.length; i += 1) {
    const ch = args.charAt(i);
    if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(args.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(args.slice(start));
  return parts;
}

function hasSlopGradientStops(args: string): boolean {
  const stops = splitTopLevelCommas(args);
  for (let i = 0; i < stops.length; i += 1) {
    if (!isSlopStart(stops[i] ?? "")) continue;
    for (let j = 0; j < stops.length; j += 1) {
      if (i !== j && isSlopEnd(stops[j] ?? "")) return true;
    }
  }
  return false;
}

function linearGradientHits(source: string, sealed: boolean, add: (rule: RuleId, offset: number, message: string) => void): void {
  for (const m of source.matchAll(/\blinear-gradient\s*\(/gi)) {
    const start = m.index + m[0].length;
    const close = extractBalanced(source, start);
    const args = close >= 0 ? source.slice(start, close) : "";
    if (!sealed) {
      const before = source.slice(Math.max(0, m.index - 80), m.index);
      if (!/(?:-webkit-)?mask-image\s*:[^;{}]*$/i.test(before) && !(close >= 0 && isTokenizedGradient(args))) {
        add("UIB-13", m.index, "unsealed decorative gradient");
      }
    }
    if (close >= 0 && hasSlopGradientStops(args)) {
      add("UIB-20", m.index, "AI-slop purple/indigo-to-pink linear-gradient");
    }
  }
}

function inaccessibleClick(tag: TagToken, parsed: ParsedAttrs, source: string): boolean {
  const keys = [...parsed.values.keys()];
  const hasClick = parsed.values.has("onclick") || keys.some((k) => /^(?:@|v-on:)click(?:\.|$)/.test(k));
  if ((tag.name !== "div" && tag.name !== "span") || !hasClick || parsed.hasSpread) return false;
  // A pointer-only backdrop can dismiss a dialog that already handles Escape.
  if (tag.selfClosing && /^\s*<div\b[^>]*role="dialog"[^>]*onKeyDown=[\s\S]{0,100}Escape/.test(source.slice(tag.end, tag.end + 400))) return false;
  const keyboard = parsed.values.has("onkeydown") || parsed.values.has("onkeyup")
    || keys.some((k) => /^(?:@|v-on:)key(?:down|up)(?:\.|$)/.test(k));
  const focusable = parsed.values.get("tabindex") === "0" || parsed.values.get(":tabindex") === "0";
  return !focusable || !keyboard || !parsed.values.has("role");
}

export function craftHits(source: string, dna: boolean, sealed: boolean, legacyLines: ReadonlySet<number>, bank = sealed, brand = true): RawHit[] {
  const hits: RawHit[] = [];
  const starts = [0];
  for (const m of source.matchAll(/\n/g)) starts.push(m.index + 1);
  const lineAt = (offset: number): number => {
    let lo = 0, hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((starts[mid] ?? 0) <= offset) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const add = (rule: RuleId, offset: number, message: string): void => {
    hits.push({ rule, line: lineAt(offset), message });
  };
  const find = (rule: RuleId, pattern: RegExp, message: string): void => {
    for (const m of source.matchAll(pattern)) add(rule, m.index, message);
  };
  function brandStyles(): void {
    // UIB-05 retains ownership of utility literals and legacy --siso-* stylesheets.
    const legacy = /var\(--siso-/.test(source);
    const styles = source.replace(
      /--(?:ui|dna)-[\w-]+\s*:[^;{}]+[;]?|(?:-webkit-)?mask-image\s*:[^;{}]+[;]?|\b(?:href|to|id)\s*=\s*\{?["']#[\w-]+["']/gi,
      (s) => s.replace(/[^\n]/g, " "),
    );
    for (const m of styles.matchAll(/(?<![\w.])#(?:[a-f\d]{8}|[a-f\d]{6}|[a-f\d]{3,4})(?![\w-])|\b(?:rgb|hsl)a?\(\s*[-+.\d]/gi)) {
      if (legacyLines.has(lineAt(m.index)) && (legacy || styles[m.index - 1] === "[")) continue;
      add("UIB-08", m.index, "raw colour outside a DNA declaration");
    }
    for (const m of styles.matchAll(/\bfont-?family\s*:\s*([^;}\n]+)/gi)) {
      const value = (m[1] ?? "").split(/,\s*[\w-]+\s*:/)[0] ?? "";
      if (!/var\(--(?:ui|dna)-/.test(value) && value.split(",").length > 2) add("UIB-11", m.index, "unbound font stack");
    }
    if (!sealed) find("UIB-13", /\bfrom-(?:indigo|purple)-/gi, "unsealed decorative gradient");
    linearGradientHits(source, sealed, add);

    // UIB-17: raw linear or bare ease timing on UI state transitions outside DNA easing tokens.
    const motionSource = withoutReducedMotion(source);
    for (const m of motionSource.matchAll(/\btransition(?:-?timing-?function)?\s*:\s*([^;}\n]+)/gi)) {
      const value = (m[1] ?? "").split(/,\s*[\w-]+\s*:/)[0] ?? "";
      if (/(?<![-\w])(?:linear|ease)(?![-\w])/i.test(value) && !/var\(--(?:ui|dna|ease)-/i.test(value) && !EXEMPT_MOTION.test(motionContext(motionSource,
        m.index))) {
        add("UIB-17", m.index, "raw linear/ease transition timing outside DNA tokens");
      }
    }

    // UIB-19: arbitrary z-index magic numbers (>= 999) outside DNA z-layer tokens.
    for (const m of source.matchAll(/(?<![\w-])z-\[(\d+)\]/g)) {
      if (Number(m[1]) >= 999) add("UIB-19", m.index, "arbitrary z-index magic number " + m[0]);
    }
    for (const m of source.matchAll(/\bz-index\s*:\s*(\d+)(?=\s*(?:!important)?\s*[;},\n]|$)/gi)) {
      if (Number(m[1]) >= 999) add("UIB-19", m.index, "arbitrary z-index magic number " + (m[1] ?? ""));
    }
    for (const m of source.matchAll(/\bzIndex\s*:\s*["']?(\d+)["']?(?=\s*[,}\n]|$)/g)) {
      if (Number(m[1]) >= 999) add("UIB-19", m.index, "arbitrary zIndex magic number " + (m[1] ?? ""));
    }

    // UIB-20: AI-slop default purple/indigo-to-pink linear gradients on primary UI surfaces.
    find("UIB-20",
      /\bfrom-(?:purple|indigo|violet|fuchsia)-\d{2,3}\b[^\x22\x27\x60\n]{0,120}?\bto-(?:pink|purple|fuchsia|violet|indigo|rose)-\d{2,3}\b/gi,
      "AI-slop purple/indigo-to-pink gradient");
    find("UIB-20",
      /\bvia-(?:purple|indigo|violet)-\d{2,3}\b[^\x22\x27\x60\n]{0,80}?\bto-(?:pink|purple|fuchsia|rose)-\d{2,3}\b/gi,
      "AI-slop purple/indigo-to-pink gradient");
    find("UIB-20",
      /\bto-(?:pink|purple|fuchsia|violet|rose)-\d{2,3}\b[^\x22\x27\x60\n]{0,120}?\bfrom-(?:purple|indigo|violet|fuchsia)-\d{2,3}\b/gi,
      "AI-slop purple/indigo-to-pink gradient");

    // UIB-25: Decorative neon or purple-pink glow shadows outside DNA elevation tokens.
    find("UIB-25",
      /\bbox-?shadow\s*:\s*["']?\s*(?!inset\b)0(?:px)?\s+0(?:px)?\s+(?:1[2-9]|[2-9]\d|\d{3,})px\b/gi, "decorative zero-offset neon glow box-shadow");
    find("UIB-25", /\bdrop-shadow\s*\(\s*0(?:px)?\s+0(?:px)?\s+(?:1[2-9]|[2-9]\d|\d{3,})px\b/gi, "decorative zero-offset neon glow drop-shadow");
    find("UIB-25", /(?<![\w-])shadow-(?:purple|violet|fuchsia|pink|indigo|cyan)-\d{2,3}(?:\/\d+)?(?![\w-])/gi,
      "decorative colored neon glow shadow utility");
    find("UIB-25", /(?<![\w-])(?:drop-)?shadow-\[0(?:px)?_0(?:px)?_(?:1[2-9]|[2-9]\d|\d{3,})px_[^\]]+\]/gi,
      "arbitrary zero-offset neon glow shadow utility");
  }
  if (!dna && brand) brandStyles();
  if (!dna) {
    // UIB-24: AI-slop placeholder Latin, cliché SaaS copy, or decorative emoji spam in UI markup.
    find("UIB-24", /\blorem\s+ipsum\b|\bdolor\s+sit\s+amet\b|\bconsectetur\s+adipiscing\b/gi, "placeholder Latin copy in UI source");
    find("UIB-24",
      /\b(?:unleash\s+the\s+power\s+of|revolutionize\s+your\s+\w+|supercharge\s+your\s+\w+|seamlessly\s+(?:elevate|streamline|integrate))\b/gi,
      "cliche AI-slop SaaS copy");
    find("UIB-24",
      /\b(?:next-gen\s+ai-powered|unlock\s+your\s+full\s+potential|game-changing\s+(?:platform|solution)|transform\s+the\s+way\s+you)\b/gi,
      "cliche AI-slop SaaS copy");
    find("UIB-24", /<(?:h[1-6]|button|a|span|p|div|li|label)\b[^>]*>[^<]*(?:\u{1F680}|\u{2728}|\u{1F525}|\u{1F3AF}|\u{1F4A1}|\u{26A1})/giu,
      "decorative emoji spam in UI copy");

    // UIB-26: Fixed 100vh mobile viewport trap or HTML document missing a viewport meta tag.
    find("UIB-26", /(?<![-\w])height\s*:\s*["']?100vh(?:\s*!important)?(?=["';,}\s]|$)/gi, "fixed 100vh viewport trap; use min-height: 100dvh");
    find("UIB-26", /(?<![\w-])(?:[a-z0-9-]+:)*h\x2dscreen(?![\w-])/g, "fixed full-screen height utility; use min-h-dvh");
    const docMatch = /<!doctype\s+html>/i.exec(source);
    if (docMatch !== null && /<html\b/i.test(source) && /<body\b/i.test(source) &&
        !/<meta\b[^>]*\bhttp-equiv\s*=\s*["']?refresh["']?/i.test(source) &&
        !/<meta\b[^>]*\bname\s*=\s*["']?viewport["']?/i.test(source)) {
      add("UIB-26", docMatch.index, "HTML document missing viewport meta tag");
    }
  }
  // UIB-27: Positive tabindex (> 0) hijacks natural keyboard focus order.
  find("UIB-27", /\btab-?index\s*=\s*(?:\{\s*[1-9]\d*\s*\}|["'][1-9]\d*["'])/gi, "positive tabindex disrupts natural keyboard focus order");
  find("UIB-09", /\btransition-all\b|\btransition(?:-?property)?\s*:\s*[^;{}\n]*?\ball\b/gi, "transition animates all properties");
  find("UIB-10", /\bhover:font-(?:thin|extralight|light|normal|medium|semibold|bold|extrabold|black|\[\d+\])|:hover[^{}]*\{[^{}]*?\bfont-?weight\s*:/gi,
    "hover changes font weight");
  find("UIB-12", /\bon(?:paste|copy)\s*=\s*[^;]{0,240}?\.preventDefault\s*\(/gi, "blocked clipboard operation");
  find("UIB-12",
    /(?:[.#][\w-]*(?:data|record|value|amount|identifier|[-_]id\b)|[.#]id\b)[^{};]*\{[^{}]*?user-?select\s*:\s*["']?none\b/gi,
    "blocked data selection");
  find("UIB-12", /\b(?:td|dd|code|pre)\b[^{};]*\{[^{}]*?user-?select\s*:\s*["']?none\b/gi, "blocked data selection");

  // UIB-16: Emil Kowalski deterministic slop. Entrances start near scale(0.95), never scale(0).
  find("UIB-16", /\bscale\(\s*0(?:\.0+)?\s*\)|\bscale\s*:\s*["']?0(?![\d.%\w])|(?<![\w-])scale-[0](?![\w.-])/gi, "zero-scale entrance");
  // Hairlines (0px, 1px) are legitimate; every other arbitrary pixel bracket bypasses the spacing scale.
  for (const m of source.matchAll(/(?<![\w-])(?:w|h|p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|gap|text|rounded)-\[(\d+(?:\.\d+)?)px\]/g)) {
    if (Number(m[1]) > 1) add("UIB-16", m.index, "arbitrary pixel value " + m[0]);
  }
  const FIGURE = /(?:money|price|amount|revenue|balance|kpi-(?:value|figure)|(?:stat|metric)-value)/i;
  const NUMERIC = /tabular-nums|\bui-num\b|font-variant-numeric|\btnum\b|var\(--(?:ui|dna)-num/i;
  // UIB-18 CSS pass + UIB-16 CSS figure pass over selector blocks.
  const hiddenCssClasses = new Set<string>();
  const focusRevealedCssClasses = new Set<string>();
  const hoverRevealBlocks: { offset: number; classes: string[] }[] = [];
  for (const m of source.matchAll(/([^{}<>;]*?)\{([^{}]*)\}/g)) {
    const selector = m[1] ?? "", body = m[2] ?? "";
    const selOffset = m.index + selector.length - selector.trimStart().length;
    if (!bank && /^\s*[.#][\w-]*/.test(selector) && FIGURE.test(selector) && /font-?(?:size|weight)\s*:/i.test(body) && !NUMERIC.test(body) &&
      !NUMERIC.test(source)) {
      add("UIB-16", selOffset, "money or KPI figure lacks tabular-nums");
    }
    if (/^\s*[.#:]/.test(selector)) {
      const targetClasses = selector.split(",").flatMap((part) => {
        const tail = part.trim().split(/\s+/).at(-1) ?? "";
        return [...tail.matchAll(/\.([\w-]+)/g)].map((c) => c[1] ?? "");
      }).filter(Boolean);
      if (targetClasses.length > 0) {
        const isZeroOpacity = /\bopacity\s*:\s*0(?:\.0+)?(?:\s*[;}]|$)/i.test(body);
        const isVisibleOpacity = /\bopacity\s*:\s*(?:1(?:\.0+)?|0?\.[5-9]\d*|100%)(?:\s*[;}]|$)/i.test(body);
        if (isZeroOpacity && !/:(?:hover|focus(?:-visible|-within)?|active)\b/i.test(selector)) {
          for (const cls of targetClasses) hiddenCssClasses.add(cls);
        }
        if (isVisibleOpacity && /:focus(?:-visible|-within)?\b/i.test(selector)) {
          for (const cls of targetClasses) focusRevealedCssClasses.add(cls);
        }
        if (isVisibleOpacity && /:hover\b/i.test(selector) && !/:focus(?:-visible|-within)?\b/i.test(selector)) {
          hoverRevealBlocks.push({ offset: selOffset, classes: targetClasses });
        }
      }
    }
  }
  for (const block of hoverRevealBlocks) {
    if (block.classes.some((cls) => hiddenCssClasses.has(cls) && !focusRevealedCssClasses.has(cls))) {
      add("UIB-18", block.offset, "hover-only opacity reveal lacks keyboard focus companion");
    }
  }
  for (const hit of darkPatternHits(source)) add("UIB-21", hit.offset, hit.message);
  for (const hit of motionHits(source)) add(hit.rule, hit.offset, hit.message);
  const checkStates = (slot: string, offset: number): void => {
    const missing = ["empty", "loading", "error"].filter((state) => !new RegExp("\\b(?:is|render)?" + state + "(?:State)?\\b", "i").test(slot));
    if (missing.length) add("UIB-14", offset, "escape slot lacks " + missing.join(", "));
  };
  if (brand && !sealed) {
    for (const m of source.matchAll(/\b(?:function|const)\s+\w*(?:Escape|Custom)Slot\b[\s\S]*?(?=\n(?:export |function |const )|$)/g)) checkStates(m[0],
      m.index);
  }
  const tags: { name: string; radius?: number; padding?: number }[] = [];
  for (const tag of scanTags(source)) {
    const name = tag.name, attrs = tag.attrs;
    if (tag.closing) {
      const index = tags.findLastIndex((t) => t.name === name);
      if (index >= 0) tags.length = index;
      continue;
    }
    const parsed = parseAttrs(attrs);
    if ((/^(td|dd|code|pre)$/i.test(name) || /\b(?:data-[\w-]+|id|value|amount|identifier|record|[\w-]+-id)\b/i.test(attrs)) &&
      /user-?select\s*:\s*["']?none\b|\bselect-none\b/i.test(attrs)) {
      add("UIB-12", tag.start, "blocked data selection");
    }
    if (inaccessibleClick(tag, parsed, source)) add("UIB-27", tag.start, `<${name}> click handler lacks keyboard access or interactive semantics`);
    // UIB-28: Missing <img> alt text or unlabelled icon-only <button> (deterministic a11y).
    const imgSemantics = (parsed.values.get("role") ?? "").toLowerCase();
    const ariaHidden = (parsed.values.get("aria-hidden") ?? "").toLowerCase();
    if (/^img$/i.test(name) && !parsed.values.has("alt") && !parsed.hasSpread &&
      ariaHidden !== "true" && imgSemantics !== "presentation" && imgSemantics !== "none") {
      add("UIB-28", tag.start, "image missing alt attribute");
    }
    if (/^button$/i.test(name) && !tag.selfClosing && !parsed.hasSpread &&
      !parsed.values.has("aria-label") && !parsed.values.has("aria-labelledby") && !parsed.values.has("title")) {
      const closeIdx = source.indexOf("</" + name + ">", tag.end);
      if (closeIdx > tag.start) {
        const inner = source.slice(tag.end, closeIdx);
        if (/<svg\b/i.test(inner)) {
          const textOnly = inner.replace(/<svg\b[\s\S]*?<\/svg>/gi, "").replace(/<[^>]+>/g, "").replace(/\{[^}]*\}/g, "X").trim();
          if (textOnly === "") add("UIB-28", tag.start, "icon-only <button> lacks aria-label or visible text");
        }
      }
    }
    if (brand && !sealed && (/(?:Escape|Custom)Slot$/.test(name) || /\bdata-escape-slot\b/.test(attrs))) {
      const end = tag.selfClosing ? -1 : source.indexOf("</" + name + ">", tag.end);
      const slot = end < 0 ? attrs : source.slice(tag.start, end);
      checkStates(slot, tag.start);
    }
    const cls = /\b(?:class|className)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([^}]*)\})/.exec(attrs);
    const classValue = cls?.[1] ?? cls?.[2] ?? [...(cls?.[3] ?? "").matchAll(/["'`]([^"'`]*)["'`]/g)].map((x) => x[1]).join(" ");
    if (brand && !dna && /(?<![\w-])ease-linear(?![\w-])/.test(classValue) && !EXEMPT_MOTION.test(attrs)) {
      add("UIB-17", tag.start, "raw ease-linear utility on UI transition");
    }
    if (/(?<![\w:-])opacity-0(?![\w-])/.test(classValue) &&
        /(?:^|\s)(?:group-|peer-)?hover(?:\/[\w-]+)?:opacity-(?:100|[1-9]\d|\[(?:0?\.[5-9]\d*|1)\])(?=\s|$)/.test(classValue) &&
        !/(?:^|\s)(?:group-|peer-)?focus(?:-visible|-within)?(?:\/[\w-]+)?:opacity-(?:100|[1-9]\d|\[(?:0?\.[5-9]\d*|1)\])(?=\s|$)/.test(classValue)) {
      add("UIB-18", tag.start, "hover-only opacity reveal lacks keyboard focus companion");
    }
    if (!bank && !/^(?:Money|Amount|Price|Currency)$/i.test(name)) {
      if (classValue.split(/\s+/).some((t) => FIGURE.test(t) && !/input|field|label|form|picker|select|btn|button/i.test(t)) &&
        !NUMERIC.test(attrs)) add("UIB-16", tag.start, "money or KPI figure lacks tabular-nums");
    }
    const px = (key: string): number | undefined => {
      const value = new RegExp("\\b" + key + "\\s*:\\s*['\"]?(\\d+(?:\\.\\d+)?)(?:px)?(?=['\";,}\\s]|$)", "i").exec(attrs)?.[1];
      return value === undefined ? undefined : Number(value);
    };
    const radius = px("border-?radius"), padding = px("padding"), parent = tags.at(-1);
    if (radius !== undefined && parent?.radius !== undefined && parent.padding !== undefined) {
      const inner = concentricRadius(parent.radius, parent.padding);
      if (Math.abs(inner - radius) > 2) add("UIB-15", tag.start, "expected nested radius " + inner + "px");
    }
    if (!tag.selfClosing && !/^(?:img|input|br|hr|meta|link|source)$/.test(name)) {
      tags.push({ name, ...(radius === undefined ? {} : { radius }), ...(padding === undefined ? {} : { padding }) });
    }
  }
  return hits;
}

type Spot = { offset: number; message: string };
type Rgb = readonly [number, number, number];

/** Blanks every `@media (prefers-reduced-motion: reduce) { ... }` block: instant motion there is the point. Keeps offsets. */
function withoutReducedMotion(source: string): string {
  let out = source;
  for (const open of source.matchAll(/@media[^{]*prefers-reduced-motion\s*:\s*reduce[^{]*\{/g)) {
    let depth = 1, i = open.index + open[0].length;
    while (i < source.length && depth > 0) { const c = source.charAt(i); if (c === "{") depth++; else if (c === "}") depth--; i++; }
    out = out.slice(0, open.index) + out.slice(open.index, i).replace(/[^\n]/g, " ") + out.slice(i);
  }
  return out;
}

const declarations = (body: string): Map<string, string> => {
  const out = new Map<string, string>();
  for (const part of body.split(/[;,](?![^()]*\))/)) {
    const at = part.indexOf(":");
    if (at > 0) out.set(part.slice(0, at).trim().replace(/[A-Z]/g, (c) =>
      "-" + c.toLowerCase()).replace(/^["']/, ""), part.slice(at + 1).trim().replace(/^["']|["']$/g, ""));
  }
  return out;
};

const timeMs = (value: string, unit: string): number => (unit === "s" ? Number(value) * 1000 : Number(value));
const TIME = /(?<![\w.-])(\d*\.?\d+)(ms|s)\b/;
const INTERACTIVE_A = /:(?:hover|focus|focus-visible|active)\b|(?:^|[\s,>+~])(?:button|a|summary|select|input)\b/i;
const INTERACTIVE_B = /\[role=["']?(?:button|link|tab|switch|menuitem)|\.(?:ui-)?(?:btn|button|link|tab|toggle|chip|menu-?item)\b/i;
const isInteractive = (sel: string): boolean => INTERACTIVE_A.test(sel) || INTERACTIVE_B.test(sel);
const GEOMETRY = "width|height|top|left|right|bottom|inset|margin(?:-[a-z]+)?|padding(?:-[a-z]+)?|max-height|max-width";
const GEOMETRY_RE = new RegExp("(?<![\\w-])(?:" + GEOMETRY + ")(?![\\w-])", "i");
const STEPPED = /\bsteps?\(|\bstep-(?:start|end)\b|cubic-bezier\(\s*0\s*,\s*0\s*,\s*1\s*,\s*1\s*\)/i;

/** UIB-21 .. UIB-23 over transitions, keyframes and animate props. Literal values only: tokens are the DNA's business. */
function motionHits(source: string): { rule: "UIB-22" | "UIB-23"; offset: number; message: string }[] {
  const calm = withoutReducedMotion(source);
  const out: { rule: "UIB-22" | "UIB-23"; offset: number; message: string }[] = [];
  for (const m of calm.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = (m[1] ?? "").trim(), body = m[2] ?? "";
    const base = m.index + (m[0].indexOf("{") + 1);
    const keyframe = /^(?:from|to|\d+(?:\.\d+)?%)(?:\s*,\s*(?:from|to|\d+(?:\.\d+)?%))*$/.test(selector);
    if (keyframe) {
      for (const p of body.matchAll(new RegExp("(?<![\\w-])(" + GEOMETRY + ")\\s*:", "gi"))) out.push({ rule: "UIB-23", offset: base + p.index,
        message: `keyframe animates ${p[1] ?? "geometry"}; use transform or opacity` });
      continue;
    }
    if (EXEMPT_MOTION.test(selector)) continue; // progress, meter, spinner and skeleton legitimately animate size
    const interactive = isInteractive(selector);
    const bodyAt = (needle: string): number => base + Math.max(0, body.indexOf(needle));
    const property = /(?<![\w-])transition-property\s*:\s*([^;]+)/i.exec(body)?.[1];
    if (property !== undefined) for (const name of property.split(",")) if (GEOMETRY_RE.test(name.trim()) && /^[\w-]+$/.test(name.trim())) out.push({
      rule: "UIB-23", offset: bodyAt("transition-property"), message: `transition animates ${name.trim()}; use transform or opacity` });
    const duration = /(?<![\w-])transition-duration\s*:\s*([^;]+)/i.exec(body)?.[1];
    if (duration !== undefined) for (const t of duration.split(",")) {
      const d = TIME.exec(t);
      if (d === null) continue;
      const v = timeMs(d[1] ?? "0", d[2] ?? "ms");
      if (v > 650) out.push({ rule: "UIB-22", offset: bodyAt("transition-duration"),
        message: `transition lasts ${Math.round(v)}ms; keep interactive motion at 650ms or under` });
      else if (v === 0 && interactive) out.push({ rule: "UIB-22", offset: bodyAt("transition-duration"),
        message: "instant transition snaps on an interactive element" });
    }
    const easing = /(?<![\w-])transition-timing-function\s*:\s*([^;]+)/i.exec(body)?.[1];
    if (easing !== undefined && interactive && STEPPED.test(easing)) out.push({ rule: "UIB-22", offset: bodyAt("transition-timing-function"),
      message: "stepped easing on an interactive element" });
    const shorthand = /(?<![\w-])transition\s*:\s*([^;]+)/i.exec(body)?.[1];
    if (shorthand === undefined) continue;
    for (const item of shorthand.split(/,(?![^()]*\))/)) {
      const name = /^\s*([a-z-]+)/i.exec(item)?.[1] ?? "", t = TIME.exec(item);
      if (name !== "" && name !== "all" && name !== "none" && GEOMETRY_RE.test(name) &&
        name.length === (GEOMETRY_RE.exec(name)?.[0] ?? "").length) out.push({ rule: "UIB-23", offset: bodyAt("transition"),
          message: `transition animates ${name}; use transform or opacity` });
      if (t === null) continue;
      const v = timeMs(t[1] ?? "0", t[2] ?? "ms");
      if (v > 650) out.push({ rule: "UIB-22", offset: bodyAt("transition"),
        message: `transition lasts ${Math.round(v)}ms; keep interactive motion at 650ms or under` });
      else if (interactive && /^\s*[a-z-]+\s+0(?:ms|s)\b/i.test(item) && !/none/.test(item)) out.push({ rule: "UIB-22", offset: bodyAt("transition"),
        message: "instant transition snaps on an interactive element" });
      else if (interactive && v > 0 && STEPPED.test(item)) out.push({ rule: "UIB-22", offset: bodyAt("transition"),
        message: "stepped easing on an interactive element" });
    }
  }
  for (const m of calm.matchAll(/(?<![\w-])((?:[a-z0-9-]+:)*)duration-(\d+|\[[\d.]+m?s\])/g)) {
    if ((m[1] ?? "").includes("motion-reduce")) continue;
    const raw = m[2] ?? "0", v = raw.startsWith("[") ? timeMs(/[\d.]+/.exec(raw)?.[0] ?? "0", raw.endsWith("ms]") ? "ms" : "s") : Number(raw);
    if (v > 650) out.push({ rule: "UIB-22", offset: m.index,
      message: `duration-${raw} lasts ${Math.round(v)}ms; keep interactive motion at 650ms or under` });
  }
  for (const m of calm.matchAll(/(?<![\w-])transition-\[([^\]]+)\]/g)) {
    const hit = (m[1] ?? "").split(",").find((n) => GEOMETRY_RE.test(n) && /^[\w-]+$/.test(n.trim()) &&
      n.trim().length === (GEOMETRY_RE.exec(n)?.[0] ?? "").length);
    if (hit !== undefined) out.push({ rule: "UIB-23", offset: m.index, message: `transition animates ${hit.trim()}; use transform or opacity` });
  }
  for (const m of calm.matchAll(/\banimate\s*=\s*\{\{([^}]*)\}\}|\banimate\(\s*[^,()]+,\s*\{([^}]*)\}/g)) {
    const hit = new RegExp("(?<![\\w-])(" + GEOMETRY + ")\\s*:", "i").exec(m[1] ?? m[2] ?? "");
    if (hit !== null) out.push({ rule: "UIB-23", offset: m.index, message: `animate drives ${hit[1] ?? "geometry"}; use transform or opacity` });
  }
  return out;
}

const DECLINE_TEXT_A = /^\s*(?:no(?:,?\s+thanks?)?|cancel|decline|not now|maybe later|reject|dismiss|skip)\b[^.]{0,24}$/i;
const DECLINE_TEXT_B = /^\s*(?:opt[- ]?out|unsubscribe|i(?:'| a)?m not interested|continue without \w+)\b[^.]{0,24}$/i;
const isDeclineText = (s: string): boolean => DECLINE_TEXT_A.test(s) || DECLINE_TEXT_B.test(s);
const DECLINE_CLASS = /(?:^|[-_ ])(?:decline|dismiss|cancel|reject|no-?thanks|opt-?out|skip|later)(?:$|[-_ ])/i;
const CONFIRM_TEXT =
  /^\s*(?:yes|accept|agree|confirm|continue|subscribe|upgrade|buy|allow|ok|okay|sign up|get started|start|join|save|claim|activate|enable)\b/i;
const CONFIRM_CLASS = /(?:^|[-_ ])(?:primary|confirm|accept|cta|subscribe)(?:$|[-_ ])/i;

/** UIB-21: a decline control styled below readable APCA, faint, or tiny beside a prominent confirm. */
function darkPatternHits(source: string): Spot[] {
  const calm = withoutReducedMotion(source);
  const vars = new Map<string, string>();
  for (const m of calm.matchAll(/(--[\w-]+)\s*:\s*([^;{}]+)/g)) vars.set(m[1] ?? "", (m[2] ?? "").trim());
  const rgb = (value: string | undefined, depth = 0): Rgb | null => {
    if (value === undefined || depth > 3) return null;
    const v = value.trim(), variable = /^var\(\s*(--[\w-]+)/.exec(v);
    if (variable !== null) return rgb(vars.get(variable[1] ?? ""), depth + 1);
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v)?.[1];
    if (hex !== undefined) {
      const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
      const n = Number.parseInt(full, 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    }
    const fn = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/.exec(v);
    return fn === null ? null : [Number(fn[1]), Number(fn[2]), Number(fn[3])];
  };
  const rules: { selector: string; decls: Map<string, string> }[] = [];
  for (const m of calm.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = (m[1] ?? "").trim();
    if (!/:(?:hover|focus|active)|::/.test(selector)) rules.push({ selector, decls: declarations(m[2] ?? "") });
  }
  const style = (classes: readonly string[], inline: string): Map<string, string> => {
    const merged = new Map<string, string>();
    for (const r of rules) if (classes.some((c) => c !== "" && new RegExp("\\." + c.replace(/[^\w-]/g,
      "\\$&") + "(?![\\w-])").test(r.selector))) for (const [k, v] of r.decls) merged.set(k, v);
    for (const [k, v] of declarations(inline)) merged.set(k, v);
    for (const c of classes) {
      const opacity = /^opacity-(\d+)$/.exec(c)?.[1], size = /^text-\[(\d+(?:\.\d+)?)px\]$/.exec(c)?.[1];
      if (opacity !== undefined) merged.set("opacity", String(Number(opacity) / 100));
      if (size !== undefined) merged.set("font-size", size + "px");
      if (c === "text-transparent") merged.set("color", "transparent");
      const colour = /^text-\[(#[0-9a-fA-F]{3,6})\]$/.exec(c)?.[1], fill = /^bg-\[(#[0-9a-fA-F]{3,6})\]$/.exec(c)?.[1];
      if (colour !== undefined) merged.set("color", colour);
      if (fill !== undefined) merged.set("background-color", fill);
    }
    return merged;
  };
  const faint = (d: Map<string, string>): string | null => {
    const opacity = Number(d.get("opacity") ?? "1"), size = parseFloat(d.get("font-size") ?? "16");
    if (d.get("color") === "transparent") return "transparent text";
    if (opacity <= 0.5) return `opacity ${opacity}`;
    if (size <= 10) return `${size}px text`;
    const fg = rgb(d.get("color")), bg = rgb(d.get("background-color") ?? d.get("background"));
    if (fg !== null && bg !== null) { const lc = Math.round(Math.abs(apcaRgb(fg, bg))); if (lc < 45) return `APCA Lc ${lc}`; }
    return null;
  };
  type Unit = { offset: number; text: string; classes: string[]; d: Map<string, string> };
  const units: Unit[] = [];
  for (const tag of scanTags(calm)) {
    if (tag.closing || tag.selfClosing || !/^(?:button|a)$/i.test(tag.name)) continue;
    const closeIdx = calm.toLowerCase().indexOf(`</${tag.name.toLowerCase()}>`, tag.end);
    if (closeIdx < 0) continue;
    const attrs = tag.attrs;
    const cls = /\b(?:class|className)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{[`"']([^`"']*)[`"']\})/.exec(attrs);
    const inline = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\{([^}]*)\}\})/.exec(attrs);
    const classes = (cls?.[1] ?? cls?.[2] ?? cls?.[3] ?? "").split(/\s+/).filter(Boolean);
    units.push({ offset: tag.start, text: calm.slice(tag.end, closeIdx).replace(/<[^>]*>|\{[^}]*\}/g, " ").replace(/\s+/g, " ").trim(), classes,
      d: style(classes, inline?.[1] ?? inline?.[2] ?? inline?.[3] ?? "") });
  }
  const confirmed = units.some((u) => (CONFIRM_TEXT.test(u.text) || u.classes.some((c) => CONFIRM_CLASS.test(c))) && faint(u.d) === null);
  if (!confirmed) return [];
  const out: Spot[] = [];
  for (const u of units) {
    if (!isDeclineText(u.text) && !u.classes.some((c) => DECLINE_CLASS.test(c))) continue;
    const why = faint(u.d);
    if (why !== null) out.push({ offset: u.offset, message: `decline control is hidden (${why}) beside a prominent confirm` });
  }
  return out;
}
