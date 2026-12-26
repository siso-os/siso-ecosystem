// Pure O(n) lexical scanners for balanced brackets, JSX/HTML tags, and tag attributes.
// Shared across UI Bank gate rules so arrow callbacks (`=>`), template literals, and nested braces never truncate a tag.

export type TagToken = {
  readonly name: string;
  readonly closing: boolean;
  readonly selfClosing: boolean;
  readonly attrs: string;
  readonly start: number;
  readonly end: number;
};

export type ParsedAttrs = {
  readonly values: ReadonlyMap<string, string>;
  readonly dynamic: ReadonlySet<string>;
  readonly hasSpread: boolean;
};

const GRADIENT_KEYWORDS = new Set([
  "to", "top", "bottom", "left", "right", "transparent", "currentcolor", "color-mix", "in",
  "oklab", "oklch", "srgb", "srgb-linear", "display-p3", "hsl", "hwb", "lab", "lch", "xyz",
  "shorter", "longer", "increasing", "decreasing", "hue", "calc", "min", "max", "clamp",
  "deg", "rad", "grad", "turn", "px", "rem", "em", "vw", "vh", "dvh", "svh", "lvh", "ch", "ex",
]);

/** Walks from the character after `(` to its matching `)` at arbitrary depth. Returns closing index or -1. */
export function extractBalanced(source: string, start: number): number {
  let depth = 1, i = start;
  for (; i !== source.length && depth > 0; i++) {
    const ch = source.charAt(i);
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
  }
  return depth === 0 ? i - 1 : -1;
}

/** True when a CSS gradient's color stops come exclusively from `var(--...)` tokens and CSS layout/mix keywords. */
export function isTokenizedGradient(args: string): boolean {
  if (!/\bvar\s*\(\s*--/.test(args)) return false;
  let rest = "", pos = 0;
  for (const m of args.matchAll(/\bvar\s*\(/gi)) {
    if (m.index < pos) continue;
    const close = extractBalanced(args, m.index + m[0].length);
    if (close < 0) return false;
    rest += args.slice(pos, m.index) + " ";
    pos = close + 1;
  }
  rest += args.slice(pos);
  if (/#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lch|lab|hwb|color)\s*\(/i.test(rest)) return false;
  for (const w of rest.matchAll(/[a-zA-Z][a-zA-Z-]*/g)) {
    if (!GRADIENT_KEYWORDS.has((w[0] ?? "").toLowerCase())) return false;
  }
  return true;
}

/** Advances from `start` (pointing at `{`) to the index right after the matching `}`, respecting strings and templates. */
function skipBraceExpr(source: string, start: number): number {
  let depth = 1, i = start + 1;
  let quote: "" | "'" | '"' | "`" = "";
  const tplDepths: number[] = [];
  for (; i !== source.length && depth > 0; i++) {
    const ch = source.charAt(i);
    if (quote === "'" || quote === '"') {
      if (ch === "\\" && i + 1 !== source.length) i++;
      else if (ch === quote) quote = "";
    } else if (quote === "`") {
      if (ch === "\\" && i + 1 !== source.length) i++;
      else if (ch === "`") quote = "";
      else if (ch === "$" && source.charAt(i + 1) === "{") { tplDepths.push(depth); depth += 1; quote = ""; i++; }
    } else if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (tplDepths.length > 0 && tplDepths[tplDepths.length - 1] === depth) { tplDepths.pop(); quote = "`"; }
    }
  }
  return depth === 0 ? i : -1;
}

/** Scans every opening, self-closing, and closing HTML/JSX tag in one linear pass, including JSX inside `{...}` props. */
export function scanTags(source: string, baseOffset = 0): TagToken[] {
  const out: TagToken[] = [];
  let i = 0;
  while (i < source.length) {
    const lt = source.indexOf("<", i);
    if (lt < 0) break;
    const head = /^<(\/?)([A-Za-z][\w.-]*)(?=[\s/>])/.exec(source.slice(lt, lt + 96));
    if (head === null) { i = lt + 1; continue; }
    const lineStart = source.lastIndexOf("\n", lt - 1) + 1;
    const before = source.slice(lineStart, lt);
    const strQuote = /(?:^|[=(,:?]|return\s)\s*(["'`])[^"'`>]*$/.exec(before)?.[1];
    if (strQuote !== undefined) {
      const lineEnd = source.indexOf("\n", lt);
      const after = source.slice(lt, lineEnd < 0 ? source.length : lineEnd);
      if (after.includes(strQuote)) { i = lt + 1; continue; }
    }
    const closing = head[1] === "/";
    const name = head[2] ?? "";
    const attrStart = lt + head[0].length;
    if (closing) {
      const gt = source.indexOf(">", attrStart);
      if (gt < 0) break;
      out.push({ name, closing: true, selfClosing: false, attrs: "", start: baseOffset + lt, end: baseOffset + gt + 1 });
      i = gt + 1;
      continue;
    }
    const nested: { expr: string; offset: number }[] = [];
    let j = attrStart;
    let quote: "" | "'" | '"' = "";
    let closedAt = -1;
    for (; j !== source.length; j++) {
      const ch = source.charAt(j);
      if (quote !== "") {
        if (ch === quote) quote = "";
      } else if (ch === "'" || ch === '"') {
        quote = ch;
      } else if (ch === "{") {
        const after = skipBraceExpr(source, j);
        if (after < 0) break;
        const inner = source.slice(j + 1, after - 1);
        if (inner.includes("<")) nested.push({ expr: inner, offset: baseOffset + j + 1 });
        j = after - 1;
      } else if (ch === ">") {
        closedAt = j;
        break;
      }
    }
    if (closedAt < 0) { i = attrStart; continue; }
    const selfClosing = closedAt > attrStart && source.charAt(closedAt - 1) === "/";
    const attrs = source.slice(attrStart, selfClosing ? closedAt - 1 : closedAt);
    out.push({ name, closing: false, selfClosing, attrs, start: baseOffset + lt, end: baseOffset + closedAt + 1 });
    for (const sub of nested) out.push(...scanTags(sub.expr, sub.offset));
    i = closedAt + 1;
  }
  return out;
}

/** Parses HTML/JSX attributes from a tag's attribute slice, normalizing quoted literals while preserving JSX expressions. */
export function parseAttrs(attrs: string): ParsedAttrs {
  const values = new Map<string, string>();
  const dynamic = new Set<string>();
  let hasSpread = false;
  let i = 0;
  const skipWs = (): void => { while (i !== attrs.length && /\s/.test(attrs.charAt(i))) i++; };
  while (i !== attrs.length) {
    skipWs();
    if (i === attrs.length) break;
    const ch = attrs.charAt(i);
    if (ch === "{") {
      const after = skipBraceExpr(attrs, i);
      if (after < 0) break;
      if (attrs.slice(i + 1, after - 1).trimStart().startsWith("...")) hasSpread = true;
      i = after;
      continue;
    }
    const nameMatch = /^[@\w.:-]+/.exec(attrs.slice(i));
    if (nameMatch === null) { i++; continue; }
    const key = (nameMatch[0] ?? "").toLowerCase();
    i += (nameMatch[0] ?? "").length;
    skipWs();
    if (attrs.charAt(i) !== "=") { values.set(key, ""); continue; }
    i++;
    skipWs();
    const vch = attrs.charAt(i);
    if (vch === '"' || vch === "'") {
      const end = attrs.indexOf(vch, i + 1);
      if (end < 0) break;
      values.set(key, attrs.slice(i + 1, end));
      i = end + 1;
    } else if (vch === "{") {
      const after = skipBraceExpr(attrs, i);
      if (after < 0) break;
      const expr = attrs.slice(i + 1, after - 1).trim();
      const lit = /^(['"])([^'"]*)\1$|^`([^`${}]*)`$/.exec(expr);
      if (lit !== null) {
        values.set(key, lit[2] ?? lit[3] ?? "");
      } else {
        values.set(key, expr.replace(/\s+/g, " "));
        dynamic.add(key);
      }
      i = after;
    } else {
      const bare = /^[^\s>]+/.exec(attrs.slice(i));
      const val = bare?.[0] ?? "";
      values.set(key, val);
      i += val.length;
    }
  }
  return { values, dynamic, hasSpread };
}
