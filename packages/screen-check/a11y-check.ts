// Deterministic, zero-dependency WCAG 2.1 accessibility checker for contrast, accessible labels, and keyboard traps.
// Accepts raw HTML/JSX strings, structured DOM/screen node snapshots, and explicit contrast samples.

export type A11yRule = 'a11y/contrast' | 'a11y/missing-label' | 'a11y/keyboard-trap';

export interface RgbaColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

export interface A11yFinding {
  readonly rule: A11yRule;
  readonly selector: string;
  readonly detail: string;
  readonly fix: string;
  /** Severity score for baseline diffing (higher means worse). */
  readonly amount: number;
  /** Computed WCAG 2.1 contrast ratio for contrast findings. */
  readonly ratio?: number;
  /** Required WCAG 2.1 AA contrast ratio for contrast findings. */
  readonly required?: number;
}

export interface A11yContrastSample {
  readonly selector: string;
  readonly foreground: string | RgbaColor;
  readonly background: string | RgbaColor;
  readonly fontSizePx?: number;
  readonly fontWeight?: number;
  readonly largeText?: boolean;
  readonly uiComponent?: boolean;
}

export interface A11yNode {
  readonly tag: string;
  readonly selector?: string;
  readonly id?: string;
  readonly role?: string;
  readonly text?: string;
  readonly ariaLabel?: string;
  readonly ariaLabelledBy?: string;
  readonly ariaHidden?: boolean;
  readonly alt?: string;
  readonly hasAlt?: boolean;
  readonly type?: string;
  readonly href?: string;
  readonly value?: string;
  readonly title?: string;
  readonly forId?: string;
  readonly tabIndex?: number;
  readonly clickable?: boolean;
  readonly hasKeyboardHandler?: boolean;
  readonly disabled?: boolean;
  readonly hidden?: boolean;
  readonly foreground?: string;
  readonly background?: string;
  readonly fontSizePx?: number;
  readonly fontWeight?: number;
  readonly largeText?: boolean;
  readonly uiComponent?: boolean;
  readonly opacity?: number;
  readonly dismissControl?: boolean;
  readonly children?: readonly A11yNode[];
}

export interface A11ySnapshot {
  readonly html?: string;
  readonly nodes?: readonly A11yNode[];
  readonly contrastSamples?: readonly A11yContrastSample[];
  readonly defaultBackground?: string | RgbaColor;
}

export interface A11yOptions {
  /** Skip inline-style HTML contrast when rendered pixel contrast was already measured. */
  readonly skipHtmlContrast?: boolean;
}

export interface A11yReport {
  readonly ok: boolean;
  readonly findings: readonly A11yFinding[];
  readonly counts: Readonly<Record<A11yRule, number>>;
}

const NAMED_COLORS: Readonly<Record<string, readonly [number, number, number, number]>> = {
  transparent: [0, 0, 0, 0],
  black: [0, 0, 0, 1],
  white: [255, 255, 255, 1],
  red: [255, 0, 0, 1],
  green: [0, 128, 0, 1],
  blue: [0, 0, 255, 1],
  gray: [128, 128, 128, 1],
  grey: [128, 128, 128, 1],
  silver: [192, 192, 192, 1],
  maroon: [128, 0, 0, 1],
  olive: [128, 128, 0, 1],
  lime: [0, 255, 0, 1],
  aqua: [0, 255, 255, 1],
  cyan: [0, 255, 255, 1],
  teal: [0, 128, 128, 1],
  navy: [0, 0, 128, 1],
  fuchsia: [255, 0, 255, 1],
  magenta: [255, 0, 255, 1],
  purple: [128, 0, 128, 1],
  yellow: [255, 255, 0, 1],
  orange: [255, 165, 0, 1],
};

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

const INTERACTIVE_WIDGETS = new Set([
  'button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option',
  'checkbox', 'radio', 'switch', 'treeitem', 'gridcell', 'combobox', 'slider',
]);

const CLOSE_LABEL_RE = /\b(close|dismiss|cancel|exit|done|ok|back|decline|no)\b|^[×✕✖✗x]$/i;

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

function parseChannel(raw: string): number | null {
  const token = raw.trim();
  if (token.endsWith('%')) {
    const pct = Number(token.slice(0, -1));
    return Number.isFinite(pct) ? clamp((pct / 100) * 255, 0, 255) : null;
  }
  const num = Number(token);
  return Number.isFinite(num) ? clamp(num, 0, 255) : null;
}

function parseAlpha(raw: string): number | null {
  const token = raw.trim();
  if (token.endsWith('%')) {
    const pct = Number(token.slice(0, -1));
    return Number.isFinite(pct) ? clamp(pct / 100, 0, 1) : null;
  }
  const num = Number(token);
  return Number.isFinite(num) ? clamp(num, 0, 1) : null;
}

/** Parse `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb(...)`, `rgba(...)`, or basic CSS named colours. */
export function parseCssColor(input: string): RgbaColor | null {
  const s = input.trim().toLowerCase();
  if (s === '') return null;
  const named = NAMED_COLORS[s];
  if (named !== undefined) return { r: named[0], g: named[1], b: named[2], a: named[3] };

  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (!/^[0-9a-f]+$/.test(hex)) return null;
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt((hex[0] ?? '0').repeat(2), 16);
      const g = parseInt((hex[1] ?? '0').repeat(2), 16);
      const b = parseInt((hex[2] ?? '0').repeat(2), 16);
      const a = hex.length === 4 ? parseInt((hex[3] ?? 'f').repeat(2), 16) / 255 : 1;
      return { r, g, b, a };
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      return { r, g, b, a };
    }
    return null;
  }

  const rgbMatch = /^rgba?\(([^)]+)\)$/.exec(s);
  if (rgbMatch === null) return null;
  const inner = (rgbMatch[1] ?? '').trim();
  if (inner === '') return null;

  let channels: string[];
  let alphaToken: string | undefined;
  if (inner.includes(',')) {
    const parts = inner.split(',').map((p) => p.trim());
    if (parts.length !== 3 && parts.length !== 4) return null;
    channels = parts.slice(0, 3);
    alphaToken = parts[3];
  } else {
    const [rgbPart = '', slashAlpha, extra] = inner.split('/');
    if (extra !== undefined) return null;
    channels = rgbPart.trim().split(/\s+/).filter((p) => p !== '');
    if (channels.length !== 3) return null;
    alphaToken = slashAlpha;
  }

  const r = parseChannel(channels[0] ?? '');
  const g = parseChannel(channels[1] ?? '');
  const b = parseChannel(channels[2] ?? '');
  const a = alphaToken === undefined ? 1 : parseAlpha(alphaToken);
  if (r === null || g === null || b === null || a === null) return null;
  return { r, g, b, a };
}

/** Alpha-composite foreground RGBA over background RGBA using Porter-Duff source-over. */
export function compositeRgba(fg: RgbaColor, bg: RgbaColor): RgbaColor {
  const fa = clamp(fg.a, 0, 1);
  const ba = clamp(bg.a, 0, 1);
  const outA = fa + ba * (1 - fa);
  if (outA <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: (fg.r * fa + bg.r * ba * (1 - fa)) / outA,
    g: (fg.g * fa + bg.g * ba * (1 - fa)) / outA,
    b: (fg.b * fa + bg.b * ba * (1 - fa)) / outA,
    a: outA,
  };
}

function linearizeSrgb(channel: number): number {
  const s = clamp(channel, 0, 255) / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** Exact WCAG 2.1 relative luminance in [0, 1]. */
export function relativeLuminance(color: Pick<RgbaColor, 'r' | 'g' | 'b'>): number {
  return 0.2126 * linearizeSrgb(color.r) + 0.7152 * linearizeSrgb(color.g) + 0.0722 * linearizeSrgb(color.b);
}

function resolveColor(color: string | RgbaColor): RgbaColor | null {
  if (typeof color === 'string') return parseCssColor(color);
  if (!Number.isFinite(color.r) || !Number.isFinite(color.g) || !Number.isFinite(color.b) || !Number.isFinite(color.a)) {
    return null;
  }
  return {
    r: clamp(color.r, 0, 255),
    g: clamp(color.g, 0, 255),
    b: clamp(color.b, 0, 255),
    a: clamp(color.a, 0, 1),
  };
}

const WHITE: RgbaColor = { r: 255, g: 255, b: 255, a: 1 };

/** Exact WCAG 2.1 contrast ratio `(L1 + 0.05) / (L2 + 0.05)`, alpha-compositing `fg` over `bg`. */
export function contrastRatio(foreground: string | RgbaColor, background: string | RgbaColor): number {
  const fg = resolveColor(foreground);
  const bg = resolveColor(background);
  if (fg === null) throw new RangeError(`Invalid foreground colour: ${typeof foreground === 'string' ? foreground : JSON.stringify(foreground)}`);
  if (bg === null) throw new RangeError(`Invalid background colour: ${typeof background === 'string' ? background : JSON.stringify(background)}`);
  const opaqueBg = bg.a < 1 ? compositeRgba(bg, WHITE) : bg;
  const effectiveFg = fg.a < 1 ? compositeRgba(fg, opaqueBg) : fg;
  const l1 = relativeLuminance(effectiveFg);
  const l2 = relativeLuminance(opaqueBg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/** WCAG 2.1 large text threshold: >= 18pt (24px), or bold (>= 700) >= 14pt (18.66px). */
export function isLargeText(fontSizePx?: number, fontWeight?: number): boolean {
  if (fontSizePx === undefined || !Number.isFinite(fontSizePx)) return false;
  if (fontSizePx >= 24) return true;
  return fontSizePx >= 18.66 && (fontWeight ?? 400) >= 700;
}

/** Evaluate a single foreground/background sample against WCAG 2.1 AA thresholds. */
export function checkContrastSample(sample: A11yContrastSample): A11yFinding | null {
  const fg = resolveColor(sample.foreground);
  const bg = resolveColor(sample.background);
  if (fg === null || bg === null) return null;
  const large = sample.largeText === true || isLargeText(sample.fontSizePx, sample.fontWeight);
  const required = large || sample.uiComponent === true ? 3.0 : 4.5;
  const ratio = contrastRatio(fg, bg);
  if (ratio >= required) return null;
  const kind = sample.uiComponent === true ? 'UI component' : large ? 'large text' : 'normal text';
  return {
    rule: 'a11y/contrast',
    selector: sample.selector,
    detail: `${ratio.toFixed(2)}:1 < ${required.toFixed(1)}:1 (${kind})`,
    fix: `Increase contrast between foreground and background to at least ${required.toFixed(1)}:1 (WCAG 2.1 AA ${kind}).`,
    amount: Math.max(1, Math.round((required - ratio) * 100)),
    ratio: Number(ratio.toFixed(2)),
    required,
  };
}

// ---- Lightweight HTML/JSX parser -------------------------------------------------------------------------------------

interface ParsedNode {
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly selector: string;
  readonly directText: string;
  readonly children: ParsedNode[];
  readonly explicitNode?: A11yNode;
}

function decodeEntities(text: string): string {
  return text
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&times;', '×')
    .replaceAll('&#215;', '×');
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && /\s/.test(raw[i] ?? '')) i++;
    if (i >= len || raw[i] === '/') break;
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(raw[i] ?? '')) i++;
    const name = raw.slice(nameStart, i).toLowerCase();
    if (name === '') { i++; continue; }
    while (i < len && /\s/.test(raw[i] ?? '')) i++;
    if (raw[i] !== '=') {
      attrs[name] = '';
      continue;
    }
    i++; // '='
    while (i < len && /\s/.test(raw[i] ?? '')) i++;
    const ch = raw[i];
    if (ch === '"' || ch === "'") {
      i++;
      const start = i;
      while (i < len && raw[i] !== ch) i++;
      attrs[name] = decodeEntities(raw.slice(start, i));
      if (i < len) i++;
    } else if (ch === '{') {
      i++;
      const start = i;
      let depth = 1;
      let quote: string | null = null;
      while (i < len && depth > 0) {
        const c = raw[i] ?? '';
        if (quote !== null) {
          if (c === '\\') { i += 2; continue; }
          if (c === quote) quote = null;
        } else if (c === '"' || c === "'" || c === '`') {
          quote = c;
        } else if (c === '{') {
          depth++;
        } else if (c === '}') {
          depth--;
          if (depth === 0) break;
        }
        i++;
      }
      const expr = raw.slice(start, i).trim();
      const unquoted = (expr.startsWith('"') && expr.endsWith('"')) || (expr.startsWith("'") && expr.endsWith("'"))
        ? expr.slice(1, -1)
        : expr;
      attrs[name] = unquoted;
      if (i < len) i++;
    } else {
      const start = i;
      while (i < len && !/[\s/>]/.test(raw[i] ?? '')) i++;
      attrs[name] = decodeEntities(raw.slice(start, i));
    }
  }
  return attrs;
}

function makeSelector(tag: string, attrs: Readonly<Record<string, string>>, siblingIndex: number): string {
  const id = attrs['id']?.trim();
  if (id) return `#${id}`;
  const cls = (attrs['class'] ?? attrs['classname'] ?? '').trim().split(/\s+/)[0];
  if (cls) return `${tag}.${cls}`;
  return siblingIndex > 1 ? `${tag}:nth-of-type(${siblingIndex})` : tag;
}

function findTagEnd(html: string, start: number): number {
  let i = start;
  let quote: string | null = null;
  let braceDepth = 0;
  while (i < html.length) {
    const ch = html[i] ?? '';
    if (quote !== null) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{') {
      braceDepth++;
    } else if (ch === '}' && braceDepth > 0) {
      braceDepth--;
    } else if (ch === '>' && braceDepth === 0) {
      return i;
    }
    i++;
  }
  return -1;
}

function parseHtml(html: string): ParsedNode[] {
  const root: { children: ParsedNode[]; textParts: string[]; counts: Map<string, number> } = {
    children: [], textParts: [], counts: new Map(),
  };
  const stack: Array<{ node?: ParsedNode; children: ParsedNode[]; textParts: string[]; counts: Map<string, number> }> = [root];
  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf('<', i);
    const textChunk = lt < 0 ? html.slice(i) : html.slice(i, lt);
    if (textChunk !== '') {
      stack[stack.length - 1]?.textParts.push(decodeEntities(textChunk));
    }
    if (lt < 0) break;

    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }
    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const end = html.indexOf('>', lt + 2);
      i = end < 0 ? len : end + 1;
      continue;
    }
    if (html.startsWith('</', lt)) {
      const end = html.indexOf('>', lt + 2);
      const closeTag = (end < 0 ? html.slice(lt + 2) : html.slice(lt + 2, end)).trim().toLowerCase();
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s]?.node?.tag === closeTag) {
          while (stack.length - 1 >= s) {
            const popped = stack.pop();
            if (popped?.node !== undefined) {
              Object.assign(popped.node, { directText: popped.textParts.join('') });
            }
          }
          break;
        }
      }
      i = end < 0 ? len : end + 1;
      continue;
    }

    const tagEnd = findTagEnd(html, lt + 1);
    if (tagEnd < 0) break;
    const rawInside = html.slice(lt + 1, tagEnd).trim();
    const tagMatch = /^([A-Za-z][A-Za-z0-9:-]*)/.exec(rawInside);
    if (tagMatch === null) { i = lt + 1; continue; }

    const tag = (tagMatch[1] ?? '').toLowerCase();
    const selfClosing = rawInside.endsWith('/') || VOID_TAGS.has(tag);
    const attrSlice = rawInside.slice(tag.length, rawInside.endsWith('/') ? -1 : undefined);
    const attrs = parseAttributes(attrSlice);
    const parent = stack[stack.length - 1];
    if (parent === undefined) break;
    const count = (parent.counts.get(tag) ?? 0) + 1;
    parent.counts.set(tag, count);
    const node: ParsedNode = {
      tag,
      attrs,
      selector: makeSelector(tag, attrs, count),
      directText: '',
      children: [],
    };
    parent.children.push(node);

    if (tag === 'script' || tag === 'style') {
      const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
      const rest = html.slice(tagEnd + 1);
      const closeHit = closeRe.exec(rest);
      i = closeHit === null ? len : tagEnd + 1 + closeHit.index + closeHit[0].length;
      continue;
    }

    if (!selfClosing) {
      stack.push({ node, children: node.children, textParts: [], counts: new Map() });
    }
    i = tagEnd + 1;
  }

  while (stack.length > 1) {
    const popped = stack.pop();
    if (popped?.node !== undefined) {
      Object.assign(popped.node, { directText: popped.textParts.join('') });
    }
  }
  return root.children;
}

function fromA11yNode(node: A11yNode, counts: Map<string, number>): ParsedNode {
  const tag = node.tag.toLowerCase();
  const count = (counts.get(tag) ?? 0) + 1;
  counts.set(tag, count);
  const attrs: Record<string, string> = {};
  if (node.id !== undefined) attrs['id'] = node.id;
  if (node.role !== undefined) attrs['role'] = node.role;
  if (node.ariaLabel !== undefined) attrs['aria-label'] = node.ariaLabel;
  if (node.ariaLabelledBy !== undefined) attrs['aria-labelledby'] = node.ariaLabelledBy;
  if (node.ariaHidden === true) attrs['aria-hidden'] = 'true';
  if (node.alt !== undefined) attrs['alt'] = node.alt;
  else if (node.hasAlt === true) attrs['alt'] = '';
  if (node.type !== undefined) attrs['type'] = node.type;
  if (node.href !== undefined) attrs['href'] = node.href;
  if (node.value !== undefined) attrs['value'] = node.value;
  if (node.title !== undefined) attrs['title'] = node.title;
  if (node.forId !== undefined) attrs['for'] = node.forId;
  if (node.tabIndex !== undefined) attrs['tabindex'] = String(node.tabIndex);
  if (node.clickable === true) attrs['onclick'] = 'true';
  if (node.disabled === true) attrs['disabled'] = '';
  if (node.hidden === true) attrs['hidden'] = '';
  if (node.dismissControl === true) attrs['data-dismiss'] = 'true';

  const childCounts = new Map<string, number>();
  return {
    tag,
    attrs,
    selector: node.selector ?? makeSelector(tag, attrs, count),
    directText: node.text ?? '',
    children: (node.children ?? []).map((child) => fromA11yNode(child, childCounts)),
    explicitNode: node,
  };
}

// ---- Inline CSS parsing ----------------------------------------------------------------------------------------------

interface InlineStyle {
  readonly color?: RgbaColor;
  readonly background?: RgbaColor;
  readonly fontSizePx?: number;
  readonly fontWeight?: number;
  readonly opacity?: number;
  readonly hidden?: boolean;
}

function parseFontSize(raw: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)(px|pt|rem|em)$/i.exec(raw.trim());
  if (m === null) return undefined;
  const val = Number(m[1]);
  const unit = (m[2] ?? '').toLowerCase();
  if (!Number.isFinite(val)) return undefined;
  if (unit === 'px') return val;
  if (unit === 'pt') return (val * 96) / 72;
  return val * 16;
}

function parseFontWeight(raw: string): number | undefined {
  const v = raw.trim().toLowerCase();
  if (v === 'bold' || v === 'bolder') return 700;
  if (v === 'normal' || v === 'lighter') return 400;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function extractColorFromBackground(raw: string): RgbaColor | undefined {
  if (/gradient\(|url\(/i.test(raw)) return undefined;
  const tokens = raw.match(/rgba?\([^)]+\)|#[0-9a-f]{3,8}\b|[a-z]+/gi) ?? [];
  for (const token of tokens) {
    const parsed = parseCssColor(token);
    if (parsed !== null) return parsed;
  }
  return undefined;
}

function parseInlineStyle(styleAttr: string | undefined): InlineStyle {
  if (styleAttr === undefined || styleAttr.trim() === '') return {};
  let color: RgbaColor | undefined;
  let background: RgbaColor | undefined;
  let fontSizePx: number | undefined;
  let fontWeight: number | undefined;
  let opacity: number | undefined;
  let hidden = false;

  for (const decl of styleAttr.split(';')) {
    const colon = decl.indexOf(':');
    if (colon < 0) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const val = decl.slice(colon + 1).replace(/!important\s*$/i, '').trim();
    if (prop === 'color') {
      const parsed = parseCssColor(val);
      if (parsed !== null) color = parsed;
    } else if (prop === 'background-color') {
      const parsed = parseCssColor(val);
      if (parsed !== null) background = parsed;
    } else if (prop === 'background') {
      const parsed = extractColorFromBackground(val);
      if (parsed !== undefined) background = parsed;
    } else if (prop === 'font-size') {
      fontSizePx = parseFontSize(val) ?? fontSizePx;
    } else if (prop === 'font-weight') {
      fontWeight = parseFontWeight(val) ?? fontWeight;
    } else if (prop === 'font') {
      if (/\bbold\b|\b[7-9]00\b/i.test(val)) fontWeight = 700;
      const sizeHit = /(\d+(?:\.\d+)?(?:px|pt|rem|em))\b/i.exec(val);
      if (sizeHit?.[1] !== undefined) fontSizePx = parseFontSize(sizeHit[1]) ?? fontSizePx;
    } else if (prop === 'opacity') {
      const o = Number(val);
      if (Number.isFinite(o)) opacity = clamp(o, 0, 1);
    } else if ((prop === 'display' && val.toLowerCase() === 'none')
      || (prop === 'visibility' && val.toLowerCase() === 'hidden')) {
      hidden = true;
    }
  }

  return {
    ...(color !== undefined ? { color } : {}),
    ...(background !== undefined ? { background } : {}),
    ...(fontSizePx !== undefined ? { fontSizePx } : {}),
    ...(fontWeight !== undefined ? { fontWeight } : {}),
    ...(opacity !== undefined ? { opacity } : {}),
    ...(hidden ? { hidden } : {}),
  };
}

// ---- Tree helpers & rule evaluation ----------------------------------------------------------------------------------

interface TreeIndex {
  readonly idText: ReadonlyMap<string, string>;
  readonly labelForText: ReadonlyMap<string, string>;
}

function isHiddenByAttrOrStyle(node: ParsedNode, style: InlineStyle): boolean {
  if ('hidden' in node.attrs || style.hidden === true) return true;
  return node.explicitNode?.hidden === true;
}

function isAriaHidden(node: ParsedNode): boolean {
  return (node.attrs['aria-hidden'] ?? '').toLowerCase() === 'true';
}

function rawTextOf(node: ParsedNode): string {
  const parts: string[] = [];
  if (node.directText.trim() !== '') parts.push(node.directText.trim());
  for (const child of node.children) {
    const t = rawTextOf(child);
    if (t !== '') parts.push(t);
  }
  return parts.join(' ').trim();
}

function visibleDescendantName(node: ParsedNode): string {
  const parts: string[] = [];
  if (node.directText.trim() !== '') parts.push(node.directText.trim());
  for (const child of node.children) {
    if (isAriaHidden(child) || 'hidden' in child.attrs) continue;
    if (child.tag === 'img') {
      const alt = child.attrs['alt']?.trim() ?? '';
      if (alt !== '') parts.push(alt);
      continue;
    }
    if (child.tag === 'svg') {
      const label = child.attrs['aria-label']?.trim() ?? '';
      if (label !== '') { parts.push(label); continue; }
      const titleNode = child.children.find((c) => c.tag === 'title');
      const titleText = titleNode ? rawTextOf(titleNode) : '';
      if (titleText !== '') parts.push(titleText);
      continue;
    }
    const childAria = child.attrs['aria-label']?.trim() ?? '';
    if (childAria !== '') {
      parts.push(childAria);
      continue;
    }
    const nested = visibleDescendantName(child);
    if (nested !== '') parts.push(nested);
  }
  return parts.join(' ').trim();
}

function buildIndex(nodes: readonly ParsedNode[]): TreeIndex {
  const idText = new Map<string, string>();
  const labelForText = new Map<string, string>();
  const visit = (node: ParsedNode): void => {
    const id = node.attrs['id']?.trim();
    if (id) idText.set(id, rawTextOf(node));
    if (node.tag === 'label') {
      const target = (node.attrs['for'] ?? node.attrs['htmlfor'] ?? '').trim();
      const text = visibleDescendantName(node);
      if (target && text) {
        const prev = labelForText.get(target);
        labelForText.set(target, prev ? `${prev} ${text}` : text);
      }
    }
    for (const child of node.children) visit(child);
  };
  for (const n of nodes) visit(n);
  return { idText, labelForText };
}

function resolveAriaLabelledBy(attr: string | undefined, index: TreeIndex): string {
  if (attr === undefined || attr.trim() === '') return '';
  return attr
    .trim()
    .split(/\s+/)
    .map((id) => index.idText.get(id)?.trim() ?? '')
    .filter((t) => t !== '')
    .join(' ');
}

function parseTabIndex(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw.trim());
  return Number.isInteger(n) ? n : undefined;
}

function isNativeInteractive(node: ParsedNode): boolean {
  if (node.tag === 'button' || node.tag === 'select' || node.tag === 'textarea' || node.tag === 'summary') return true;
  if (node.tag === 'a') return 'href' in node.attrs;
  if (node.tag === 'input') return (node.attrs['type'] ?? 'text').toLowerCase() !== 'hidden';
  return false;
}

function isInteractiveControl(node: ParsedNode): boolean {
  if (isNativeInteractive(node)) return true;
  const ariaAttr = (node.attrs['role'] ?? '').toLowerCase();
  return INTERACTIVE_WIDGETS.has(ariaAttr);
}

function isFocusable(node: ParsedNode, style: InlineStyle): boolean {
  if (isHiddenByAttrOrStyle(node, style) || isAriaHidden(node) || 'disabled' in node.attrs) return false;
  const tabIndex = parseTabIndex(node.attrs['tabindex']);
  if (tabIndex !== undefined) return tabIndex >= 0;
  return isNativeInteractive(node);
}

function accessibleNameOfControl(node: ParsedNode, ancestors: readonly ParsedNode[], index: TreeIndex): string {
  const ariaLabel = node.attrs['aria-label']?.trim() ?? '';
  if (ariaLabel !== '') return ariaLabel;
  const labelledBy = resolveAriaLabelledBy(node.attrs['aria-labelledby'], index);
  if (labelledBy !== '') return labelledBy;

  if (node.tag === 'img') return node.attrs['alt']?.trim() ?? '';

  if (node.tag === 'input' || node.tag === 'select' || node.tag === 'textarea') {
    const type = (node.attrs['type'] ?? 'text').toLowerCase();
    if (node.tag === 'input' && (type === 'submit' || type === 'reset' || type === 'button')) {
      const val = node.attrs['value']?.trim() ?? '';
      if (val !== '') return val;
    }
    if (node.tag === 'input' && type === 'image') {
      const alt = node.attrs['alt']?.trim() ?? '';
      if (alt !== '') return alt;
    }
    const id = node.attrs['id']?.trim();
    if (id) {
      const forLabel = index.labelForText.get(id) ?? '';
      if (forLabel !== '') return forLabel;
    }
    const wrappingLabel = ancestors.toReversed().find((a) => a.tag === 'label');
    if (wrappingLabel !== undefined) {
      const labelText = visibleDescendantName(wrappingLabel);
      if (labelText !== '') return labelText;
    }
    return '';
  }

  return visibleDescendantName(node);
}

function hasFocusableCloseControl(dialog: ParsedNode, ancestors: readonly ParsedNode[], index: TreeIndex): boolean {
  const visit = (node: ParsedNode, path: readonly ParsedNode[]): boolean => {
    const style = parseInlineStyle(node.attrs['style']);
    if (isHiddenByAttrOrStyle(node, style) || isAriaHidden(node)) return false;
    if (node !== dialog && isFocusable(node, style)) {
      const hasDismissAttr = 'data-close' in node.attrs || 'data-dismiss' in node.attrs;
      const name = accessibleNameOfControl(node, path, index) || node.attrs['title']?.trim() || rawTextOf(node);
      if (hasDismissAttr || CLOSE_LABEL_RE.test(name.trim())) return true;
    }
    const nextPath = [...path, node];
    return node.children.some((child) => visit(child, nextPath));
  };
  return visit(dialog, ancestors);
}

interface WalkContext {
  readonly ancestors: readonly ParsedNode[];
  readonly interactiveAncestor: ParsedNode | null;
  readonly inheritedBg: RgbaColor | null;
  readonly effectiveOpacity: number;
  readonly inheritedFontSizePx: number | undefined;
  readonly inheritedFontWeight: number | undefined;
  readonly skipContrast: boolean;
}

function auditTree(
  nodes: readonly ParsedNode[],
  index: TreeIndex,
  defaultBg: RgbaColor | null,
  skipContrast: boolean,
  findings: A11yFinding[],
): void {
  const walk = (node: ParsedNode, ctx: WalkContext): void => {
    const style = parseInlineStyle(node.attrs['style']);
    if (isHiddenByAttrOrStyle(node, style)) return;

    const ariaHidden = isAriaHidden(node);
    const ariaAttr = (node.attrs['role'] ?? '').toLowerCase();
    const explicit = node.explicitNode;

    const ownOpacity = explicit?.opacity ?? style.opacity ?? 1;
    const effectiveOpacity = ctx.effectiveOpacity * clamp(ownOpacity, 0, 1);

    const ownBg = (explicit?.background !== undefined ? parseCssColor(explicit.background) : null)
      ?? style.background
      ?? null;
    const resolvedBg = ownBg !== null
      ? (ownBg.a < 1 && ctx.inheritedBg !== null ? compositeRgba(ownBg, ctx.inheritedBg) : ownBg)
      : ctx.inheritedBg;

    const fontSizePx = explicit?.fontSizePx ?? style.fontSizePx ?? ctx.inheritedFontSizePx;
    const fontWeight = explicit?.fontWeight ?? style.fontWeight ?? ctx.inheritedFontWeight;

    // Rule 1: a11y/contrast
    if (!ctx.skipContrast && !ariaHidden && effectiveOpacity > 0) {
      const rawFg = (explicit?.foreground !== undefined ? parseCssColor(explicit.foreground) : null)
        ?? style.color
        ?? null;
      const hasOwnContent = node.directText.trim() !== '' || explicit?.foreground !== undefined || explicit?.uiComponent === true;
      if (rawFg !== null && resolvedBg !== null && hasOwnContent && rawFg.a > 0) {
        const effectiveFg: RgbaColor = { ...rawFg, a: rawFg.a * effectiveOpacity };
        const finding = checkContrastSample({
          selector: node.selector,
          foreground: effectiveFg,
          background: resolvedBg,
          ...(fontSizePx !== undefined ? { fontSizePx } : {}),
          ...(fontWeight !== undefined ? { fontWeight } : {}),
          ...(explicit?.largeText !== undefined ? { largeText: explicit.largeText } : {}),
          ...(explicit?.uiComponent !== undefined ? { uiComponent: explicit.uiComponent } : {}),
        });
        if (finding !== null) findings.push(finding);
      }
    }

    // Rule 2: a11y/missing-label
    if (!ariaHidden) {
      if (node.tag === 'img' || ariaAttr === 'img') {
        const decorative = ariaAttr === 'presentation' || ariaAttr === 'none'
          || (node.tag === 'img' && 'alt' in node.attrs && (node.attrs['alt'] ?? '') === '');
        if (!decorative) {
          const name = accessibleNameOfControl(node, ctx.ancestors, index);
          if (name === '') {
            findings.push({
              rule: 'a11y/missing-label',
              selector: node.selector,
              detail: 'non-decorative <img> is missing non-empty alt text or ARIA label',
              fix: 'Add descriptive alt="..." text, or mark decorative images with alt="" / aria-hidden="true" / role="presentation".',
              amount: 100,
            });
          }
        }
      } else if (node.tag === 'button' || ariaAttr === 'button') {
        const name = accessibleNameOfControl(node, ctx.ancestors, index);
        if (name === '') {
          findings.push({
            rule: 'a11y/missing-label',
            selector: node.selector,
            detail: `<${node.tag}> button has no accessible name (missing text, aria-label, or aria-labelledby)`,
            fix: 'Add visible button text, aria-label="...", or aria-labelledby="...".',
            amount: 100,
          });
        }
      } else if (node.tag === 'a' && ('href' in node.attrs || ariaAttr === 'link' || 'onclick' in node.attrs)) {
        const name = accessibleNameOfControl(node, ctx.ancestors, index);
        if (name === '') {
          findings.push({
            rule: 'a11y/missing-label',
            selector: node.selector,
            detail: '<a> link has no accessible name (missing text, aria-label, or labelled child)',
            fix: 'Add visible link text, aria-label="...", or non-empty alt text on a child image.',
            amount: 100,
          });
        }
      } else if (node.tag === 'select' || node.tag === 'textarea'
        || (node.tag === 'input' && (node.attrs['type'] ?? 'text').toLowerCase() !== 'hidden')) {
        const name = accessibleNameOfControl(node, ctx.ancestors, index);
        if (name === '') {
          findings.push({
            rule: 'a11y/missing-label',
            selector: node.selector,
            detail: `<${node.tag}> control has no associated <label>, aria-label, or aria-labelledby`,
            fix: 'Associate a <label for="..."> element, wrap in <label>, or add aria-label="...".',
            amount: 100,
          });
        }
      }
    }

    // Rule 3: a11y/keyboard-trap
    const tabIndex = parseTabIndex(node.attrs['tabindex']);
    if (tabIndex !== undefined && tabIndex > 0) {
      findings.push({
        rule: 'a11y/keyboard-trap',
        selector: node.selector,
        detail: `positive tabindex="${tabIndex}" disrupts natural keyboard tab order`,
        fix: 'Remove positive tabindex; use tabindex="0" or native interactive elements in DOM order.',
        amount: 80 + tabIndex,
      });
    }

    const hasClick = 'onclick' in node.attrs || explicit?.clickable === true;
    if (hasClick && !isNativeInteractive(node)) {
      const missing: string[] = [];
      if (!INTERACTIVE_WIDGETS.has(ariaAttr)) missing.push('interactive role');
      if (tabIndex !== 0) missing.push('tabIndex="0"');
      if (explicit?.hasKeyboardHandler === false) missing.push('keyboard handler');
      if (missing.length > 0) {
        findings.push({
          rule: 'a11y/keyboard-trap',
          selector: node.selector,
          detail: `clickable non-interactive <${node.tag}> is unreachable by keyboard (missing ${missing.join(' and ')})`,
          fix: 'Use a native <button type="button"> or add role="button", tabIndex="0", and Enter/Space handling.',
          amount: 100,
        });
      }
    }

    const isDialog = !ariaHidden && (node.tag === 'dialog' || ariaAttr === 'dialog' || ariaAttr === 'alertdialog');
    if (isDialog && !hasFocusableCloseControl(node, ctx.ancestors, index)) {
      findings.push({
        rule: 'a11y/keyboard-trap',
        selector: node.selector,
        detail: `${node.tag === 'dialog' ? '<dialog>' : `role="${ariaAttr}"`} modal has no focusable close or cancel control`,
        fix: 'Include a keyboard-focusable <button> (e.g. "Close" or "Cancel") and handle Escape to exit the dialog.',
        amount: 120,
      });
    }

    const interactive = isInteractiveControl(node);
    if (interactive && ctx.interactiveAncestor !== null) {
      findings.push({
        rule: 'a11y/keyboard-trap',
        selector: node.selector,
        detail: `nested interactive <${node.tag}> inside <${ctx.interactiveAncestor.tag}> creates a focus/activation trap`,
        fix: `Move <${node.tag}> out of <${ctx.interactiveAncestor.tag}> so interactive controls are siblings.`,
        amount: 110,
      });
    }

    const nextCtx: WalkContext = {
      ancestors: [...ctx.ancestors, node],
      interactiveAncestor: interactive ? node : ctx.interactiveAncestor,
      inheritedBg: resolvedBg,
      effectiveOpacity,
      inheritedFontSizePx: fontSizePx,
      inheritedFontWeight: fontWeight,
      skipContrast: ctx.skipContrast,
    };
    for (const child of node.children) walk(child, nextCtx);
  };

  const rootCtx: WalkContext = {
    ancestors: [],
    interactiveAncestor: null,
    inheritedBg: defaultBg,
    effectiveOpacity: 1,
    inheritedFontSizePx: undefined,
    inheritedFontWeight: undefined,
    skipContrast,
  };
  for (const node of nodes) walk(node, rootCtx);
}

/** Run all deterministic WCAG 2.1 checks (`a11y/contrast`, `a11y/missing-label`, `a11y/keyboard-trap`). */
export function checkA11y(snapshot: A11ySnapshot, options: A11yOptions = {}): A11yReport {
  const findings: A11yFinding[] = [];
  const defaultBg = snapshot.defaultBackground !== undefined ? resolveColor(snapshot.defaultBackground) : null;

  for (const sample of snapshot.contrastSamples ?? []) {
    const f = checkContrastSample(sample);
    if (f !== null) findings.push(f);
  }

  if (snapshot.html !== undefined && snapshot.html.trim() !== '') {
    const parsed = parseHtml(snapshot.html);
    auditTree(parsed, buildIndex(parsed), defaultBg, options.skipHtmlContrast === true, findings);
  }

  if (snapshot.nodes !== undefined && snapshot.nodes.length > 0) {
    const counts = new Map<string, number>();
    const converted = snapshot.nodes.map((n) => fromA11yNode(n, counts));
    auditTree(converted, buildIndex(converted), defaultBg, false, findings);
  }

  const counts: Record<A11yRule, number> = {
    'a11y/contrast': 0,
    'a11y/missing-label': 0,
    'a11y/keyboard-trap': 0,
  };
  for (const f of findings) counts[f.rule] += 1;

  return { ok: findings.length === 0, findings, counts };
}
