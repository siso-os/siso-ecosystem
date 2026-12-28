// Pure config-driven CSS dead-code census & surgical `--fix` rewriter:
// detects dead rules, dead selectors, unused custom properties, dead @keyframes, orphan sheets,
// and empty sheets while preserving @layer order, vendor-pseudo selector lists, and runtime prefix/suffix patterns.
import {
  extractAnimationNames,
  extractImportTargets,
  extractSelectorTokens,
  extractVarRefs,
  hasVendorPseudo,
  isLayerOrderStatement,
  parseCss,
  type CssAtRuleNode,
  type CssDeclarationNode,
  type CssNode,
  type CssRuleNode,
  type CssSelectorSpan,
} from './css-parse.ts';

export interface CssCensusFile {
  readonly path: string;
  readonly content: string;
}

export interface CssSourceFile {
  readonly path: string;
  readonly content: string;
}

export interface CssCensusConfig {
  /** Runtime class/token/keyframe prefixes to preserve (merged with auto-detected template patterns). */
  readonly preservePrefixes?: readonly string[];
  /** Runtime class/token/keyframe suffixes to preserve (merged with auto-detected template patterns). */
  readonly preserveSuffixes?: readonly string[];
  /** Exact or regex strings of selectors to always preserve. */
  readonly preserveSelectors?: readonly string[];
  /** Custom property names to always preserve. */
  readonly preserveCustomProps?: readonly string[];
  /** Keyframes names to always preserve. */
  readonly preserveKeyframes?: readonly string[];
  /** CSS sheet paths considered entrypoints (never flagged as orphan sheets). */
  readonly entrySheets?: readonly string[];
  /** Apply surgical fixes to produce `fixedFiles`. */
  readonly fix?: boolean;
}

export type CssCensusFindingKind =
  | 'dead-rule'
  | 'dead-selector'
  | 'unused-token'
  | 'dead-keyframes'
  | 'orphan-sheet'
  | 'empty-sheet';

export interface CssCensusFinding {
  readonly kind: CssCensusFindingKind;
  readonly file: string;
  readonly line: number;
  readonly name: string;
  readonly message: string;
  readonly fixable: boolean;
}

export interface CssCensusFixedFile {
  readonly path: string;
  readonly content: string;
  readonly changed: boolean;
}

export interface CssUsageIndex {
  readonly classes: ReadonlySet<string>;
  readonly ids: ReadonlySet<string>;
  readonly tags: ReadonlySet<string>;
  readonly varRefs: ReadonlySet<string>;
  readonly keyframesRefs: ReadonlySet<string>;
  readonly referencedSheets: ReadonlySet<string>;
  readonly dynamicPrefixes: readonly string[];
  readonly dynamicSuffixes: readonly string[];
}

export interface CssCensusReport {
  readonly ok: boolean;
  readonly findings: readonly CssCensusFinding[];
  readonly usage: CssUsageIndex;
  readonly fixedFiles: readonly CssCensusFixedFile[];
  readonly preservedCount: number;
}

interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

const ALWAYS_LIVE_TAGS = new Set([
  'html', 'body', 'head', 'root', 'main', 'header', 'footer', 'nav', 'section', 'article',
  'aside', 'a', 'button', 'input', 'select', 'textarea', 'label', 'form', 'img', 'svg',
  'path', 'p', 'span', 'div', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'table', 'thead', 'tbody', 'tr', 'th', 'td', 'code', 'pre', 'strong', 'em', 'hr',
]);

const normPath = (raw: string): string => raw.split(/[?#]/)[0]?.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase() ?? '';
const basename = (raw: string): string => {
  const n = normPath(raw);
  const idx = n.lastIndexOf('/');
  return idx >= 0 ? n.slice(idx + 1) : n;
};

function matchesPrefixOrSuffix(name: string, prefixes: readonly string[], suffixes: readonly string[]): boolean {
  for (const p of prefixes) if (p !== '' && name.startsWith(p)) return true;
  for (const s of suffixes) if (s !== '' && name.endsWith(s)) return true;
  return false;
}

function addTokensFromString(raw: string, classes: Set<string>, ids: Set<string>, varRefs: Set<string>, keyframesRefs: Set<string>): void {
  for (const m of raw.matchAll(/--[a-zA-Z][a-zA-Z0-9_-]*/g)) varRefs.add(m[0]);
  for (const tok of raw.split(/[\s'"`{}(),;:=<>[\]|&!?]+/)) {
    if (!tok) continue;
    if (tok.startsWith('.') && /^\.[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(tok)) {
      classes.add(tok.slice(1));
    } else if (tok.startsWith('#') && /^#[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(tok)) {
      ids.add(tok.slice(1));
    } else if (/^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(tok)) {
      classes.add(tok);
      keyframesRefs.add(tok);
    }
  }
}

function collectDynamicAffixes(src: string, prefixes: Set<string>, suffixes: Set<string>): void {
  // Template literals: `tier-${x}`, `${state}-badge`, `is-${x}-open`
  for (const m of src.matchAll(/`([^`]*\$\{[^`]*\}[^`]*)`/g)) {
    const tpl = m[1] ?? '';
    for (const pm of tpl.matchAll(/(?:^|[\s'"`])([a-zA-Z_-][a-zA-Z0-9_-]*-)\$\{/g)) {
      if (pm[1]) prefixes.add(pm[1]);
    }
    for (const sm of tpl.matchAll(/\}\s*(-[a-zA-Z0-9_-]+)/g)) {
      if (sm[1]) suffixes.add(sm[1]);
    }
  }
  // String concatenation: 'tier-' + x  or  x + '-badge'
  for (const pm of src.matchAll(/['"]([a-zA-Z_-][a-zA-Z0-9_-]*-)['"]\s*\+/g)) {
    if (pm[1]) prefixes.add(pm[1]);
  }
  for (const sm of src.matchAll(/\+\s*['"](-[a-zA-Z0-9_-]+)['"]/g)) {
    if (sm[1]) suffixes.add(sm[1]);
  }
}

/** Builds a usage index from HTML/JS/TS/TSX sources and CSS files (including runtime prefix/suffix patterns). */
export function buildCssUsageIndex(
  sources: readonly CssSourceFile[],
  cssFiles: readonly CssCensusFile[],
  config: CssCensusConfig = {},
): CssUsageIndex {
  const classes = new Set<string>();
  const ids = new Set<string>();
  const tags = new Set<string>();
  const varRefs = new Set<string>();
  const keyframesRefs = new Set<string>();
  const referencedSheets = new Set<string>();
  const prefixSet = new Set<string>(config.preservePrefixes ?? []);
  const suffixSet = new Set<string>(config.preserveSuffixes ?? []);

  for (const entry of config.entrySheets ?? []) referencedSheets.add(normPath(entry));

  for (const src of sources) {
    const content = src.content;
    const isHtml = /\.html?$/i.test(src.path);

    if (isHtml) {
      for (const m of content.matchAll(/<([a-zA-Z][a-zA-Z0-9-]*)\b/g)) {
        if (m[1]) tags.add(m[1].toLowerCase());
      }
      for (const m of content.matchAll(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
        const val = m[1] ?? m[2] ?? '';
        for (const c of val.split(/\s+/)) if (c) classes.add(c);
      }
      for (const m of content.matchAll(/\bid\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
        const val = m[1] ?? m[2] ?? '';
        if (val) ids.add(val);
      }
      for (const m of content.matchAll(/<link\b[^>]*\bhref\s*=\s*(?:"([^"]*\.css[^"]*)"|'([^']*\.css[^']*)')/gi)) {
        const href = m[1] ?? m[2] ?? '';
        if (href) referencedSheets.add(normPath(href));
      }
    } else {
      collectDynamicAffixes(content, prefixSet, suffixSet);
      // JSX tags
      for (const m of content.matchAll(/<([a-z][a-z0-9-]*)\b/g)) {
        if (m[1]) tags.add(m[1].toLowerCase());
      }
      // Static imports/requires of CSS files
      for (const m of content.matchAll(/(?:import|require)\s*\(?\s*['"]([^'"]+\.css(?:[?#][^'"]*)?)['"]/g)) {
        if (m[1]) referencedSheets.add(normPath(m[1]));
      }
      // Quoted string literals (classes, IDs, vars, animations)
      for (const m of content.matchAll(/'([^'\n]*)'|"([^"\n]*)"|`([^`]*)`/g)) {
        const raw = m[1] ?? m[2] ?? m[3] ?? '';
        addTokensFromString(raw, classes, ids, varRefs, keyframesRefs);
      }
      // Explicit classList / querySelector / getElementById / setProperty hints
      for (const m of content.matchAll(/\b(?:id|htmlFor)\s*=\s*['"]([^'"]+)['"]/g)) {
        if (m[1]) ids.add(m[1]);
      }
      for (const m of content.matchAll(/classList\.(?:add|remove|toggle|contains)\(([^)]*)\)/g)) {
        addTokensFromString(m[1] ?? '', classes, ids, varRefs, keyframesRefs);
      }
    }
  }

  // Cross-file CSS references: var(--foo), animation names, @import targets
  const walkDeclarations = (nodes: readonly CssNode[]): void => {
    for (const node of nodes) {
      if (node.kind === 'rule') {
        for (const decl of node.declarations) {
          for (const v of extractVarRefs(decl.value)) varRefs.add(v);
          for (const kf of extractAnimationNames(decl.property, decl.value)) keyframesRefs.add(kf);
        }
        walkDeclarations(node.children);
      } else {
        for (const decl of node.declarations) {
          for (const v of extractVarRefs(decl.value)) varRefs.add(v);
          for (const kf of extractAnimationNames(decl.property, decl.value)) keyframesRefs.add(kf);
        }
        walkDeclarations(node.children);
      }
    }
  };

  for (const file of cssFiles) {
    const ast = parseCss(file.content);
    walkDeclarations(ast.nodes);
    for (const target of extractImportTargets(file.content)) {
      referencedSheets.add(normPath(target));
    }
  }

  return {
    classes,
    ids,
    tags,
    varRefs,
    keyframesRefs,
    referencedSheets,
    dynamicPrefixes: [...prefixSet].toSorted(),
    dynamicSuffixes: [...suffixSet].toSorted(),
  };
}

function sheetIsReferenced(sheetPath: string, referencedSheets: ReadonlySet<string>): boolean {
  const norm = normPath(sheetPath);
  const base = basename(sheetPath);
  for (const ref of referencedSheets) {
    if (ref === norm || norm.endsWith(`/${ref}`) || ref.endsWith(`/${norm}`) || basename(ref) === base) {
      return true;
    }
  }
  return false;
}

function selectorMatchesPreserveList(selector: string, patterns: readonly string[]): boolean {
  for (const pat of patterns) {
    if (selector === pat || selector.includes(pat)) return true;
  }
  return false;
}

function isSelectorLive(
  selector: string,
  usage: CssUsageIndex,
  config: CssCensusConfig,
): { readonly live: boolean; readonly preserved: boolean } {
  if (hasVendorPseudo(selector)) return { live: true, preserved: true };
  if (selectorMatchesPreserveList(selector, config.preserveSelectors ?? [])) {
    return { live: true, preserved: true };
  }
  const trimmed = selector.trim();
  if (trimmed === '*' || trimmed === ':root' || trimmed === ':host' || trimmed === 'from' || trimmed === 'to' || /^\d+%$/.test(trimmed)) {
    return { live: true, preserved: true };
  }

  const tokens = extractSelectorTokens(trimmed);
  if (tokens.classes.length === 0 && tokens.ids.length === 0 && tokens.tags.length === 0 && tokens.attrs.length > 0) {
    return { live: true, preserved: false };
  }

  let preserved = false;
  for (const cls of tokens.classes) {
    if (matchesPrefixOrSuffix(cls, usage.dynamicPrefixes, usage.dynamicSuffixes)) {
      preserved = true;
      continue;
    }
    if (!usage.classes.has(cls)) return { live: false, preserved: false };
  }
  for (const id of tokens.ids) {
    if (matchesPrefixOrSuffix(id, usage.dynamicPrefixes, usage.dynamicSuffixes)) {
      preserved = true;
      continue;
    }
    if (!usage.ids.has(id)) return { live: false, preserved: false };
  }
  if (tokens.classes.length === 0 && tokens.ids.length === 0 && tokens.tags.length > 0) {
    for (const tag of tokens.tags) {
      if (!ALWAYS_LIVE_TAGS.has(tag) && !usage.tags.has(tag)) return { live: false, preserved: false };
    }
  }
  return { live: true, preserved };
}

function isEmptySheet(nodes: readonly CssNode[]): boolean {
  for (const node of nodes) {
    if (node.kind === 'rule') return false;
    if (isLayerOrderStatement(node)) return false;
    if (node.name === 'import' || node.name === 'font-face' || node.name === 'property' || node.name === 'charset' || node.name === 'namespace') {
      return false;
    }
    if (node.hasBlock && (node.declarations.length > 0 || !isEmptySheet(node.children))) {
      return false;
    }
  }
  return true;
}

function expandRemovalRange(source: string, start: number, end: number): readonly [number, number] {
  let s = start;
  let e = end;
  // Consume leading spaces/tabs on the same line if nothing precedes the node on that line.
  let ls = s;
  while (ls > 0 && (source[ls - 1] === ' ' || source[ls - 1] === '\t')) ls -= 1;
  if (ls === 0 || source[ls - 1] === '\n') s = ls;
  // Consume trailing spaces/tabs and a single newline if present.
  while (e < source.length && (source[e] === ' ' || source[e] === '\t')) e += 1;
  if (source[e] === '\r' && source[e + 1] === '\n') e += 2;
  else if (source[e] === '\n') e += 1;
  return [s, e];
}

function applyEdits(source: string, edits: readonly TextEdit[]): string {
  if (edits.length === 0) return source;
  const sorted = edits.toSorted((a, b) => b.start - a.start || b.end - a.end);
  let out = source;
  let lastStart = source.length + 1;
  for (const edit of sorted) {
    if (edit.end > lastStart) continue;
    out = `${out.slice(0, edit.start)}${edit.replacement}${out.slice(edit.end)}`;
    lastStart = edit.start;
  }
  return out;
}

function hasAnyLiveCustomProp(
  declarations: readonly CssDeclarationNode[],
  usage: CssUsageIndex,
  preserveProps: ReadonlySet<string>,
): boolean {
  for (const d of declarations) {
    if (!d.isCustomProp) continue;
    if (
      preserveProps.has(d.property)
      || usage.varRefs.has(d.property)
      || matchesPrefixOrSuffix(d.property.slice(2), usage.dynamicPrefixes, usage.dynamicSuffixes)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Runs a config-driven CSS dead-code census across CSS files and source files.
 * Detects dead rules, dead selectors, unused custom properties, dead `@keyframes`,
 * orphan sheets, and empty sheets. When `config.fix` is true, also returns surgically
 * fixed file contents preserving `@layer` order, vendor-pseudo selector lists, and runtime patterns.
 */
export function runCssCensus(
  cssFiles: readonly CssCensusFile[],
  sources: readonly CssSourceFile[],
  config: CssCensusConfig = {},
): CssCensusReport {
  const usage = buildCssUsageIndex(sources, cssFiles, config);
  const preserveProps = new Set<string>(config.preserveCustomProps ?? []);
  const preserveKeyframes = new Set<string>(config.preserveKeyframes ?? []);
  const findings: CssCensusFinding[] = [];
  const fixedFiles: CssCensusFixedFile[] = [];
  let preservedCount = 0;

  for (const file of cssFiles) {
    const ast = parseCss(file.content);
    const edits: TextEdit[] = [];

    if (isEmptySheet(ast.nodes)) {
      findings.push({
        kind: 'empty-sheet',
        file: file.path,
        line: 1,
        name: file.path,
        message: `stylesheet ${file.path} has no rules, declarations, imports, or @layer statements`,
        fixable: false,
      });
    }

    if (sources.length > 0 && !sheetIsReferenced(file.path, usage.referencedSheets)) {
      findings.push({
        kind: 'orphan-sheet',
        file: file.path,
        line: 1,
        name: file.path,
        message: `stylesheet ${file.path} is not imported or linked by any source file`,
        fixable: false,
      });
    }

    const inspectDeclarations = (decls: readonly CssDeclarationNode[]): void => {
      for (const decl of decls) {
        if (!decl.isCustomProp) continue;
        const bare = decl.property.slice(2);
        if (preserveProps.has(decl.property) || matchesPrefixOrSuffix(bare, usage.dynamicPrefixes, usage.dynamicSuffixes)) {
          preservedCount += 1;
          continue;
        }
        if (!usage.varRefs.has(decl.property)) {
          findings.push({
            kind: 'unused-token',
            file: file.path,
            line: decl.line,
            name: decl.property,
            message: `custom property ${decl.property} is declared but never referenced via var(${decl.property})`,
            fixable: true,
          });
          if (config.fix) {
            const [s, e] = expandRemovalRange(file.content, decl.start, decl.end);
            edits.push({ start: s, end: e, replacement: '' });
          }
        }
      }
    };

    const visitRule = (rule: CssRuleNode, insideKeyframes: boolean): void => {
      if (insideKeyframes) {
        inspectDeclarations(rule.declarations);
        return;
      }

      const ruleHasVendorPseudo = rule.selectors.some((s) => hasVendorPseudo(s.text));
      const statuses = rule.selectors.map((sel) => ({
        sel,
        ...isSelectorLive(sel.text, usage, config),
      }));

      for (const st of statuses) {
        if (st.preserved) preservedCount += 1;
      }

      const liveSelectors: CssSelectorSpan[] = [];
      const deadSelectors: CssSelectorSpan[] = [];
      for (const st of statuses) {
        if (st.live) liveSelectors.push(st.sel);
        else deadSelectors.push(st.sel);
      }

      if (rule.selectors.length > 0 && liveSelectors.length === 0) {
        // Keep rule if it carries live custom property declarations (e.g. scoped theme override).
        if (hasAnyLiveCustomProp(rule.declarations, usage, preserveProps)) {
          inspectDeclarations(rule.declarations);
          for (const child of rule.children) visitNode(child, false);
          return;
        }
        findings.push({
          kind: 'dead-rule',
          file: file.path,
          line: rule.line,
          name: rule.selector,
          message: `dead CSS rule "${rule.selector}" matches no referenced selector`,
          fixable: true,
        });
        if (config.fix) {
          const [s, e] = expandRemovalRange(file.content, rule.start, rule.end);
          edits.push({ start: s, end: e, replacement: '' });
        }
        return;
      }

      if (deadSelectors.length > 0 && !ruleHasVendorPseudo) {
        for (const dead of deadSelectors) {
          findings.push({
            kind: 'dead-selector',
            file: file.path,
            line: rule.line,
            name: dead.text,
            message: `unused selector "${dead.text}" inside rule "${rule.selector}"`,
            fixable: true,
          });
        }
        if (config.fix) {
          edits.push({
            start: rule.headerStart,
            end: rule.headerEnd,
            replacement: liveSelectors.map((s) => s.text).join(', '),
          });
        }
      }

      inspectDeclarations(rule.declarations);
      for (const child of rule.children) visitNode(child, false);
    };

    const visitAtRule = (node: CssAtRuleNode): void => {
      // Always preserve @layer statements and wrappers to maintain cascade order.
      if (isLayerOrderStatement(node)) {
        preservedCount += 1;
        return;
      }
      if (node.name === 'layer' && node.hasBlock) {
        preservedCount += 1;
        for (const child of node.children) visitNode(child, false);
        return;
      }
      if (node.name === 'keyframes' || node.name === '-webkit-keyframes' || node.name === '-moz-keyframes') {
        const kfName = node.prelude.trim();
        if (preserveKeyframes.has(kfName) || matchesPrefixOrSuffix(kfName, usage.dynamicPrefixes, usage.dynamicSuffixes)) {
          preservedCount += 1;
          return;
        }
        if (kfName !== '' && !usage.keyframesRefs.has(kfName)) {
          findings.push({
            kind: 'dead-keyframes',
            file: file.path,
            line: node.line,
            name: kfName,
            message: `@${node.name} ${kfName} is declared but never referenced by animation / animation-name`,
            fixable: true,
          });
          if (config.fix) {
            const [s, e] = expandRemovalRange(file.content, node.start, node.end);
            edits.push({ start: s, end: e, replacement: '' });
          }
          return;
        }
        for (const child of node.children) visitNode(child, true);
        return;
      }
      inspectDeclarations(node.declarations);
      for (const child of node.children) visitNode(child, false);
    };

    const visitNode = (node: CssNode, insideKeyframes: boolean): void => {
      if (node.kind === 'rule') visitRule(node, insideKeyframes);
      else visitAtRule(node);
    };

    for (const node of ast.nodes) visitNode(node, false);

    if (config.fix) {
      const next = applyEdits(file.content, edits);
      fixedFiles.push({ path: file.path, content: next, changed: next !== file.content });
    }
  }

  return {
    ok: findings.length === 0,
    findings,
    usage,
    fixedFiles,
    preservedCount,
  };
}
