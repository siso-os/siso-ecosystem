// Pure, zero-dependency CSS parser preserving exact source offsets, @layer order, comments,
// vendor-pseudo selector lists, custom properties, and @keyframes references.

export interface CssSelectorSpan {
  readonly text: string;
  readonly rawStart: number;
  readonly rawEnd: number;
  readonly trimStart: number;
  readonly trimEnd: number;
}

export interface CssDeclarationNode {
  readonly kind: 'declaration';
  readonly property: string;
  readonly value: string;
  readonly isCustomProp: boolean;
  readonly start: number;
  readonly end: number;
  readonly line: number;
}

export interface CssRuleNode {
  readonly kind: 'rule';
  readonly selector: string;
  readonly selectors: readonly CssSelectorSpan[];
  readonly headerStart: number;
  readonly headerEnd: number;
  readonly openBrace: number;
  readonly closeBrace: number;
  readonly declarations: readonly CssDeclarationNode[];
  readonly children: readonly CssNode[];
  readonly start: number;
  readonly end: number;
  readonly line: number;
}

export interface CssAtRuleNode {
  readonly kind: 'at-rule';
  readonly name: string;
  readonly prelude: string;
  readonly hasBlock: boolean;
  readonly openBrace: number;
  readonly closeBrace: number;
  readonly declarations: readonly CssDeclarationNode[];
  readonly children: readonly CssNode[];
  readonly start: number;
  readonly end: number;
  readonly line: number;
}

export type CssNode = CssRuleNode | CssAtRuleNode;

export interface CssStylesheet {
  readonly source: string;
  readonly nodes: readonly CssNode[];
}

export interface SelectorTokens {
  readonly classes: readonly string[];
  readonly ids: readonly string[];
  readonly tags: readonly string[];
  readonly attrs: readonly string[];
}

const VENDOR_PSEUDO_RE = /::?-(?:webkit|moz|ms|o|khtml)-[a-z0-9-]+/i;
const IDENT_RE = /^[a-zA-Z_-][a-zA-Z0-9_-]*/;
const CSS_ANIMATION_KEYWORDS = new Set([
  'none', 'normal', 'reverse', 'alternate', 'alternate-reverse',
  'forwards', 'backwards', 'both', 'running', 'paused', 'infinite',
  'ease', 'ease-in', 'ease-out', 'ease-in-out', 'linear', 'step-start', 'step-end',
  'inherit', 'initial', 'unset', 'revert', 'revert-layer',
]);

function buildLineStarts(src: string): number[] {
  const starts = [0];
  for (let i = 0; i < src.length; i++) {
    if (src.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineAt(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = starts[mid] ?? 0;
    if (s <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

function skipComment(src: string, i: number): number {
  const end = src.indexOf('*/', i + 2);
  return end < 0 ? src.length : end + 2;
}

function skipString(src: string, i: number): number {
  const quote = src[i];
  let j = i + 1;
  while (j < src.length) {
    const ch = src[j];
    if (ch === '\\') { j += 2; continue; }
    if (ch === quote) return j + 1;
    j += 1;
  }
  return src.length;
}

function stripCommentsPreserveOffsets(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const end = skipString(src, i);
      out += src.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = skipComment(src, i);
      out += src.slice(i, end).replace(/[^\n]/g, ' ');
      i = end;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function trimRange(src: string, start: number, end: number): readonly [number, number] {
  let s = start;
  let e = end;
  while (s < e && /\s/.test(src[s] ?? '')) s += 1;
  while (e > s && /\s/.test(src[e - 1] ?? '')) e -= 1;
  return [s, e];
}

function trimRangeIgnoringComments(src: string, start: number, end: number): readonly [number, number] {
  let s = start;
  let e = end;
  while (s < e) {
    if (/\s/.test(src[s] ?? '')) { s += 1; continue; }
    if (src[s] === '/' && src[s + 1] === '*') { s = skipComment(src, s); continue; }
    break;
  }
  while (e > s && /\s/.test(src[e - 1] ?? '')) e -= 1;
  return [s, e];
}

/** Splits a CSS selector list at top-level commas, never splitting inside parens, brackets, strings, or comments. */
export function splitSelectorList(selector: string, baseOffset = 0): CssSelectorSpan[] {
  const spans: CssSelectorSpan[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let segStart = 0;
  let i = 0;

  const pushSpan = (rawEnd: number): void => {
    const [ts, te] = trimRange(selector, segStart, rawEnd);
    if (te > ts) {
      spans.push({
        text: selector.slice(ts, te),
        rawStart: baseOffset + segStart,
        rawEnd: baseOffset + rawEnd,
        trimStart: baseOffset + ts,
        trimEnd: baseOffset + te,
      });
    }
  };

  while (i < selector.length) {
    const ch = selector[i];
    if (ch === '"' || ch === "'") { i = skipString(selector, i); continue; }
    if (ch === '/' && selector[i + 1] === '*') { i = skipComment(selector, i); continue; }
    if (ch === '\\') { i += 2; continue; }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      pushSpan(i);
      segStart = i + 1;
    }
    i += 1;
  }
  pushSpan(selector.length);
  return spans;
}

function findMatchingBrace(src: string, openBrace: number): number {
  let depth = 0;
  let i = openBrace;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'") { i = skipString(src, i); continue; }
    if (ch === '/' && src[i + 1] === '*') { i = skipComment(src, i); continue; }
    if (ch === '\\') { i += 2; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return src.length - 1;
}

function parseDeclaration(
  src: string,
  lineStarts: readonly number[],
  rawStart: number,
  rawEnd: number,
): CssDeclarationNode | null {
  const [start, end] = trimRangeIgnoringComments(src, rawStart, rawEnd);
  if (end <= start) return null;
  const clean = stripCommentsPreserveOffsets(src.slice(start, end));
  let parenDepth = 0;
  let bracketDepth = 0;
  let colon = -1;
  let i = 0;
  while (i < clean.length) {
    const ch = clean[i];
    if (ch === '"' || ch === "'") { i = skipString(clean, i); continue; }
    if (ch === '\\') { i += 2; continue; }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === ':' && parenDepth === 0 && bracketDepth === 0) {
      colon = i;
      break;
    }
    i += 1;
  }
  if (colon <= 0) return null;
  const property = clean.slice(0, colon).trim();
  const value = clean.slice(colon + 1).trim();
  if (property === '') return null;
  return {
    kind: 'declaration',
    property,
    value,
    isCustomProp: property.startsWith('--'),
    start,
    end,
    line: lineAt(lineStarts, start),
  };
}

function parseBlock(
  src: string,
  lineStarts: readonly number[],
  rangeStart: number,
  rangeEnd: number,
  allowDeclarations: boolean,
): { readonly nodes: CssNode[]; readonly declarations: CssDeclarationNode[] } {
  const nodes: CssNode[] = [];
  const declarations: CssDeclarationNode[] = [];
  let stmtStart = rangeStart;
  let parenDepth = 0;
  let bracketDepth = 0;
  let i = rangeStart;

  const flushDecl = (end: number): void => {
    if (!allowDeclarations) return;
    const d = parseDeclaration(src, lineStarts, stmtStart, end);
    if (d) declarations.push(d);
  };

  while (i < rangeEnd) {
    const ch = src[i];
    if (ch === '"' || ch === "'") { i = skipString(src, i); continue; }
    if (ch === '/' && src[i + 1] === '*') { i = skipComment(src, i); continue; }
    if (ch === '\\') { i += 2; continue; }
    if (ch === '(') { parenDepth += 1; i += 1; continue; }
    if (ch === ')' && parenDepth > 0) { parenDepth -= 1; i += 1; continue; }
    if (ch === '[') { bracketDepth += 1; i += 1; continue; }
    if (ch === ']' && bracketDepth > 0) { bracketDepth -= 1; i += 1; continue; }

    if (parenDepth === 0 && bracketDepth === 0 && ch === ';') {
      const [ts, te] = trimRangeIgnoringComments(src, stmtStart, i);
      if (te > ts && src[ts] === '@') {
        const header = src.slice(ts, te);
        const match = /^@([a-zA-Z0-9_-]+)([\s\S]*)$/.exec(header);
        if (match) {
          nodes.push({
            kind: 'at-rule',
            name: (match[1] ?? '').toLowerCase(),
            prelude: (match[2] ?? '').trim(),
            hasBlock: false,
            openBrace: -1,
            closeBrace: -1,
            declarations: [],
            children: [],
            start: ts,
            end: i + 1,
            line: lineAt(lineStarts, ts),
          });
        }
      } else {
        flushDecl(i + 1);
      }
      stmtStart = i + 1;
      i += 1;
      continue;
    }

    if (parenDepth === 0 && bracketDepth === 0 && ch === '{') {
      const openBrace = i;
      const closeBrace = findMatchingBrace(src, openBrace);
      const [ts, te] = trimRangeIgnoringComments(src, stmtStart, openBrace);
      const header = src.slice(ts, te);
      if (header.startsWith('@')) {
        const match = /^@([a-zA-Z0-9_-]+)([\s\S]*)$/.exec(header);
        const name = (match?.[1] ?? '').toLowerCase();
        const prelude = (match?.[2] ?? '').trim();
        const isDeclBlock = name === 'font-face' || name === 'property' || name === 'page' || name === 'counter-style';
        const inner = parseBlock(src, lineStarts, openBrace + 1, closeBrace, isDeclBlock);
        nodes.push({
          kind: 'at-rule',
          name,
          prelude,
          hasBlock: true,
          openBrace,
          closeBrace,
          declarations: inner.declarations,
          children: inner.nodes,
          start: ts,
          end: Math.min(src.length, closeBrace + 1),
          line: lineAt(lineStarts, ts),
        });
      } else if (header.length > 0) {
        const inner = parseBlock(src, lineStarts, openBrace + 1, closeBrace, true);
        nodes.push({
          kind: 'rule',
          selector: header,
          selectors: splitSelectorList(header, ts),
          headerStart: ts,
          headerEnd: te,
          openBrace,
          closeBrace,
          declarations: inner.declarations,
          children: inner.nodes,
          start: ts,
          end: Math.min(src.length, closeBrace + 1),
          line: lineAt(lineStarts, ts),
        });
      }
      stmtStart = closeBrace + 1;
      i = closeBrace + 1;
      continue;
    }

    i += 1;
  }

  if (stmtStart < rangeEnd) flushDecl(rangeEnd);
  return { nodes, declarations };
}

/** Parses a CSS stylesheet into a span-preserving AST. */
export function parseCss(source: string): CssStylesheet {
  const lineStarts = buildLineStarts(source);
  const { nodes } = parseBlock(source, lineStarts, 0, source.length, false);
  return { source, nodes };
}

/** True iff the selector contains a vendor-prefixed pseudo-element or pseudo-class. */
export function hasVendorPseudo(selector: string): boolean {
  return VENDOR_PSEUDO_RE.test(selector);
}

/** True iff an at-rule is a `@layer a, b;` cascade-order anchor statement. */
export function isLayerOrderStatement(node: CssAtRuleNode): boolean {
  return node.name === 'layer' && !node.hasBlock && node.prelude.trim().length > 0;
}

/** Extracts class, ID, tag, and attribute names from a single CSS selector. */
export function extractSelectorTokens(selector: string): SelectorTokens {
  const clean = stripCommentsPreserveOffsets(selector);
  const classes = new Set<string>();
  const ids = new Set<string>();
  const tags = new Set<string>();
  const attrs = new Set<string>();

  let i = 0;
  let expectingTag = true;

  const readIdent = (pos: number): readonly [string, number] => {
    const m = IDENT_RE.exec(clean.slice(pos));
    if (!m) return ['', pos];
    return [m[0], pos + m[0].length];
  };

  while (i < clean.length) {
    const ch = clean[i] ?? '';
    if (ch === '"' || ch === "'") {
      i = skipString(clean, i);
      expectingTag = false;
      continue;
    }
    if (ch === '\\') { i += 2; continue; }
    if (/\s/.test(ch) || ch === '>' || ch === '+' || ch === '~' || ch === ',') {
      expectingTag = true;
      i += 1;
      continue;
    }
    if (ch === '.') {
      const [name, next] = readIdent(i + 1);
      if (name) classes.add(name);
      expectingTag = false;
      i = Math.max(next, i + 1);
      continue;
    }
    if (ch === '#') {
      const [name, next] = readIdent(i + 1);
      if (name) ids.add(name);
      expectingTag = false;
      i = Math.max(next, i + 1);
      continue;
    }
    if (ch === '[') {
      const close = clean.indexOf(']', i + 1);
      const body = close < 0 ? clean.slice(i + 1) : clean.slice(i + 1, close);
      const [name] = readIdent(0);
      const attrMatch = /^\s*([a-zA-Z_-][a-zA-Z0-9_-]*)/.exec(body);
      const attr = attrMatch?.[1] ?? name;
      if (attr) attrs.add(attr.toLowerCase());
      expectingTag = false;
      i = close < 0 ? clean.length : close + 1;
      continue;
    }
    if (ch === ':') {
      let j = i + 1;
      if (clean[j] === ':') j += 1;
      const [pseudoName, next] = readIdent(j);
      expectingTag = false;
      i = next;
      if (clean[i] === '(') {
        let depth = 1;
        let k = i + 1;
        while (k < clean.length && depth > 0) {
          const c = clean[k];
          if (c === '"' || c === "'") { k = skipString(clean, k); continue; }
          if (c === '(') depth += 1;
          else if (c === ')') depth -= 1;
          k += 1;
        }
        const arg = clean.slice(i + 1, Math.max(i + 1, k - 1));
        const lowerPseudo = pseudoName.toLowerCase();
        if (lowerPseudo === 'is' || lowerPseudo === 'not' || lowerPseudo === 'where' || lowerPseudo === 'has') {
          const inner = extractSelectorTokens(arg);
          for (const c of inner.classes) classes.add(c);
          for (const id of inner.ids) ids.add(id);
          for (const t of inner.tags) tags.add(t);
          for (const a of inner.attrs) attrs.add(a);
        }
        i = k;
      }
      continue;
    }
    if (ch === '*' || ch === '&') {
      expectingTag = false;
      i += 1;
      continue;
    }
    if (expectingTag && /[a-zA-Z]/.test(ch)) {
      const [name, next] = readIdent(i);
      if (name) tags.add(name.toLowerCase());
      expectingTag = false;
      i = next;
      continue;
    }
    i += 1;
  }

  return {
    classes: [...classes],
    ids: [...ids],
    tags: [...tags],
    attrs: [...attrs],
  };
}

/** Extracts all custom property names referenced via `var(--name...)` in a CSS value. */
export function extractVarRefs(value: string): string[] {
  const out = new Set<string>();
  const re = /var\(\s*(--[a-zA-Z0-9_-]+)/g;
  for (const m of value.matchAll(re)) {
    const name = m[1];
    if (name) out.add(name);
  }
  return [...out];
}

/** Extracts referenced `@keyframes` names from an `animation` or `animation-name` declaration. */
export function extractAnimationNames(property: string, value: string): string[] {
  const prop = property.toLowerCase().replace(/^-(?:webkit|moz|ms|o)-/, '');
  if (prop !== 'animation' && prop !== 'animation-name') return [];
  const clean = value.replace(/!important/gi, '').replace(/var\([^)]*\)/g, ' ');
  const out = new Set<string>();
  for (const part of clean.split(',')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (prop === 'animation-name') {
      for (const tok of tokens) {
        if (!CSS_ANIMATION_KEYWORDS.has(tok.toLowerCase()) && /^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(tok)) {
          out.add(tok);
        }
      }
      continue;
    }
    // In `animation` shorthand, durations/timing/keywords are ignored; remaining idents are keyframe names.
    for (const tok of tokens) {
      if (CSS_ANIMATION_KEYWORDS.has(tok.toLowerCase())) continue;
      if (/^-?\d*\.?\d+(?:ms|s)?$/i.test(tok)) continue;
      if (/^(?:cubic-bezier|steps)\(/i.test(tok)) continue;
      if (/^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(tok)) out.add(tok);
    }
  }
  return [...out];
}

/** Extracts stylesheet URLs referenced by `@import` statements inside a CSS file. */
export function extractImportTargets(css: string): string[] {
  const clean = stripCommentsPreserveOffsets(css);
  const out: string[] = [];
  const re = /@import\s+(?:url\(\s*)?(?:'([^']+)'|"([^"]+)"|([^'"\s);]+))/gi;
  for (const m of clean.matchAll(re)) {
    const target = m[1] ?? m[2] ?? m[3] ?? '';
    if (target) out.push(target);
  }
  return out;
}
