// Zero-dependency lexical UI law linter catching UI laws alongside ui-law-app.ts and ui-law-markup.ts:
//   1. NO_USE_EFFECT_FETCH — data fetching inside useEffect callbacks
//   2. NO_BARE_FETCH — bare fetch() calls outside transport directories
//   3. NO_RAW_HEX_COLOR — raw hex colour literals outside token files (skips href="#..." & comments)
//   4. NO_FLOAT_MONEY_MATH — .toFixed(2) or / 100 on money (named so, or handed to a money formatter) in .tsx files
//   5. NO_CROSS_MODULE_INTERNAL_IMPORT — importing another module's internals past its door
//   6. NO_DOM_LIB_REFERENCE — /// <reference lib="dom" /> leak in non-web .ts files
//   7. NO_RAW_INNER_HTML — raw innerHTML/outerHTML/insertAdjacentHTML writes bypassing html`...`

import { blank, lexJs, lineAt, lineStarts } from '../scan/scan.api.ts';
import { APP_LAW_RULES, appLawHits } from './ui-law-app.ts';
import type { AppLawOptions } from './ui-law-app.ts';
import { MARKUP_RULES, markupHits } from './ui-law-markup.ts';
import { isMoneyMath } from './money-math.core.ts';

export const UI_LAW_RULES = [
  'NO_USE_EFFECT_FETCH',
  'NO_BARE_FETCH',
  'NO_RAW_HEX_COLOR',
  'NO_FLOAT_MONEY_MATH',
  'NO_CROSS_MODULE_INTERNAL_IMPORT',
  'NO_DOM_LIB_REFERENCE',
  'NO_RAW_INNER_HTML',
  ...APP_LAW_RULES,
  ...MARKUP_RULES,
] as const;
export type UiLawRuleId = typeof UI_LAW_RULES[number];

export interface UiLawFile {
  readonly path: string;
  readonly content: string;
}

export interface UiLawFinding {
  readonly rule: UiLawRuleId;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly snippet: string;
  readonly message: string;
}

export interface UiLawOptions extends AppLawOptions {
  /** Directory segment names allowed to issue bare fetch() calls. */
  readonly transportDirs?: readonly string[];
  /** Command-line and build folders: not screens, so the fetch and Promise.all laws pass them by. Default: bin, scripts, ops. */
  readonly toolDirs?: readonly string[];
  /** Patterns matching design-token files allowed to contain raw hex colours. */
  readonly tokenFilePatterns?: readonly RegExp[];
  /** Directory segment names considered web/browser code allowed to reference lib="dom". */
  readonly webDirs?: readonly string[];
  /** Filename patterns recognised as module doors (default: index.* and *.api.*). */
  readonly doorFilePattern?: RegExp;
}

export interface UiLawReport {
  readonly ok: boolean;
  readonly checkedFiles: number;
  readonly findings: readonly UiLawFinding[];
}

const DEFAULT_TRANSPORT_DIRS: readonly string[] = ['transport', 'api-client', 'http'];
const DEFAULT_TOOL_DIRS: readonly string[] = ['bin', 'scripts', 'ops'];
const DEFAULT_TOKEN_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)tokens?\.(?:css|scss|ts|tsx|js|jsx|json)$/i,
  /(?:^|\/)theme\.(?:css|scss|ts|tsx|js|jsx|json)$/i,
  /(?:^|\/)palette\.(?:css|scss|ts|tsx|js|jsx|json)$/i,
];
const DEFAULT_WEB_DIRS: readonly string[] = ['web', 'client', 'browser', 'ui', 'components', 'pages', 'app', 'views', 'frontend'];
const DEFAULT_DOOR_PATTERN = /^(?:index|[^/]+\.api)(?:\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs))?$/;

const HEX_COLOR_RE = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b/g;
const DOM_LIB_REF_RE = /\/\/\/\s*<reference\s+[^>]*\blib\s*=\s*["']dom(?:\.[^"']*)?["'][^>]*\/>/i;
const FETCH_CALL_RE = /\b(?:fetch|axios(?:\.(?:get|post|put|patch|delete|request))?)\s*\(/;
const IMPORT_SPEC_RE = /(?:import|export)\s+(?:type\s+)?(?:[^'"`;]*?\bfrom\s*)?['"]([^'"]+)['"]|\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const ANCHOR_ATTR_RE = /\b(?:href|to|xlink:href|id|aria-labelledby|aria-describedby|aria-controls|for|htmlFor)\s*=\s*(?:\{\s*)?['"`]?$/;

const normPath = (p: string): string => p.replace(/\\/g, '/');

function pathHasSegment(filePath: string, segments: readonly string[]): boolean {
  const parts = normPath(filePath).toLowerCase().split('/');
  const lower = new Set(segments.map((s) => s.toLowerCase()));
  return parts.some((part) => lower.has(part));
}

function isTokenFile(filePath: string, patterns: readonly RegExp[]): boolean {
  const norm = normPath(filePath);
  return patterns.some((re) => re.test(norm));
}

function isWebFile(filePath: string, webDirs: readonly string[]): boolean {
  if (/\.tsx$|\.jsx$/i.test(filePath)) return true;
  return pathHasSegment(filePath, webDirs);
}

/** Keep the same offsets for code checks and checks that also read literal values. */
function maskSource(raw: string, sheet: boolean, jsx: boolean, html: boolean) {
  if (sheet) {
    // Quoted CSS values can themselves contain comment delimiters. Preserve those values and URL slashes.
    const noComments = raw.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?(?:\*\/|$)|<!--[\s\S]*?(?:-->|$)/g,
      (text) => text.startsWith('/*') || text.startsWith('<!--') ? blank(text) : text);
    return { noComments, codeOnly: noComments };
  }
  const text = html ? raw.replace(/<!--[\s\S]*?(?:-->|$)/g, blank) : raw;
  const { code, comments } = lexJs(text, jsx || html);
  let noComments = '', from = 0;
  for (let i = 0; i < comments.length; i += 2) {
    const start = comments[i] ?? 0, end = comments[i + 1] ?? start;
    noComments += text.slice(from, start) + blank(text.slice(start, end));
    from = end;
  }
  return { noComments: noComments + text.slice(from), codeOnly: code };
}

function findMatchingParen(code: string, openParen: number): number {
  let depth = 0;
  for (let i = openParen; i < code.length; i++) {
    const ch = code[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return code.length;
}

function isCrossModuleInternalImport(spec: string, doorPattern: RegExp): boolean {
  if (!spec.startsWith('../')) return false;
  // Walk past leading ../ segments to find the target module directory and trailing path.
  let rest = spec;
  while (rest.startsWith('../')) rest = rest.slice(3);
  const segs = rest.split('/').filter(Boolean);
  // A relative import like '../foo.ts' (1 seg) is intra-module sibling; '../other/index.ts' (2 segs) is a door.
  if (segs.length < 2) return false;
  const targetFile = segs[segs.length - 1] ?? '';
  if (/\.(?:css|scss|json|svg|png|webp|jpg|jpeg)$/i.test(targetFile)) return false;
  if (segs.length === 2 && doorPattern.test(targetFile)) return false;
  return true;
}

/** Lints a single source file against every UI law. */
export function lintUiLawFile(file: UiLawFile, options: UiLawOptions = {}): readonly UiLawFinding[] {
  const transportDirs = options.transportDirs ?? DEFAULT_TRANSPORT_DIRS;
  const toolDirs = options.toolDirs ?? DEFAULT_TOOL_DIRS;
  const tokenPatterns = options.tokenFilePatterns ?? DEFAULT_TOKEN_PATTERNS;
  const webDirs = options.webDirs ?? DEFAULT_WEB_DIRS;
  const doorPattern = options.doorFilePattern ?? DEFAULT_DOOR_PATTERN;

  const isCss = /\.(?:css|scss)$/i.test(file.path);
  const isTsx = /\.[jt]sx$/i.test(file.path);
  const isPlainTs = /\.ts$/i.test(file.path) && !isTsx;
  const raw = file.content;
  const starts = lineStarts(raw);
  const { noComments, codeOnly } = maskSource(raw, isCss, isTsx, /\.html$/i.test(file.path));
  const findings: UiLawFinding[] = [];
  const add = (rule: UiLawRuleId, offset: number, message: string): void => {
    const line = lineAt(starts, offset), start = starts[line - 1] ?? 0;
    const snippet = raw.slice(start, starts[line]).trim();
    findings.push({ rule, file: file.path, line, column: offset - start + 1, snippet, message });
  };

  // Law 6: /// <reference lib="dom" /> leak in non-web .ts files
  if (isPlainTs && !isWebFile(file.path, webDirs)) {
    const domMatch = DOM_LIB_REF_RE.exec(raw);
    if (domMatch) {
      add('NO_DOM_LIB_REFERENCE', domMatch.index, 'triple-slash lib="dom" reference leaks browser globals into a non-web .ts file');
    }
  }

  // Law 3: raw hex colour outside token files (skipping href="#..." anchors & comments)
  const tokens = isTokenFile(file.path, tokenPatterns);
  if (!tokens) {
    HEX_COLOR_RE.lastIndex = 0;
    for (const m of noComments.matchAll(HEX_COLOR_RE)) {
      const idx = m.index;
      const before = noComments.slice(Math.max(0, idx - 32), idx);
      if (ANCHOR_ATTR_RE.test(before)) continue;
      if (/url\(\s*['"]?$/i.test(before)) continue;
      add('NO_RAW_HEX_COLOR', idx, `raw hex colour "${m[0]}" outside a token file; reference a design token instead`);
    }
  }

  const source = { path: normPath(file.path), raw, noComments, codeOnly, tool: pathHasSegment(file.path, toolDirs) };
  for (const hit of [...appLawHits(source, options), ...markupHits(source, tokens)]) {
    add(hit.rule, hit.offset, hit.message);
  }
  if (isCss) return findings;

  // Law 1: useEffect data fetch
  const useEffectRanges: { readonly start: number; readonly end: number }[] = [];
  for (const m of codeOnly.matchAll(/\buseEffect\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = findMatchingParen(codeOnly, open);
    useEffectRanges.push({ start: open, end: close });
    const body = codeOnly.slice(open + 1, close);
    const fetchHit = FETCH_CALL_RE.exec(body);
    if (fetchHit) {
      add('NO_USE_EFFECT_FETCH', open + 1 + fetchHit.index, 'data fetch inside useEffect; move data loading into a loader/query boundary');
    }
  }

  // Law 2: bare fetch( outside transport dir
  if (!pathHasSegment(file.path, [...transportDirs, ...toolDirs])) {
    for (const m of codeOnly.matchAll(/(?<![.\w$])fetch\s*\(|(?:\b(?:window|globalThis)\.)fetch\s*\(/g)) {
      const idx = m.index;
      const prevChar = codeOnly.slice(Math.max(0, idx - 20), idx).trimEnd();
      if (/\bfunction$|\basync$|\bclass$/.test(prevChar)) continue;
      // Avoid double-reporting if already inside a useEffect? Keep both laws distinct so each rule fires deterministically.
      const insideEffect = useEffectRanges.some((r) => idx >= r.start && idx <= r.end);
      if (insideEffect) continue;
      add('NO_BARE_FETCH', idx, 'bare fetch() call outside a transport directory; route requests through the transport client');
    }
  }

  // Law 4: .toFixed(2) or / 100 float money math in .tsx
  if (isTsx) {
    for (const m of codeOnly.matchAll(/\b(?:price|cost|amount|total|balance|fee|money)\s*[:=]\s*-?\d+\.\d+\b/gi)) {
      add('NO_FLOAT_MONEY_MATH', m.index, 'use integer minor units for money literals');
    }
    for (const m of codeOnly.matchAll(/\.toFixed\s*\(\s*2\s*\)/g)) {
      if (!isMoneyMath(codeOnly, raw, m.index)) continue;
      add('NO_FLOAT_MONEY_MATH', m.index, 'float money formatting (.toFixed(2)) in .tsx; format integer minor units via a money helper');
    }
    for (const m of codeOnly.matchAll(/(?<![/])\/\s*100(?:\.0+)?\b/g)) {
      if (!isMoneyMath(codeOnly, raw, m.index)) continue;
      add('NO_FLOAT_MONEY_MATH', m.index, 'float money division (/ 100) in .tsx; keep money in integer minor units');
    }
  }

  // Law 5: cross-module internal imports
  IMPORT_SPEC_RE.lastIndex = 0;
  for (const m of codeOnly.matchAll(IMPORT_SPEC_RE)) {
    const rawMatch = raw.slice(m.index, m.index + m[0].length);
    const anchorIdx = rawMatch.lastIndexOf(m[1] !== undefined ? 'from' : '(');
    const quoteMatch = /['"]([^'"]+)['"]/.exec(rawMatch.slice(anchorIdx >= 0 ? anchorIdx : 0));
    const spec = quoteMatch?.[1] ?? '';
    if (spec && isCrossModuleInternalImport(spec, doorPattern)) {
      add('NO_CROSS_MODULE_INTERNAL_IMPORT', m.index,
        `cross-module internal import "${spec}"; import the other module through its door (index.ts or *.api.ts)`);
    }
  }

  for (const m of codeOnly.matchAll(/\bdangerouslySetInnerHTML\s*[:=]/g)) {
    add('NO_RAW_INNER_HTML', m.index, 'render text instead of injecting raw HTML');
  }

  // Law 7: raw innerHTML / outerHTML / insertAdjacentHTML writes bypassing escaped html`...`
  for (const m of codeOnly.matchAll(/\.(?:innerHTML|outerHTML)\s*\+?=\s*|\binsertAdjacentHTML\s*\(/g)) {
    const afterStart = m.index + m[0].length;
    const rhsRaw = noComments.slice(afterStart).trimStart();
    if (m[0].includes('insertAdjacentHTML')) {
      // Check second argument after the position comma.
      const comma = rhsRaw.indexOf(',');
      const arg2 = comma >= 0 ? rhsRaw.slice(comma + 1).trimStart() : '';
      if (/^html\s*`/.test(arg2)) continue;
    } else if (/^html\s*`/.test(rhsRaw)) {
      continue;
    }
    add('NO_RAW_INNER_HTML', m.index, 'raw HTML sink write bypasses escaped html`...` tagged template');
  }

  return findings;
}

/** Lints a batch of source files against every UI law. */
export function lintUiLaws(files: readonly UiLawFile[], options: UiLawOptions = {}): UiLawReport {
  const findings = files.flatMap((file) => lintUiLawFile(file, options));
  return { ok: findings.length === 0, checkedFiles: files.length, findings };
}
