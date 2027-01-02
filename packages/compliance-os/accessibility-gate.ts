// Deterministic WCAG 2.2 AA static auditor for HTML, JSX, TSX and CSS plus exact WCAG relative-luminance contrast checks.
import { blank, lexJs, lineAt, lineStarts } from '../scan/scan.api.ts';
import { finder, oneOf, readConfig, rows } from './finding.ts';
import type { Finding, SourceFile } from './finding.ts';

export const A11Y_GATE_SCHEMA = 'siso.a11y-gate/1';

export type A11yLevel = 'AA' | 'AAA';
export type A11yTextSize = 'normal' | 'large' | 'ui';

export interface RgbColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export interface A11yColorPair {
  readonly name: string;
  readonly foreground: string;
  readonly background: string;
  readonly size: A11yTextSize;
}

export interface A11yGateConfig {
  readonly schema: typeof A11Y_GATE_SCHEMA;
  readonly level: A11yLevel;
  readonly colorPairs: readonly A11yColorPair[];
  readonly tokens: Readonly<Record<string, string>>;
}

export const DEFAULT_A11Y_CONFIG: A11yGateConfig = {
  schema: A11Y_GATE_SCHEMA,
  level: 'AA',
  colorPairs: [],
  tokens: {},
};

const LEVELS = ['AA', 'AAA'] as const;
const TEXT_SIZES = ['normal', 'large', 'ui'] as const;
const PAIR_NAME = /^[\w$.:/ -]{1,128}$/;
const COLOR_TEXT = /^[^\n\r]{1,64}$/;
const TOKEN_KEY = /^--[a-zA-Z0-9_-]{1,64}$/;
const find = finder('Fix the accessibility violation to satisfy WCAG 2.2 AA.');

const NAMED_COLORS: Readonly<Record<string, RgbColor>> = {
  black: { r: 0, g: 0, b: 0 },
  white: { r: 255, g: 255, b: 255 },
  red: { r: 255, g: 0, b: 0 },
  green: { r: 0, g: 128, b: 0 },
  blue: { r: 0, g: 0, b: 255 },
  yellow: { r: 255, g: 255, b: 0 },
  gray: { r: 128, g: 128, b: 128 },
  grey: { r: 128, g: 128, b: 128 },
  lightgray: { r: 211, g: 211, b: 211 },
  lightgrey: { r: 211, g: 211, b: 211 },
  darkgray: { r: 169, g: 169, b: 169 },
  darkgrey: { r: 169, g: 169, b: 169 },
  silver: { r: 192, g: 192, b: 192 },
  navy: { r: 0, g: 0, b: 128 },
  teal: { r: 0, g: 128, b: 128 },
  maroon: { r: 128, g: 0, b: 0 },
  purple: { r: 128, g: 0, b: 128 },
  orange: { r: 255, g: 165, b: 0 },
};

function parseChannel(token: string): number | null {
  const trimmed = token.trim();
  if (trimmed.endsWith('%')) {
    const pct = Number(trimmed.slice(0, -1));
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
    return (pct / 100) * 255;
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0 || n > 255) return null;
  return n;
}

function parseOpaqueAlpha(token: string): boolean {
  const trimmed = token.trim();
  if (trimmed.endsWith('%')) return Number(trimmed.slice(0, -1)) === 100;
  return Number(trimmed) === 1;
}

/** Parses opaque hex (#RGB, #RRGGBB, #RGBA/#RRGGBBAA with full alpha), rgb()/rgba() or basic CSS named colors. */
export function parseColor(input: string): RgbColor | null {
  const raw = input.trim().toLowerCase();
  if (raw === '') return null;
  const named = NAMED_COLORS[raw];
  if (named !== undefined) return named;
  if (raw.startsWith('#')) {
    const hex = raw.slice(1);
    if (/^[0-9a-f]{3}$/.test(hex)) {
      return {
        r: Number.parseInt((hex[0] ?? '0') + (hex[0] ?? '0'), 16),
        g: Number.parseInt((hex[1] ?? '0') + (hex[1] ?? '0'), 16),
        b: Number.parseInt((hex[2] ?? '0') + (hex[2] ?? '0'), 16),
      };
    }
    if (/^[0-9a-f]{4}$/.test(hex)) {
      if (hex[3] !== 'f') return null;
      return {
        r: Number.parseInt((hex[0] ?? '0') + (hex[0] ?? '0'), 16),
        g: Number.parseInt((hex[1] ?? '0') + (hex[1] ?? '0'), 16),
        b: Number.parseInt((hex[2] ?? '0') + (hex[2] ?? '0'), 16),
      };
    }
    if (/^[0-9a-f]{6}$/.test(hex)) {
      return {
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
      };
    }
    if (/^[0-9a-f]{8}$/.test(hex)) {
      if (hex.slice(6, 8) !== 'ff') return null;
      return {
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
      };
    }
    return null;
  }
  const rgbMatch = /^rgba?\(\s*([^)]+)\s*\)$/.exec(raw);
  if (rgbMatch === null) return null;
  const inner = (rgbMatch[1] ?? '').trim();
  const slashParts = inner.split('/');
  if (slashParts.length > 2) return null;
  if (slashParts.length === 2 && !parseOpaqueAlpha(slashParts[1] ?? '')) return null;
  const body = (slashParts[0] ?? '').trim();
  const parts = body.includes(',') ? body.split(',') : body.split(/\s+/);
  if (parts.length !== 3 && parts.length !== 4) return null;
  if (parts.length === 4 && (slashParts.length === 2 || !parseOpaqueAlpha(parts[3] ?? ''))) return null;
  const r = parseChannel(parts[0] ?? '');
  const g = parseChannel(parts[1] ?? '');
  const b = parseChannel(parts[2] ?? '');
  if (r === null || g === null || b === null) return null;
  return { r, g, b };
}

function linearizeChannel(channel8Bit: number): number {
  const srgb = channel8Bit / 255;
  return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

/** Exact WCAG 2.2 relative luminance in [0, 1]. */
export function relativeLuminance(color: RgbColor): number {
  return 0.2126 * linearizeChannel(color.r) + 0.7152 * linearizeChannel(color.g) + 0.0722 * linearizeChannel(color.b);
}

/** Exact WCAG 2.2 contrast ratio in [1, 21], or null if either color is not a valid opaque color. */
export function contrastRatio(foreground: string, background: string): number | null {
  const fg = parseColor(foreground);
  const bg = parseColor(background);
  if (fg === null || bg === null) return null;
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function minContrastFor(level: A11yLevel, size: A11yTextSize): number {
  if (level === 'AAA') return size === 'normal' ? 7.0 : 4.5;
  return size === 'normal' ? 4.5 : 3.0;
}

/** Parses and validates a `siso.a11y-gate/1` configuration object. */
export function parseA11yConfig(raw: unknown): { readonly value: A11yGateConfig; readonly findings: readonly Finding[] } {
  const pairKeys = ['name', 'foreground', 'background', 'size'];
  const read = readConfig(raw, 'a11y/config', ['schema', 'level', 'colorPairs', 'tokens'], (s, o): A11yGateConfig => {
    const schema = s.str(o, 'schema', '', /^siso\.a11y-gate\/1$/);
    const level = o['level'] === undefined ? 'AA' : oneOf(s, o, 'level', '', LEVELS);
    const colorPairs =
      o['colorPairs'] === undefined
        ? []
        : rows(s, o, 'colorPairs', pairKeys, (r, at): A11yColorPair => ({
            name: s.str(r, 'name', at, PAIR_NAME),
            foreground: s.str(r, 'foreground', at, COLOR_TEXT),
            background: s.str(r, 'background', at, COLOR_TEXT),
            size: r['size'] === undefined ? 'normal' : oneOf(s, r, 'size', at, TEXT_SIZES),
          }));
    const rawTokens = o['tokens'];
    const tokens: Record<string, string> = {};
    if (rawTokens !== undefined) {
      if (typeof rawTokens !== 'object' || rawTokens === null || Array.isArray(rawTokens)) {
        s.problems.push('tokens: must be an object mapping CSS --variables to colors');
      } else {
        for (const [k, v] of Object.entries(rawTokens)) {
          if (!TOKEN_KEY.test(k)) s.problems.push(`tokens.${k}: key must match ${TOKEN_KEY.source}`);
          else if (typeof v !== 'string' || !COLOR_TEXT.test(v)) s.problems.push(`tokens.${k}: value must be a color string`);
          else tokens[k] = v;
        }
      }
    }
    return {
      schema: schema === A11Y_GATE_SCHEMA ? A11Y_GATE_SCHEMA : A11Y_GATE_SCHEMA,
      level,
      colorPairs,
      tokens,
    };
  });
  return read;
}

// --- Tag scanner (O(n), handles JSX expressions with `>` and quoted attributes) ------------------------------------

interface ParsedAttr {
  readonly name: string;
  /** Lowercased attribute name for case-insensitive matching. */
  readonly lower: string;
  /** Raw attribute value text (without outer quotes or braces), or null for boolean attributes. */
  readonly raw: string | null;
  /** Unquoted string literal value if statically known, or null for dynamic expressions / boolean attrs. */
  readonly literal: string | null;
  readonly isDynamic: boolean;
  /** Inner slice bounds inside the scanned text for JSX braced expressions, or null otherwise. */
  readonly exprStart: number | null;
  readonly exprEnd: number | null;
}

interface ScannedHost {
  readonly name: string;
  readonly lower: string;
  readonly selfClosing: boolean;
  readonly attrs: ReadonlyMap<string, ParsedAttr>;
  /** Inner content bounds for non-self-closing tags with a matching closing tag. */
  innerStart: number;
  innerEnd: number;
  readonly isListbox: boolean;
}

interface ScannedTag extends ScannedHost {
  readonly start: number;
  readonly end: number;
  /** Whether this tag is nested inside a `<label>` element. */
  readonly insideLabel: boolean;
  /** Whether this tag is nested inside an element with `role="listbox"`. */
  readonly insideListbox: boolean;
  /** Enclosing JSX host element when this tag is a root element of its `render={...}` prop. */
  readonly renderHost: ScannedHost | null;
}

interface ScanMarkupResult {
  readonly tags: readonly ScannedTag[];
  /** True when the file contains a `role="combobox"` element or an element with `aria-activedescendant`. */
  readonly hasComboboxControl: boolean;
}

const INTRINSIC_HTML = new Set([
  'html',
  'body',
  'main',
  'img',
  'button',
  'a',
  'input',
  'select',
  'textarea',
  'label',
  'div',
  'span',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'style',
  'svg',
  'title',
]);

const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function blankMarkupComments(raw: string, isJsx: boolean): string {
  if (!isJsx) return raw.replaceAll(/<!--[\s\S]*?-->/g, (m) => blank(m));
  const lexed = lexJs(raw, true);
  let out = raw;
  for (let i = 0; i + 1 < lexed.comments.length; i += 2) {
    const start = lexed.comments[i] ?? 0;
    const end = lexed.comments[i + 1] ?? 0;
    out = out.slice(0, start) + blank(out.slice(start, end)) + out.slice(end);
  }
  return out.replaceAll(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, (m) => blank(m));
}

function skipWs(text: string, from: number, end: number): number {
  let i = from;
  while (i < end && /\s/.test(text[i] ?? '')) i++;
  return i;
}

function scanQuoted(text: string, open: number, end: number): number {
  const quote = text[open];
  let i = open + 1;
  while (i < end) {
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    i++;
  }
  return end;
}

function scanBraced(text: string, open: number, end: number): number {
  let depth = 0;
  let i = open;
  while (i < end) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      i = scanQuoted(text, i, end);
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i + 1;
    i++;
  }
  return end;
}

const SPREAD_LABEL_KEYS: Readonly<Record<string, 'aria-label' | 'aria-labelledby'>> = {
  'aria-label': 'aria-label',
  arialabel: 'aria-label',
  'aria-labelledby': 'aria-labelledby',
  arialabelledby: 'aria-labelledby',
};

const EMPTY_JS_LITERAL_RE = /^(?:undefined|null|false)$/;

function parseJsxExprValue(rawExpr: string): { readonly raw: string; readonly literal: string | null; readonly isDynamic: boolean } {
  const expr = rawExpr.trim();
  if (expr === '' || EMPTY_JS_LITERAL_RE.test(expr)) {
    return { raw: expr, literal: '', isDynamic: false };
  }
  const strMatch = /^(?:'([^'\\]*)'|"([^"\\]*)"|`([^`\\${}]*)`)$/.exec(expr);
  if (strMatch !== null) {
    const literal = strMatch[1] ?? strMatch[2] ?? strMatch[3] ?? '';
    return { raw: expr, literal, isDynamic: false };
  }
  return { raw: expr, literal: null, isDynamic: true };
}

function splitTopLevel(text: string, sep: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      i = scanQuoted(text, i, text.length) - 1;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}' && braceDepth > 0) braceDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === sep && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function scanBalancedJsParen(text: string, open: number): number {
  let depth = 1;
  let j = open + 1;
  while (j < text.length && depth > 0) {
    const ch = text[j];
    if (ch === '"' || ch === "'" || ch === '`') {
      j = scanQuoted(text, j, text.length);
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    j++;
  }
  return depth === 0 ? j : -1;
}

function scanBalancedAngles(text: string, open: number): number {
  let depth = 1;
  let j = open + 1;
  while (j < text.length && depth > 0) {
    const ch = text[j];
    if (ch === '"' || ch === "'" || ch === '`') {
      j = scanQuoted(text, j, text.length);
      continue;
    }
    if (ch === '<') depth++;
    else if (ch === '>') depth--;
    j++;
  }
  return depth === 0 ? j : -1;
}

function extractSpreadObjectBodies(spreadExpr: string): string[] {
  const trimmed = spreadExpr.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}') && scanBraced(trimmed, 0, trimmed.length) === trimmed.length) {
    return [trimmed.slice(1, -1)];
  }
  const calleeMatch = /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*(?:\?\.)?\s*/.exec(trimmed);
  if (calleeMatch === null) return [];
  let p = calleeMatch[0].length;
  if (trimmed[p] === '<') {
    const afterAngles = scanBalancedAngles(trimmed, p);
    if (afterAngles === -1) return [];
    p = skipWs(trimmed, afterAngles, trimmed.length);
  }
  if (trimmed[p] !== '(' || scanBalancedJsParen(trimmed, p) !== trimmed.length) return [];
  const bodies: string[] = [];
  for (const arg of splitTopLevel(trimmed.slice(p + 1, -1), ',')) {
    const item = arg.trim();
    if (item.startsWith('{') && item.endsWith('}') && scanBraced(item, 0, item.length) === item.length) {
      bodies.push(item.slice(1, -1));
    }
  }
  return bodies;
}

function findPropColon(entry: string): number {
  let bracketDepth = 0;
  for (let i = 0; i < entry.length; i++) {
    const ch = entry[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      i = scanQuoted(entry, i, entry.length) - 1;
      continue;
    }
    if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === ':' && bracketDepth === 0) return i;
  }
  return -1;
}

function normalizeSpreadPropKey(rawKey: string): 'aria-label' | 'aria-labelledby' | null {
  const key = rawKey.trim();
  if (key.startsWith('[') && key.endsWith(']')) {
    const inner = key.slice(1, -1).trim();
    const quoted = /^(?:'([^'\\]*)'|"([^"\\]*)")$/.exec(inner);
    if (quoted === null) return null;
    return SPREAD_LABEL_KEYS[(quoted[1] ?? quoted[2] ?? '').toLowerCase()] ?? null;
  }
  const quoted = /^(?:'([^'\\]*)'|"([^"\\]*)")$/.exec(key);
  const unquoted = quoted !== null ? (quoted[1] ?? quoted[2] ?? '') : key;
  return SPREAD_LABEL_KEYS[unquoted.toLowerCase()] ?? null;
}

function extractSpreadLabelAttrs(spreadText: string, attrs: Map<string, ParsedAttr>): void {
  const inner = spreadText.trim();
  if (!inner.startsWith('...')) return;
  for (const objBody of extractSpreadObjectBodies(inner.slice(3))) {
    for (const entry of splitTopLevel(objBody, ',')) {
      const trimmed = entry.trim();
      if (trimmed === '' || trimmed.startsWith('...')) continue;
      const colonIdx = findPropColon(trimmed);
      if (colonIdx === -1) {
        if (!/^[A-Za-z_$][\w$]*$/.test(trimmed)) continue;
        const mapped = SPREAD_LABEL_KEYS[trimmed.toLowerCase()];
        if (mapped !== undefined) {
          attrs.set(mapped, {
            name: trimmed,
            lower: mapped,
            raw: trimmed,
            literal: null,
            isDynamic: true,
            exprStart: null,
            exprEnd: null,
          });
        }
        continue;
      }
      const mapped = normalizeSpreadPropKey(trimmed.slice(0, colonIdx));
      if (mapped === null) continue;
      const parsed = parseJsxExprValue(trimmed.slice(colonIdx + 1));
      attrs.set(mapped, {
        name: mapped,
        lower: mapped,
        raw: parsed.raw,
        literal: parsed.literal,
        isDynamic: parsed.isDynamic,
        exprStart: null,
        exprEnd: null,
      });
    }
  }
}

function parseAttributes(text: string, start: number, end: number, isJsx: boolean): ReadonlyMap<string, ParsedAttr> {
  const attrs = new Map<string, ParsedAttr>();
  let i = start;
  while (i < end) {
    i = skipWs(text, i, end);
    if (i >= end) break;
    if (isJsx && text[i] === '{') {
      const braceEnd = scanBraced(text, i, end);
      extractSpreadLabelAttrs(text.slice(i + 1, Math.max(i + 1, braceEnd - 1)), attrs);
      i = braceEnd;
      continue;
    }
    const nameStart = i;
    while (i < end && /[A-Za-z0-9_:-]/.test(text[i] ?? '')) i++;
    if (i === nameStart) {
      i++;
      continue;
    }
    const name = text.slice(nameStart, i);
    const lower = name.toLowerCase();
    const afterName = skipWs(text, i, end);
    if (afterName < end && text[afterName] === '=') {
      const valStart = skipWs(text, afterName + 1, end);
      if (valStart >= end) {
        attrs.set(lower, { name, lower, raw: '', literal: '', isDynamic: false, exprStart: null, exprEnd: null });
        break;
      }
      const ch = text[valStart];
      if (ch === '"' || ch === "'") {
        const valEnd = scanQuoted(text, valStart, end);
        const literal = text.slice(valStart + 1, Math.max(valStart + 1, valEnd - 1));
        attrs.set(lower, { name, lower, raw: literal, literal, isDynamic: false, exprStart: null, exprEnd: null });
        i = valEnd;
      } else if (isJsx && ch === '{') {
        const valEnd = scanBraced(text, valStart, end);
        const exprStart = valStart + 1;
        const exprEnd = Math.max(exprStart, valEnd - 1);
        const expr = text.slice(exprStart, exprEnd).trim();
        const strMatch = /^(?:'([^'\\]*)'|"([^"\\]*)"|`([^`\\${}]*)`)$/.exec(expr);
        const literal = strMatch === null ? null : (strMatch[1] ?? strMatch[2] ?? strMatch[3] ?? '');
        attrs.set(lower, { name, lower, raw: expr, literal, isDynamic: literal === null, exprStart, exprEnd });
        i = valEnd;
      } else {
        let valEnd = valStart;
        while (valEnd < end && !/[\s/>]/.test(text[valEnd] ?? '')) valEnd++;
        const rawVal = text.slice(valStart, valEnd);
        attrs.set(lower, { name, lower, raw: rawVal, literal: rawVal, isDynamic: false, exprStart: null, exprEnd: null });
        i = valEnd;
      }
    } else {
      attrs.set(lower, { name, lower, raw: null, literal: null, isDynamic: false, exprStart: null, exprEnd: null });
      i = afterName;
    }
  }
  return attrs;
}

function findTagClose(text: string, from: number, isJsx: boolean): number {
  let braceDepth = 0;
  let i = from;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = scanQuoted(text, i, text.length);
      continue;
    }
    if (isJsx && ch === '`' && braceDepth > 0) {
      i = scanQuoted(text, i, text.length);
      continue;
    }
    if (isJsx && ch === '{') {
      braceDepth++;
      i++;
      continue;
    }
    if (isJsx && ch === '}' && braceDepth > 0) {
      braceDepth--;
      i++;
      continue;
    }
    if (ch === '>' && braceDepth === 0) return i;
    i++;
  }
  return -1;
}

const JSX_EXPRESSION_KEYWORDS = new Set(['return', 'yield', 'await', 'else', 'default', 'throw', 'case', 'in', 'of']);
const VALID_JSX_TAG_NAME = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)*$/;

function isLikelyJsxGeneric(text: string, ltIndex: number): boolean {
  let p = ltIndex - 1;
  while (p >= 0 && /\s/.test(text[p] ?? '')) p--;
  if (p < 0) return false;
  const prev = text[p] ?? '';
  if (prev === ']' || prev === ')') return true;
  if (!/[A-Za-z0-9_$]/.test(prev)) return false;
  let start = p;
  while (start > 0 && /[A-Za-z0-9_$]/.test(text[start - 1] ?? '')) start--;
  const word = text.slice(start, p + 1);
  if ((start === 0 || text[start - 1] !== '.') && JSX_EXPRESSION_KEYWORDS.has(word)) return false;
  return true;
}

interface ScanState {
  readonly tags: ScannedTag[];
  hasComboboxControl: boolean;
}

function scanJsxAttrExpressions(
  text: string,
  baseOffset: number,
  host: ScannedHost,
  labelDepth: number,
  listboxDepth: number,
  state: ScanState,
): void {
  for (const attr of host.attrs.values()) {
    if (!attr.isDynamic || attr.exprStart === null || attr.exprEnd === null) continue;
    const attrSlice = text.slice(attr.exprStart, attr.exprEnd);
    if (!attrSlice.includes('<')) continue;
    scanMarkupSlice(
      attrSlice,
      baseOffset + attr.exprStart,
      true,
      labelDepth,
      listboxDepth,
      attr.lower === 'render' ? host : null,
      true,
      state,
    );
  }
}

function scanMarkupSlice(
  text: string,
  baseOffset: number,
  isJsx: boolean,
  initLabelDepth: number,
  initListboxDepth: number,
  renderHost: ScannedHost | null,
  inExpr: boolean,
  state: ScanState,
): void {
  const stack: ScannedHost[] = [];
  const nameChar = isJsx ? /[A-Za-z0-9_.-]/ : /[A-Za-z0-9_-]/;
  let labelDepth = initLabelDepth;
  let listboxDepth = initListboxDepth;
  let i = 0;
  while (i < text.length) {
    let lt: number;
    if (inExpr && stack.length === 0) {
      const ch = text[i];
      if (ch === '"' || ch === "'" || ch === '`') {
        i = scanQuoted(text, i, text.length);
        continue;
      }
      if (ch !== '<') {
        i++;
        continue;
      }
      lt = i;
    } else {
      lt = text.indexOf('<', i);
      if (lt === -1) break;
    }
    const next = text[lt + 1];
    if (next === '/') {
      const nameStart = lt + 2;
      let nameEnd = nameStart;
      while (nameEnd < text.length && nameChar.test(text[nameEnd] ?? '')) nameEnd++;
      const closeGt = text.indexOf('>', nameEnd);
      if (closeGt === -1) break;
      const closeLower = text.slice(nameStart, nameEnd).toLowerCase();
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s]?.lower === closeLower) {
          const popped = stack.splice(s);
          const matched = popped[0];
          if (matched !== undefined) matched.innerEnd = baseOffset + lt;
          for (const item of popped) {
            if (item.lower === 'label') labelDepth = Math.max(initLabelDepth, labelDepth - 1);
            if (item.isListbox) listboxDepth = Math.max(initListboxDepth, listboxDepth - 1);
          }
          break;
        }
      }
      i = closeGt + 1;
      continue;
    }
    if (next === undefined || !/[A-Za-z]/.test(next)) {
      i = lt + 1;
      continue;
    }
    if (isJsx && isLikelyJsxGeneric(text, lt)) {
      i = lt + 1;
      continue;
    }
    let nameEnd = lt + 1;
    while (nameEnd < text.length && nameChar.test(text[nameEnd] ?? '')) nameEnd++;
    const delim = text[nameEnd];
    if (delim !== undefined && !/[\s/>]/.test(delim)) {
      i = lt + 1;
      continue;
    }
    const name = text.slice(lt + 1, nameEnd);
    if (isJsx && !VALID_JSX_TAG_NAME.test(name)) {
      i = lt + 1;
      continue;
    }
    const gt = findTagClose(text, nameEnd, isJsx);
    if (gt === -1) break;
    const lower = name.toLowerCase();
    const selfClosing = text[gt - 1] === '/' || (!isJsx && VOID_ELEMENTS.has(lower));
    const attrEnd = text[gt - 1] === '/' ? gt - 1 : gt;
    const isIntrinsic = INTRINSIC_HTML.has(lower);
    if (!isIntrinsic && text.slice(nameEnd, attrEnd).trim() === '') {
      i = gt + 1;
      continue;
    }
    const attrs = parseAttributes(text, nameEnd, attrEnd, isJsx);
    const ariaWidget = attrTextMap(attrs, 'role')?.trim().toLowerCase() ?? '';
    const isListbox = ariaWidget === 'listbox';
    if (ariaWidget === 'combobox' || hasNonEmptyAttrMap(attrs, 'aria-activedescendant')) {
      state.hasComboboxControl = true;
    }
    let host: ScannedHost;
    if (isIntrinsic) {
      const tag: ScannedTag = {
        name,
        lower,
        start: baseOffset + lt,
        end: baseOffset + gt + 1,
        selfClosing,
        attrs,
        innerStart: baseOffset + gt + 1,
        innerEnd: baseOffset + gt + 1,
        insideLabel: labelDepth > 0,
        insideListbox: listboxDepth > 0,
        isListbox,
        renderHost: stack.length === 0 ? renderHost : null,
      };
      state.tags.push(tag);
      host = tag;
    } else {
      host = {
        name,
        lower,
        selfClosing,
        attrs,
        innerStart: baseOffset + gt + 1,
        innerEnd: baseOffset + gt + 1,
        isListbox,
      };
    }
    if (isJsx) {
      scanJsxAttrExpressions(text, baseOffset, host, labelDepth, listboxDepth, state);
    }
    if (!selfClosing && (isIntrinsic || isListbox || (isJsx && attrs.has('render')))) {
      stack.push(host);
      if (lower === 'label') labelDepth++;
      if (isListbox) listboxDepth++;
    }
    i = gt + 1;
  }
}

function scanMarkup(text: string, isJsx: boolean): ScanMarkupResult {
  const state: ScanState = { tags: [], hasComboboxControl: false };
  scanMarkupSlice(text, 0, isJsx, 0, 0, null, false, state);
  return state;
}

function scanTags(text: string, isJsx: boolean): readonly ScannedTag[] {
  return scanMarkup(text, isJsx).tags;
}

// --- Attribute and element helpers ---------------------------------------------------------------------------------

function hasNonEmptyAttrMap(attrs: ReadonlyMap<string, ParsedAttr>, name: string): boolean {
  const attr = attrs.get(name);
  if (attr === undefined) return false;
  if (attr.isDynamic) {
    const raw = attr.raw?.trim() ?? '';
    return raw !== '' && !EMPTY_JS_LITERAL_RE.test(raw);
  }
  return attr.literal !== null && attr.literal.trim() !== '';
}

function hasNonEmptyAttr(tag: ScannedTag, name: string): boolean {
  return hasNonEmptyAttrMap(tag.attrs, name);
}

function attrTextMap(attrs: ReadonlyMap<string, ParsedAttr>, name: string): string | null {
  const attr = attrs.get(name);
  return attr === undefined ? null : attr.literal;
}

function attrText(tag: ScannedTag, name: string): string | null {
  return attrTextMap(tag.attrs, name);
}

function hasInteractiveLabelAttr(attrs: ReadonlyMap<string, ParsedAttr>): boolean {
  return hasNonEmptyAttrMap(attrs, 'aria-label') || hasNonEmptyAttrMap(attrs, 'aria-labelledby') || hasNonEmptyAttrMap(attrs, 'title');
}

function hasRenderHostAccessibleName(host: ScannedHost | null, clean: string, isJsx: boolean): boolean {
  if (host === null) return false;
  if (hasInteractiveLabelAttr(host.attrs)) return true;
  if (host.selfClosing || host.innerEnd <= host.innerStart) return false;
  return hasAccessibleInnerContent(clean.slice(host.innerStart, host.innerEnd), isJsx);
}

function attrTargetKey(tag: ScannedTag, ...attrNames: readonly string[]): string | null {
  for (const name of attrNames) {
    const attr = tag.attrs.get(name);
    if (attr === undefined) continue;
    if (attr.isDynamic) {
      const expr = (attr.raw ?? '').replaceAll(/\s+/g, ' ').trim();
      if (expr !== '') return `expr:${expr}`;
    } else if (attr.literal !== null && attr.literal.trim() !== '') {
      return `lit:${attr.literal.trim()}`;
    }
  }
  return null;
}

const SELECT_TRIGGER_NAMES = new Set(['SelectTrigger', 'Select.Trigger', 'SelectPrimitive.Trigger']);

function findSelectTriggers(
  inner: string,
  innerOffset: number,
  outerInsideLabel: boolean,
): readonly ScannedTag[] {
  const found: ScannedTag[] = [];
  let labelDepth = outerInsideLabel ? 1 : 0;
  let i = 0;
  while (i < inner.length) {
    const lt = inner.indexOf('<', i);
    if (lt === -1) break;
    const next = inner[lt + 1];
    if (next === '/') {
      const nameStart = lt + 2;
      let nameEnd = nameStart;
      while (nameEnd < inner.length && /[A-Za-z0-9_.-]/.test(inner[nameEnd] ?? '')) nameEnd++;
      const closeGt = inner.indexOf('>', nameEnd);
      if (closeGt === -1) break;
      if (inner.slice(nameStart, nameEnd).toLowerCase() === 'label') {
        labelDepth = Math.max(0, labelDepth - 1);
      }
      i = closeGt + 1;
      continue;
    }
    if (next === undefined || !/[A-Za-z]/.test(next) || isLikelyJsxGeneric(inner, lt)) {
      i = lt + 1;
      continue;
    }
    let nameEnd = lt + 1;
    while (nameEnd < inner.length && /[A-Za-z0-9_.-]/.test(inner[nameEnd] ?? '')) nameEnd++;
    const delim = inner[nameEnd];
    if (delim !== undefined && !/[\s/>]/.test(delim)) {
      i = lt + 1;
      continue;
    }
    const gt = findTagClose(inner, nameEnd, true);
    if (gt === -1) break;
    const name = inner.slice(lt + 1, nameEnd);
    const selfClosing = inner[gt - 1] === '/';
    if (name.toLowerCase() === 'label' && !selfClosing) {
      labelDepth++;
    } else if (SELECT_TRIGGER_NAMES.has(name)) {
      const attrEnd = selfClosing ? gt - 1 : gt;
      const attrs = parseAttributes(inner, nameEnd, attrEnd, true);
      found.push({
        name,
        lower: name.toLowerCase(),
        start: innerOffset + lt,
        end: innerOffset + gt + 1,
        selfClosing,
        attrs,
        innerStart: innerOffset + gt + 1,
        innerEnd: innerOffset + gt + 1,
        insideLabel: labelDepth > 0,
        insideListbox: false,
        isListbox: false,
        renderHost: null,
      });
    }
    i = gt + 1;
  }
  return found;
}

function isDecorativeMarker(tag: ScannedTag): boolean {
  const ariaKind = attrText(tag, 'role')?.trim().toLowerCase();
  const ariaHidden = attrText(tag, 'aria-hidden')?.trim().toLowerCase();
  const ariaHiddenRaw = tag.attrs.get('aria-hidden')?.raw?.trim();
  return ariaKind === 'presentation' || ariaKind === 'none' || ariaHidden === 'true' || ariaHiddenRaw === 'true';
}

function hasAccessibleInnerContent(inner: string, isJsx: boolean): boolean {
  if (inner.trim() === '') return false;
  // Check for <svg> with non-empty <title> or aria-label, or <img> with non-empty alt.
  const nestedTags = scanTags(inner, isJsx);
  for (const child of nestedTags) {
    if (child.lower === 'img' && hasNonEmptyAttr(child, 'alt')) return true;
    if (child.lower === 'svg' && (hasNonEmptyAttr(child, 'aria-label') || hasNonEmptyAttr(child, 'aria-labelledby'))) return true;
    if (child.lower === 'title' && inner.slice(child.innerStart, child.innerEnd).trim() !== '') return true;
  }
  // Strip all HTML/JSX tags (including PascalCase icons like <CloseIcon />), leaving visible text or JSX text expressions.
  let stripped = '';
  let i = 0;
  while (i < inner.length) {
    if (inner[i] === '<' && /[A-Za-z/]/.test(inner[i + 1] ?? '')) {
      const gt = findTagClose(inner, i + 1, isJsx);
      if (gt === -1) break;
      i = gt + 1;
      continue;
    }
    stripped += inner[i] ?? '';
    i++;
  }
  const trimmed = stripped.trim();
  if (trimmed === '') return false;
  // Ignore pure whitespace JSX expressions like `{' '}` or `{""}`.
  if (isJsx && /^\{[\s'"]*\}$/.test(trimmed)) return false;
  return true;
}

const INTERACTIVE_ARIA_WIDGETS = new Set([
  'button',
  'link',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'tab',
  'checkbox',
  'radio',
  'switch',
  'option',
  'treeitem',
  'slider',
  'spinbutton',
  'combobox',
]);

const DIALOG_ARIA_CONTAINERS = new Set(['dialog', 'alertdialog']);

const ARROW_STOP_PROP_RE =
  /^\s*(?:\(\s*([A-Za-z_$][\w$]*)(?:\s*:\s*[^)=]+)?\s*\)|([A-Za-z_$][\w$]*))\s*=>\s*([\s\S]+)$/;
const FN_STOP_PROP_RE =
  /^\s*function(?:\s+[A-Za-z_$][\w$]*)?\s*\(\s*([A-Za-z_$][\w$]*)(?:\s*:\s*[^)=]+)?\s*\)(?:\s*:\s*void)?\s*(\{[\s\S]*\})$/;

function isPureStopPropagationHandler(attr: ParsedAttr | undefined, isJsx: boolean): boolean {
  if (!isJsx || attr === undefined || !attr.isDynamic || attr.raw === null) return false;
  const raw = attr.raw.trim();
  const arrowMatch = ARROW_STOP_PROP_RE.exec(raw);
  const fnMatch = arrowMatch === null ? FN_STOP_PROP_RE.exec(raw) : null;
  const param = arrowMatch !== null ? (arrowMatch[1] ?? arrowMatch[2] ?? '') : (fnMatch?.[1] ?? '');
  const body = arrowMatch !== null ? (arrowMatch[3] ?? '').trim() : (fnMatch?.[2] ?? '').trim();
  if (param === '' || body === '') return false;
  const callOf = (stmt: string): 'stop' | 'prevent' | null => {
    const clean = stmt.replace(/^void\s+/, '').trim();
    if (!clean.startsWith(param)) return null;
    const rest = clean.slice(param.length).trim();
    if (/^\??\.\s*stopPropagation\s*\(\s*\)$/.test(rest)) return 'stop';
    if (/^\??\.\s*preventDefault\s*\(\s*\)$/.test(rest)) return 'prevent';
    return null;
  };
  if (body.startsWith('{') && body.endsWith('}')) {
    const inner = body.slice(1, -1).trim();
    if (inner === '') return false;
    const statements = inner
      .split(/[;\r\n]+/)
      .map((part) => part.trim())
      .filter((part) => part !== '');
    if (statements.length === 0) return false;
    let sawStop = false;
    for (const stmt of statements) {
      const kind = callOf(stmt);
      if (kind === null) return false;
      if (kind === 'stop') sawStop = true;
    }
    return sawStop;
  }
  return callOf(body) === 'stop';
}

function auditClickableNonInteractive(
  tag: ScannedTag,
  at: string,
  isJsx: boolean,
  hasComboboxControl: boolean,
): Finding | null {
  if (isPureStopPropagationHandler(tag.attrs.get('onclick'), isJsx)) return null;
  const widgetAttr = tag.attrs.get('role');
  const widgetKind = widgetAttr?.literal?.trim().toLowerCase() ?? '';
  const hasKey = tag.attrs.has('onkeydown') || tag.attrs.has('onkeyup') || tag.attrs.has('onkeypress');
  if (DIALOG_ARIA_CONTAINERS.has(widgetKind)) {
    if (hasKey) return null;
    return find(
      'a11y/clickable-non-interactive',
      at,
      `clickable <${tag.name} onClick> is missing keyboard handler (onKeyDown/onKeyUp)`,
      'Add an onKeyDown handler (e.g. Escape/focus trap) to the dialog container, or use a native <dialog> element.',
    );
  }
  if (widgetKind === 'option' && (tag.insideListbox || hasComboboxControl)) return null;
  const missing: string[] = [];
  const hasInteractiveWidget = widgetAttr !== undefined && (widgetAttr.isDynamic || INTERACTIVE_ARIA_WIDGETS.has(widgetKind));
  if (!hasInteractiveWidget) missing.push('interactive role');
  if (!hasFocusableTabIndex(tag)) missing.push('tabIndex>=0');
  if (!hasKey) missing.push('keyboard handler (onKeyDown/onKeyUp)');
  if (missing.length === 0) return null;
  return find(
    'a11y/clickable-non-interactive',
    at,
    `clickable <${tag.name} onClick> is missing ${missing.join(', ')}`,
    'Prefer a native <button> or <a>, or add role="button", tabIndex={0}, and an onKeyDown handler.',
  );
}

function hasFocusableTabIndex(tag: ScannedTag): boolean {
  const attr = tag.attrs.get('tabindex');
  if (attr === undefined) return false;
  const val = (attr.literal ?? attr.raw ?? '').trim();
  if (val === '') return false;
  const num = Number(val);
  if (Number.isFinite(num)) return num >= 0;
  // Dynamic non-literal expression (e.g. tabIndex={disabled ? -1 : 0})
  return attr.isDynamic && !/^-\d+$/.test(val);
}

// --- CSS and inline style auditing (focus-visible + contrast) ------------------------------------------------------

interface CssRuleBlock {
  readonly selector: string;
  readonly start: number;
  readonly declarations: ReadonlyMap<string, { readonly value: string; readonly offset: number }>;
}

function parseDeclarationSegment(
  segment: string,
  segmentOffset: number,
  decls: Map<string, { readonly value: string; readonly offset: number }>,
): void {
  const colon = segment.indexOf(':');
  if (colon <= 0) return;
  const rawProp = segment.slice(0, colon).trim();
  const prop = rawProp.startsWith('--') ? rawProp : rawProp.toLowerCase();
  const value = segment
    .slice(colon + 1)
    .replace(/!important\s*$/i, '')
    .trim();
  if (prop === '' || value === '') return;
  const leadingWs = segment.length - segment.trimStart().length;
  decls.set(prop, { value, offset: segmentOffset + leadingWs });
}

function parseCssDeclarations(
  body: string,
  bodyOffset: number,
): ReadonlyMap<string, { readonly value: string; readonly offset: number }> {
  const decls = new Map<string, { readonly value: string; readonly offset: number }>();
  let start = 0;
  let parenDepth = 0;
  for (let i = 0; i <= body.length; i++) {
    const ch = body[i];
    if (ch === '"' || ch === "'") {
      i = scanQuoted(body, i, body.length) - 1;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    if (i === body.length || (ch === ';' && parenDepth === 0)) {
      parseDeclarationSegment(body.slice(start, i), bodyOffset + start, decls);
      start = i + 1;
    }
  }
  return decls;
}

function replaceNestingAmpersand(selector: string, parent: string): string {
  let out = '';
  let i = 0;
  while (i < selector.length) {
    const ch = selector[i];
    if (ch === '"' || ch === "'") {
      const end = scanQuoted(selector, i, selector.length);
      out += selector.slice(i, end);
      i = end;
      continue;
    }
    out += ch === '&' ? parent : (ch ?? '');
    i++;
  }
  return out;
}

function combineNestedSelector(parentSelector: string, childSelector: string): string {
  const parents = splitSelectorList(parentSelector);
  const children = splitSelectorList(childSelector);
  const combined: string[] = [];
  for (const child of children) {
    if (child.includes('&')) {
      for (const parent of parents) {
        combined.push(replaceNestingAmpersand(child, parent));
      }
    } else {
      for (const parent of parents) {
        combined.push(`${parent} ${child}`);
      }
    }
  }
  return combined.join(', ');
}

function findClosingBrace(css: string, open: number): number {
  let depth = 1;
  let i = open + 1;
  while (i < css.length && depth > 0) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      i = scanQuoted(css, i, css.length);
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  return depth === 0 ? i - 1 : css.length;
}

function extractCssRules(css: string, baseOffset: number, parentSelector: string | null = null): CssRuleBlock[] {
  const rules: CssRuleBlock[] = [];
  const nestedRules: CssRuleBlock[] = [];
  const decls = new Map<string, { readonly value: string; readonly offset: number }>();
  let segmentStart = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let firstDeclOffset: number | null = null;

  for (let i = 0; i <= css.length; i++) {
    const ch = css[i];
    if (i < css.length && (ch === '"' || ch === "'")) {
      i = scanQuoted(css, i, css.length) - 1;
      continue;
    }
    if (i < css.length) {
      if (ch === '(') parenDepth++;
      else if (ch === ')' && parenDepth > 0) parenDepth--;
      else if (ch === '[') bracketDepth++;
      else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    }
    if (parenDepth !== 0 || bracketDepth !== 0) continue;

    if (i === css.length || ch === ';') {
      if (parentSelector !== null) {
        const segment = css.slice(segmentStart, i);
        if (segment.trim() !== '') {
          const offset = baseOffset + segmentStart + (segment.length - segment.trimStart().length);
          if (firstDeclOffset === null) firstDeclOffset = offset;
          parseDeclarationSegment(segment, baseOffset + segmentStart, decls);
        }
      }
      segmentStart = i + 1;
      continue;
    }

    if (ch === '{') {
      const close = findClosingBrace(css, i);
      const rawHeader = css.slice(segmentStart, i);
      const trimmedHeader = rawHeader.trim();
      const body = css.slice(i + 1, close);
      if (trimmedHeader.startsWith('@')) {
        if (/^@(?:media|supports|layer|container|document|scope)\b/i.test(trimmedHeader)) {
          nestedRules.push(...extractCssRules(body, baseOffset + i + 1, parentSelector));
        }
      } else if (trimmedHeader !== '') {
        const resolved = parentSelector === null ? trimmedHeader : combineNestedSelector(parentSelector, trimmedHeader);
        nestedRules.push(...extractCssRules(body, baseOffset + i + 1, resolved));
      }
      segmentStart = close + 1;
      i = close;
    }
  }

  if (parentSelector !== null && decls.size > 0) {
    rules.push({
      selector: parentSelector,
      start: firstDeclOffset ?? baseOffset,
      declarations: decls,
    });
  }
  rules.push(...nestedRules);
  return rules;
}

function resolvesOutlineRemoval(decls: ReadonlyMap<string, { readonly value: string; readonly offset: number }>): number | null {
  const outline = decls.get('outline');
  if (outline !== undefined && /^(?:none|0(?:px|em|rem)?)$/i.test(outline.value)) return outline.offset;
  const outlineStyle = decls.get('outline-style');
  if (outlineStyle !== undefined && /^none$/i.test(outlineStyle.value)) return outlineStyle.offset;
  const outlineWidth = decls.get('outline-width');
  if (outlineWidth !== undefined && /^0(?:px|em|rem)?$/i.test(outlineWidth.value)) return outlineWidth.offset;
  return null;
}

function hasVisibleFocusIndicator(decls: ReadonlyMap<string, { readonly value: string; readonly offset: number }>): boolean {
  const outline = decls.get('outline');
  if (outline !== undefined && !/^(?:none|0(?:px|em|rem)?)$/i.test(outline.value)) return true;
  const shadow = decls.get('box-shadow');
  if (shadow !== undefined && !/^none$/i.test(shadow.value)) return true;
  const border = decls.get('border') ?? decls.get('border-color');
  if (border !== undefined && !/^(?:none|0(?:px)?|transparent)$/i.test(border.value)) return true;
  return false;
}

function splitSelectorList(selector: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === '"' || ch === "'") {
      i = scanQuoted(selector, i, selector.length) - 1;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      const piece = selector.slice(start, i).trim();
      if (piece !== '') parts.push(piece);
      start = i + 1;
    }
  }
  const tail = selector.slice(start).trim();
  if (tail !== '') parts.push(tail);
  return parts;
}

function scanBalancedParen(text: string, open: number): number {
  let depth = 1;
  let j = open + 1;
  while (j < text.length && depth > 0) {
    const ch = text[j];
    if (ch === '"' || ch === "'") {
      j = scanQuoted(text, j, text.length);
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    j++;
  }
  return j;
}

function stripBalancedPseudo(
  selector: string,
  name: string,
  shouldStrip: (inner: string) => boolean = () => true,
): string {
  const needle = `:${name}(`;
  let out = '';
  let i = 0;
  while (i < selector.length) {
    if (selector.startsWith(needle, i)) {
      const open = i + needle.length - 1;
      const j = scanBalancedParen(selector, open);
      const inner = selector.slice(open + 1, Math.max(open + 1, j - 1));
      if (shouldStrip(inner)) {
        i = j;
        continue;
      }
      out += selector.slice(i, j);
      i = j;
      continue;
    }
    out += selector[i] ?? '';
    i++;
  }
  return out;
}

function hasFocusPseudoOutsideNot(selector: string, pseudo: ':focus' | ':focus-visible' | ':focus-within'): boolean {
  const stripped = stripBalancedPseudo(selector, 'not');
  return pseudo === ':focus' ? /:focus(?![-\w])/.test(stripped) : stripped.includes(pseudo);
}

function normalizeSelectorSpacing(selector: string): string {
  let out = '';
  let bracketDepth = 0;
  let i = 0;
  while (i < selector.length) {
    const ch = selector[i];
    if (ch === '"' || ch === "'") {
      const end = scanQuoted(selector, i, selector.length);
      out += selector.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    if (bracketDepth === 0 && (ch === '>' || ch === '+' || ch === '~')) {
      out = `${out.trimEnd()} ${ch} `;
      i++;
      while (i < selector.length && /\s/.test(selector[i] ?? '')) i++;
      continue;
    }
    if (bracketDepth === 0 && /\s/.test(ch ?? '')) {
      if (out !== '' && !out.endsWith(' ')) out += ' ';
      i++;
      while (i < selector.length && /\s/.test(selector[i] ?? '')) i++;
      continue;
    }
    out += ch ?? '';
    i++;
  }
  return out.trim();
}

function extractFocusVisiblePrefix(selector: string): { readonly prefix: string; readonly isSelf: boolean } | null {
  const norm = normalizeSelectorSpacing(selector);
  const needle = ':focus-visible';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === '"' || ch === "'") {
      i = scanQuoted(norm, i, norm.length);
      continue;
    }
    if (norm.startsWith(':not(', i)) {
      i = scanBalancedParen(norm, i + 4);
      continue;
    }
    if (norm.startsWith(':has(', i)) {
      i = scanBalancedParen(norm, i + 4);
      continue;
    }
    if (norm.startsWith(needle, i)) {
      const end = i + needle.length;
      const tail = norm.slice(end);
      if (tail === '' || /^(?:::|:(?:before|after)(?![-\w])|[\s>+~])/.test(tail)) {
        return { prefix: norm.slice(0, end), isSelf: tail === '' };
      }
      if (/^[-\w]/.test(tail)) {
        i = end;
        continue;
      }
      return null;
    }
    i++;
  }
  return null;
}

function hasMatchingAncestor(bases: ReadonlySet<string>, target: string): boolean {
  for (const base of bases) {
    if (base === '' || base === '*' || target === base) continue;
    if (!target.startsWith(base)) continue;
    if (/^[\s>+~]/.test(target.slice(base.length))) return true;
  }
  return false;
}

function normalizeSelectorBase(selector: string): string {
  return normalizeSelectorSpacing(
    stripBalancedPseudo(
      stripBalancedPseudo(selector, 'not'),
      'has',
      (inner) => inner.includes(':focus-visible') || inner.includes(':focus-within') || inner.includes(':focus'),
    )
      .replaceAll(/:focus-visible\b/g, '')
      .replaceAll(/:focus-within\b/g, '')
      .replaceAll(/:focus\b/g, ''),
  );
}

function resolveCssValue(value: string, tokens: Readonly<Record<string, string>>): string {
  const varMatch = /^var\(\s*(--[a-zA-Z0-9_-]+)(?:\s*,\s*([^)]+))?\s*\)$/.exec(value.trim());
  if (varMatch === null) return value.trim();
  const tokenName = varMatch[1] ?? '';
  const fallback = varMatch[2]?.trim() ?? '';
  return tokens[tokenName] ?? fallback;
}

function isLargeCssText(decls: ReadonlyMap<string, { readonly value: string; readonly offset: number }>): boolean {
  const rawSize = decls.get('font-size')?.value.toLowerCase();
  if (rawSize === undefined) return false;
  let px: number | null = null;
  if (rawSize.endsWith('px')) px = Number(rawSize.slice(0, -2));
  else if (rawSize.endsWith('pt')) px = Number(rawSize.slice(0, -2)) * (4 / 3);
  else if (rawSize.endsWith('rem') || rawSize.endsWith('em')) px = Number(rawSize.slice(0, -3)) * 16;
  if (px === null || !Number.isFinite(px)) return false;
  if (px >= 24) return true;
  const rawWeight = decls.get('font-weight')?.value.toLowerCase() ?? '';
  const weightNum = Number(rawWeight);
  const isBold = rawWeight === 'bold' || rawWeight === 'bolder' || (Number.isFinite(weightNum) && weightNum >= 700);
  return isBold && px >= 18.66;
}

function auditCssText(
  filePath: string,
  cssText: string,
  baseOffset: number,
  starts: readonly number[],
  config: A11yGateConfig,
  sharedTokens: Readonly<Record<string, string>>,
): Finding[] {
  const clean = cssText.replaceAll(/\/\*[\s\S]*?\*\//g, (m) => blank(m));
  const rules = extractCssRules(clean, baseOffset);
  const tokens: Record<string, string> = { ...sharedTokens };
  for (const rule of rules) {
    for (const [prop, entry] of rule.declarations) {
      if (prop.startsWith('--')) tokens[prop] = entry.value;
    }
  }
  const focusVisiblePrefixes = new Set<string>();
  const focusVisibleBases = new Set<string>();
  const focusContainerBases = new Set<string>();
  let hasUniversalFocusVisible = false;
  for (const rule of rules) {
    if (!hasVisibleFocusIndicator(rule.declarations)) continue;
    for (const part of splitSelectorList(rule.selector)) {
      const hasVisible = hasFocusPseudoOutsideNot(part, ':focus-visible');
      const hasWithin = hasFocusPseudoOutsideNot(part, ':focus-within');
      if (!hasVisible && !hasWithin) continue;
      const viaContainer = hasWithin || part.includes(':has(');
      if (hasVisible && !viaContainer) {
        const matched = extractFocusVisiblePrefix(part);
        if (matched !== null) {
          focusVisiblePrefixes.add(matched.prefix);
          const prefixBase = normalizeSelectorBase(matched.prefix);
          if (prefixBase === '' || prefixBase === '*') {
            if (matched.isSelf) hasUniversalFocusVisible = true;
          } else {
            focusVisibleBases.add(prefixBase);
          }
          continue;
        }
      }
      if (viaContainer) {
        const base = normalizeSelectorBase(part);
        if (base !== '' && base !== '*') focusContainerBases.add(base);
      }
    }
  }
  const out: Finding[] = [];
  for (const rule of rules) {
    const outlineOff = resolvesOutlineRemoval(rule.declarations);
    if (outlineOff !== null) {
      const selectors = splitSelectorList(rule.selector);
      const missingReplacement = selectors.some((sel) => {
        if (hasFocusPseudoOutsideNot(sel, ':focus-visible')) {
          return !hasVisibleFocusIndicator(rule.declarations) && !focusVisiblePrefixes.has(normalizeSelectorSpacing(sel));
        }
        if (hasFocusPseudoOutsideNot(sel, ':focus') && hasVisibleFocusIndicator(rule.declarations)) {
          return false;
        }
        if (hasUniversalFocusVisible) return false;
        const base = normalizeSelectorBase(sel);
        return !focusVisibleBases.has(base) && !focusContainerBases.has(base) && !hasMatchingAncestor(focusContainerBases, base);
      });
      if (missingReplacement) {
        out.push(
          find(
            'a11y/focus-outline',
            `${filePath}:${lineAt(starts, outlineOff)}`,
            `selector "${rule.selector}" removes focus outline without a :focus-visible replacement`,
            'Restore a visible focus indicator via :focus-visible (e.g. outline: 2px solid or high-contrast box-shadow).',
          ),
        );
      }
    }
    const fgDecl = rule.declarations.get('color');
    const bgDecl = rule.declarations.get('background-color') ?? rule.declarations.get('background');
    if (fgDecl !== undefined && bgDecl !== undefined) {
      const fgVal = resolveCssValue(fgDecl.value, tokens);
      const bgVal = resolveCssValue(bgDecl.value, tokens);
      const ratio = contrastRatio(fgVal, bgVal);
      if (ratio !== null) {
        const size: A11yTextSize = isLargeCssText(rule.declarations) ? 'large' : 'normal';
        const min = minContrastFor(config.level, size);
        if (ratio < min) {
          const detail = `${ratio.toFixed(2)}:1 (${fgVal} on ${bgVal}) fails WCAG ${config.level} ${size} minimum ${min.toFixed(1)}:1`;
          out.push(
            find(
              'a11y/color-contrast',
              `${filePath}:${lineAt(starts, fgDecl.offset)}`,
              `selector "${rule.selector}" contrast ${detail}`,
              `Adjust foreground/background colors to reach at least ${min.toFixed(1)}:1 contrast.`,
            ),
          );
        }
      }
    }
  }
  return out;
}

function parseJsxStyleObject(expr: string): ReadonlyMap<string, { readonly value: string; readonly offset: number }> {
  const decls = new Map<string, { readonly value: string; readonly offset: number }>();
  const trimmed = expr.trim();
  const inner = trimmed.startsWith('{') && trimmed.endsWith('}') ? trimmed.slice(1, -1) : trimmed;
  const propRe = /\b(outline|outlineStyle|outlineWidth|color|backgroundColor|background|fontSize|fontWeight)\s*:\s*(?:'([^']*)'|"([^"]*)"|(\d+(?:\.\d+)?))/g;
  const mapName: Readonly<Record<string, string>> = {
    outline: 'outline',
    outlineStyle: 'outline-style',
    outlineWidth: 'outline-width',
    color: 'color',
    backgroundColor: 'background-color',
    background: 'background',
    fontSize: 'font-size',
    fontWeight: 'font-weight',
  };
  for (const m of inner.matchAll(propRe)) {
    const key = mapName[m[1] ?? ''];
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    if (key !== undefined && val !== '') decls.set(key, { value: val, offset: 0 });
  }
  return decls;
}

function auditInlineStyle(
  filePath: string,
  tag: ScannedTag,
  starts: readonly number[],
  config: A11yGateConfig,
  tokens: Readonly<Record<string, string>>,
): Finding[] {
  const styleAttr = tag.attrs.get('style');
  if (styleAttr === undefined || styleAttr.raw === null) return [];
  const decls = styleAttr.isDynamic ? parseJsxStyleObject(styleAttr.raw) : parseCssDeclarations(styleAttr.raw, 0);
  const out: Finding[] = [];
  const at = `${filePath}:${lineAt(starts, tag.start)}`;
  if (resolvesOutlineRemoval(decls) !== null) {
    out.push(
      find(
        'a11y/focus-outline',
        at,
        `<${tag.name}> inline style removes focus outline without a :focus-visible replacement`,
        'Move focus styling into CSS and provide a visible :focus-visible indicator.',
      ),
    );
  }
  const fgDecl = decls.get('color');
  const bgDecl = decls.get('background-color') ?? decls.get('background');
  if (fgDecl !== undefined && bgDecl !== undefined) {
    const fgVal = resolveCssValue(fgDecl.value, tokens);
    const bgVal = resolveCssValue(bgDecl.value, tokens);
    const ratio = contrastRatio(fgVal, bgVal);
    if (ratio !== null) {
      const size: A11yTextSize = isLargeCssText(decls) ? 'large' : 'normal';
      const min = minContrastFor(config.level, size);
      if (ratio < min) {
        out.push(
          find(
            'a11y/color-contrast',
            at,
            `<${tag.name}> inline style contrast ${ratio.toFixed(2)}:1 (${fgVal} on ${bgVal}) fails WCAG ${config.level} ${size} minimum ${min.toFixed(1)}:1`,
            `Adjust inline colors to reach at least ${min.toFixed(1)}:1 contrast.`,
          ),
        );
      }
    }
  }
  return out;
}

// --- Markup file auditing ------------------------------------------------------------------------------------------

function auditMarkupFile(
  file: SourceFile,
  isJsx: boolean,
  config: A11yGateConfig,
  sharedTokens: Readonly<Record<string, string>>,
): Finding[] {
  const starts = lineStarts(file.text);
  const clean = blankMarkupComments(file.text, isJsx);
  const { tags, hasComboboxControl } = scanMarkup(clean, isJsx);
  const out: Finding[] = [];

  const labelForKeys = new Set<string>();
  const hostsWithNamedRenderTarget = new Set<ScannedHost>();
  for (const tag of tags) {
    if (tag.lower === 'label') {
      const key = attrTargetKey(tag, 'htmlfor', 'for');
      if (key !== null) labelForKeys.add(key);
    }
    if (tag.renderHost !== null) {
      const inner = tag.selfClosing ? '' : clean.slice(tag.innerStart, tag.innerEnd);
      if (hasInteractiveLabelAttr(tag.attrs) || hasAccessibleInnerContent(inner, isJsx)) {
        hostsWithNamedRenderTarget.add(tag.renderHost);
      }
    }
  }

  let hasHtmlDoc = /<!doctype\s+html\b/i.test(clean);
  let hasHtmlTag = false;
  let hasMainLandmark = false;
  let lastHeading = 0;

  for (const tag of tags) {
    const at = `${file.path}:${lineAt(starts, tag.start)}`;

    // Inline style checks on any scanned element.
    out.push(...auditInlineStyle(file.path, tag, starts, config, sharedTokens));

    if (tag.lower === 'html') {
      hasHtmlDoc = true;
      hasHtmlTag = true;
      if (!hasNonEmptyAttr(tag, 'lang')) {
        out.push(
          find('a11y/html-lang', at, '<html> document is missing a non-empty lang attribute', 'Add a valid BCP 47 language code, e.g. <html lang="en">.'),
        );
      }
      continue;
    }
    if (tag.lower === 'body') {
      if (!isJsx || tag.name === 'body') hasHtmlDoc = true;
      continue;
    }
    if (tag.lower === 'main' || attrText(tag, 'role')?.trim().toLowerCase() === 'main') {
      hasMainLandmark = true;
    }

    if (tag.lower === 'style' && !tag.selfClosing && tag.innerEnd > tag.innerStart) {
      out.push(...auditCssText(file.path, clean.slice(tag.innerStart, tag.innerEnd), tag.innerStart, starts, config, sharedTokens));
      continue;
    }

    // 1. <img> alt & decorative check
    if (tag.lower === 'img') {
      const alt = tag.attrs.get('alt');
      const decorative = isDecorativeMarker(tag);
      if (alt === undefined) {
        out.push(
          find(
            'a11y/img-alt',
            at,
            '<img> is missing an alt attribute',
            'Add a descriptive alt="..." attribute, or alt="" with role="presentation"/aria-hidden="true" if purely decorative.',
          ),
        );
      } else if (!alt.isDynamic) {
        const val = alt.literal ?? '';
        if (val.length > 0 && val.trim() === '') {
          out.push(
            find(
              'a11y/img-alt',
              at,
              '<img> has a whitespace-only alt attribute',
              'Provide meaningful alt text, or alt="" with role="presentation"/aria-hidden="true" for decorative images.',
            ),
          );
        } else if (val === '' && !decorative) {
          out.push(
            find(
              'a11y/img-decorative',
              at,
              '<img> has empty alt="" without explicit decorative marker (role="presentation", role="none", or aria-hidden="true")',
              'Either add descriptive alt text or mark decorative intent with role="presentation" or aria-hidden="true".',
            ),
          );
        } else if (val.trim() !== '' && decorative) {
          out.push(
            find(
              'a11y/img-decorative',
              at,
              '<img> marked decorative (role="presentation"/aria-hidden) must use empty alt=""',
              'Set alt="" on decorative images, or remove the decorative role/aria-hidden attribute.',
            ),
          );
        }
      }
      continue;
    }

    // 2. <button> / <a> accessible name check
    if (tag.lower === 'button' || tag.lower === 'a') {
      const hasLabelAttr = hasInteractiveLabelAttr(tag.attrs);
      const inner = tag.selfClosing ? '' : clean.slice(tag.innerStart, tag.innerEnd);
      if (
        !hasLabelAttr &&
        !hasAccessibleInnerContent(inner, isJsx) &&
        !hasRenderHostAccessibleName(tag.renderHost, clean, isJsx) &&
        !hostsWithNamedRenderTarget.has(tag)
      ) {
        out.push(
          find(
            'a11y/interactive-label',
            at,
            `<${tag.name}> has no accessible name (icon-only or empty content without aria-label, aria-labelledby, title, or text)`,
            `Add visible text, an aria-label="...", aria-labelledby="...", or title="..." to <${tag.name}>.`,
          ),
        );
      }
      continue;
    }

    // 3. <input> / <select> / <textarea> label check
    if (tag.lower === 'input' || tag.lower === 'select' || tag.lower === 'textarea') {
      if (isJsx && tag.lower === 'select' && tag.name !== 'select' && !tag.selfClosing && tag.innerEnd > tag.innerStart) {
        const triggers = findSelectTriggers(clean.slice(tag.innerStart, tag.innerEnd), tag.innerStart, tag.insideLabel);
        if (triggers.length > 0) {
          for (const trigger of triggers) {
            const triggerKey = attrTargetKey(trigger, 'id');
            const triggerHasLabel =
              trigger.insideLabel ||
              hasNonEmptyAttr(trigger, 'aria-label') ||
              hasNonEmptyAttr(trigger, 'aria-labelledby') ||
              (triggerKey !== null && labelForKeys.has(triggerKey));
            if (!triggerHasLabel) {
              out.push(
                find(
                  'a11y/form-label',
                  `${file.path}:${lineAt(starts, trigger.start)}`,
                  `<${trigger.name}> has no associated <label htmlFor/for>, wrapping <label>, aria-label, or aria-labelledby`,
                  `Associate a <label htmlFor="..."> or add aria-label/aria-labelledby to <${trigger.name}>.`,
                ),
              );
            }
          }
          continue;
        }
      }
      const inputType = tag.lower === 'input' ? (attrText(tag, 'type')?.trim().toLowerCase() ?? 'text') : '';
      if (tag.lower === 'input' && (inputType === 'hidden' || inputType === 'submit' || inputType === 'button' || inputType === 'reset')) {
        continue;
      }
      if (tag.lower === 'input' && inputType === 'image') {
        if (!hasNonEmptyAttr(tag, 'alt') && !hasNonEmptyAttr(tag, 'aria-label') && !hasNonEmptyAttr(tag, 'aria-labelledby')) {
          out.push(find('a11y/form-label', at, '<input type="image"> is missing alt or aria-label', 'Add alt="..." or aria-label="...".'));
        }
        continue;
      }
      const idKey = attrTargetKey(tag, 'id');
      const hasLabel =
        tag.insideLabel ||
        hasNonEmptyAttr(tag, 'aria-label') ||
        hasNonEmptyAttr(tag, 'aria-labelledby') ||
        (idKey !== null && labelForKeys.has(idKey));
      if (!hasLabel) {
        out.push(
          find(
            'a11y/form-label',
            at,
            `<${tag.name}> has no associated <label htmlFor/for>, wrapping <label>, aria-label, or aria-labelledby`,
            `Associate a <label htmlFor="..."> or add aria-label/aria-labelledby to <${tag.name}>.`,
          ),
        );
      }
      continue;
    }

    // 4. Clickable <div> / <span> without role + tabIndex + keyboard handler
    if ((tag.lower === 'div' || tag.lower === 'span') && tag.attrs.has('onclick')) {
      const clickableFinding = auditClickableNonInteractive(tag, at, isJsx, hasComboboxControl);
      if (clickableFinding !== null) out.push(clickableFinding);
      continue;
    }

    // 5. Heading level order (h1..h6)
    if (/^h[1-6]$/.test(tag.lower)) {
      const level = Number(tag.lower[1]);
      if (lastHeading > 0 && level > lastHeading + 1) {
        out.push(
          find(
            'a11y/heading-order',
            at,
            `heading level skipped from <h${lastHeading}> to <h${level}>`,
            `Use <h${lastHeading + 1}> (or add intermediate heading levels) so headings do not skip levels.`,
          ),
        );
      }
      lastHeading = level;
    }
  }

  if (hasHtmlDoc) {
    if (!hasHtmlTag) {
      out.push(
        find('a11y/html-lang', `${file.path}:1`, 'HTML document is missing an <html lang="..."> element', 'Wrap the document in <html lang="en">.'),
      );
    }
    if (!hasMainLandmark) {
      out.push(
        find(
          'a11y/missing-main',
          `${file.path}:1`,
          'HTML document is missing a <main> landmark',
          'Wrap primary page content in a <main> element (or role="main").',
        ),
      );
    }
  }

  return out;
}

function collectSharedCssTokens(files: readonly SourceFile[], configTokens: Readonly<Record<string, string>>): Record<string, string> {
  const merged: Record<string, string> = { ...configTokens };
  for (const file of files) {
    if (!/\.css$/i.test(file.path)) continue;
    const clean = file.text.replaceAll(/\/\*[\s\S]*?\*\//g, (m) => blank(m));
    for (const rule of extractCssRules(clean, 0)) {
      for (const [prop, entry] of rule.declarations) {
        if (prop.startsWith('--')) merged[prop] = entry.value;
      }
    }
  }
  return merged;
}

/** Deterministic WCAG 2.2 AA/AAA static auditor across HTML, JSX, TSX, CSS files and declared color pairs. */
export function auditAccessibility(files: readonly SourceFile[], config: A11yGateConfig = DEFAULT_A11Y_CONFIG): Finding[] {
  const out: Finding[] = [];
  const sharedTokens = collectSharedCssTokens(files, config.tokens);

  for (const [i, pair] of config.colorPairs.entries()) {
    const at = `colorPairs[${i}].${pair.name}`;
    const fg = resolveCssValue(pair.foreground, sharedTokens);
    const bg = resolveCssValue(pair.background, sharedTokens);
    const ratio = contrastRatio(fg, bg);
    if (ratio === null) {
      out.push(
        find(
          'a11y/invalid-color',
          at,
          `color pair "${pair.name}" has an unparseable or translucent color (${fg} on ${bg})`,
          'Use opaque hex (#RGB / #RRGGBB) or rgb(r, g, b) colors.',
        ),
      );
      continue;
    }
    const min = minContrastFor(config.level, pair.size);
    if (ratio < min) {
      out.push(
        find(
          'a11y/color-contrast',
          at,
          `color pair "${pair.name}" contrast ${ratio.toFixed(2)}:1 (${fg} on ${bg}) fails WCAG ${config.level} ${pair.size} minimum ${min.toFixed(1)}:1`,
          `Adjust foreground/background colors to reach at least ${min.toFixed(1)}:1 contrast.`,
        ),
      );
    }
  }

  for (const file of files) {
    if (/\.css$/i.test(file.path)) {
      out.push(...auditCssText(file.path, file.text, 0, lineStarts(file.text), config, sharedTokens));
    } else if (/\.[jt]sx$/i.test(file.path)) {
      out.push(...auditMarkupFile(file, true, config, sharedTokens));
    } else if (/\.html?$/i.test(file.path)) {
      out.push(...auditMarkupFile(file, false, config, sharedTokens));
    }
  }

  return out;
}
