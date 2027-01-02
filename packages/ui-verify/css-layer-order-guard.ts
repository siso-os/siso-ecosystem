// css-layer-order-guard: catches CSS Cascade Layer inversion (body/preload/lazy stylesheets without a
// <head> @layer anchor, @import layer() before anchor, Tailwind v4 & custom layer orders), unexpanded
// relative @import inside/after @layer blocks, and real-browser @layer reset regressions.

export interface CssFileInput { readonly name: string; readonly content: string }
export interface HtmlLayerOrderOptions { readonly hasLazyCssChunks?: boolean; readonly layerOrder?: readonly string[]; readonly htmlPath?: string }
export type LayerOrderViolationCode =
  | 'BODY_STYLESHEET_WITHOUT_HEAD_LAYER_ANCHOR'
  | 'LAZY_CSS_WITHOUT_HEAD_LAYER_ANCHOR'
  | 'HEAD_LAYER_ORDER_INVERTED'
  | 'UNEXPANDED_RELATIVE_IMPORT_IN_OR_AFTER_LAYER';
export interface LayerOrderViolation { readonly code: LayerOrderViolationCode; readonly where: string; readonly detail: string; readonly fix: string }
export interface LayerOrderAuditResult {
  readonly ok: boolean; readonly headDeclaredLayers: readonly string[];
  readonly bodyStylesheetCount: number; readonly violations: readonly LayerOrderViolation[];
}

export type ControlStyleRole = 'primary-button' | 'bordered-input' | 'selected-card';
export interface ComputedControlSample {
  readonly selector: string; readonly role: ControlStyleRole;
  readonly backgroundColor: string; readonly borderRadius: string; readonly paddingLeft: string; readonly borderWidth: string;
}
export type ResetRegressionViolationCode = 'EMPTY_CONTROL_SAMPLES' | 'PRIMARY_BUTTON_RESET_NUKE' | 'BORDERED_CONTROL_RESET_NUKE';
export interface ResetRegressionViolation {
  readonly code: ResetRegressionViolationCode; readonly selector: string;
  readonly role: ControlStyleRole | 'none'; readonly detail: string; readonly fix: string;
}
export interface ResetRegressionAuditResult { readonly ok: boolean; readonly checked: number; readonly violations: readonly ResetRegressionViolation[] }

const RESET_STACK: readonly string[] = ['reset', 'base', 'kit', 'app', 'utilities', 'overrides'];
const TAILWIND_V4_STACK: readonly string[] = ['theme', 'base', 'components', 'utilities'];
const IMPORT_TARGET_RE = /^@import\s+(?:url\(\s*)?(?:'([^']+)'|"([^"]+)"|([^'"\s);]+))/i;
const EXTERNAL_URL_RE = /^(?:https?:|\/\/|data:|\/)/i;

const mkLayerViolation = (code: LayerOrderViolationCode, where: string, detail: string, fix: string): LayerOrderViolation => ({ code, where, detail, fix });
const mkResetViolation = (code: ResetRegressionViolationCode, selector: string, role: ControlStyleRole | 'none', detail: string, fix: string) =>
  ({ code, selector, role, detail, fix }) satisfies ResetRegressionViolation;

const stripHtmlComments = (html: string): string => html.replace(/<!--[\s\S]*?-->/g, '');
const stripCssComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
const REMOTE_URL_RE = /^(?:https?:|\/\/|data:)/i;
const normAsset = (raw: string): string => raw.replaceAll('\\', '/').split(/[?#]/)[0]?.replace(/^\.?\/+/, '').toLowerCase() ?? '';
const attrVal = (attrs: string, name: string): string => {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`, 'i').exec(attrs);
  return (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
};

function resolveRelativeAsset(htmlPath: string, href: string): string {
  const cleanHref = href.split(/[?#]/)[0]?.trim() ?? '';
  if (cleanHref === '' || cleanHref.startsWith('/') || REMOTE_URL_RE.test(cleanHref)) return '';
  const segs = normAsset(htmlPath).split('/').slice(0, -1).filter(Boolean);
  for (const part of cleanHref.replaceAll('\\', '/').split('/')) {
    if (part === '..') { if (segs.length > 0) segs.pop(); } else if (part !== '' && part !== '.') segs.push(part.toLowerCase());
  }
  return segs.join('/');
}

function extractHeadAndAfter(html: string): { readonly head: string; readonly afterHead: string } {
  const clean = stripHtmlComments(html);
  const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head\s*>/i.exec(clean);
  if (headMatch) return { head: headMatch[1] ?? '', afterHead: clean.slice(headMatch.index + headMatch[0].length) };
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)(?:<\/body\s*>|$)/i.exec(clean);
  return bodyMatch ? { head: clean.slice(0, bodyMatch.index), afterHead: bodyMatch[0] } : { head: clean, afterHead: '' };
}

function isStylesheetLink(attrs: string): boolean {
  const relTokens = attrVal(attrs, 'rel').toLowerCase().split(/\s+/);
  if (relTokens.includes('stylesheet')) return true;
  return relTokens.includes('preload') && attrVal(attrs, 'as').toLowerCase() === 'style' && /\bstylesheet\b/i.test(attrVal(attrs, 'onload'));
}

export function extractStylesheetHrefs(html: string): readonly string[] {
  const hrefs: string[] = [];
  for (const m of stripHtmlComments(html).matchAll(/<link\b([^>]*?)>/gi)) {
    const attrs = m[1] ?? '';
    const href = isStylesheetLink(attrs) ? attrVal(attrs, 'href') : '';
    if (href !== '') hrefs.push(href);
  }
  return hrefs;
}

const matchesSuffix = (file: CssFileInput, suffix: string): boolean => { const n = normAsset(file.name); return n === suffix || n.endsWith(`/${suffix}`); };

export function matchCssFile(
  href: string, cssFiles: readonly CssFileInput[], htmlPath?: string, mode: 'scoped' | 'strict' = 'scoped',
): CssFileInput | undefined {
  const trimmed = href.trim();
  if (trimmed === '' || REMOTE_URL_RE.test(trimmed)) return undefined;
  const rel = htmlPath === undefined ? '' : resolveRelativeAsset(htmlPath, trimmed);
  if (rel !== '') { const hit = cssFiles.find((f) => normAsset(f.name) === rel); if (hit) return hit; }
  const target = normAsset(trimmed);
  if (target === '') return undefined;
  const direct = cssFiles.find((f) => { const n = normAsset(f.name); return n === target || n.endsWith(`/${target}`) || target.endsWith(`/${n}`); });
  if (direct || mode === 'strict') return direct;
  const segs = target.split('/').filter(Boolean);
  for (let i = 1; i <= segs.length - 2; i++) {
    const mounted = cssFiles.find((f) => matchesSuffix(f, segs.slice(i).join('/')));
    if (mounted) return mounted;
  }
  if (segs.length >= 2) {
    const byBase = cssFiles.filter((f) => matchesSuffix(f, segs.at(-1) ?? ''));
    if (byBase.length === 1) return byBase[0];
  }
  return undefined;
}

function collectCssPreludeLayers(css: string, out: string[]): void {
  const clean = stripCssComments(css);
  const firstBrace = maskCssStringsAndComments(css).indexOf('{');
  const prelude = firstBrace >= 0 ? clean.slice(0, firstBrace) : clean;
  const push = (raw: string): void => { const n = raw.trim().toLowerCase(); if (n !== '' && !out.includes(n)) out.push(n); };
  const stmtRe = /@layer\s+([^{};@]+);|@import\b[^;]*\blayer\(\s*([^)\s]+)\s*\)[^;]*;/gi;
  for (const m of prelude.matchAll(stmtRe)) {
    if (m[1] !== undefined) { for (const name of m[1].split(',')) push(name); }
    else if (m[2] !== undefined) push(m[2]);
  }
}

function extractHeadLayersAndCount(
  headHtml: string, cssFiles: readonly CssFileInput[], htmlPath?: string,
): { readonly layers: readonly string[]; readonly headStyles: number } {
  const layers: string[] = [];
  let headStyles = 0;
  let seenLayerBlock = false;
  const tokenRe = /<style\b[^>]*>([\s\S]*?)<\/style\s*>|<link\b([^>]*?)>/gi;
  for (const m of headHtml.matchAll(tokenRe)) {
    let css: string | undefined;
    if (m[1] !== undefined) { headStyles++; css = m[1]; }
    else if (m[2] !== undefined && isStylesheetLink(m[2])) { headStyles++; css = matchCssFile(attrVal(m[2], 'href'), cssFiles, htmlPath)?.content; }
    if (css === undefined) continue;
    if (!seenLayerBlock) collectCssPreludeLayers(css, layers);
    if (/@layer\s+[^{};@]+\{/i.test(stripCssComments(css))) seenLayerBlock = true;
  }
  return { layers, headStyles };
}

function countBodyStylesheetTriggers(afterHead: string, headStyles: number): number {
  let count = 0;
  for (const m of afterHead.matchAll(/<link\b([^>]*?)>/gi)) {
    if (isStylesheetLink(m[1] ?? '')) count++;
  }
  if (headStyles > 0) {
    for (const m of afterHead.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
      if (/@layer\s+reset\b/i.test(stripCssComments(m[1] ?? ''))) count++;
    }
  }
  return count;
}

function checkOrderedStack(declared: readonly string[], expected: readonly string[]): { readonly valid: boolean; readonly inverted: readonly string[] } {
  const present = expected.filter((l) => declared.includes(l));
  if (present.length < 2) return { valid: false, inverted: [] };
  const inverted: string[] = [];
  for (let i = 1; i < present.length; i++) {
    const prev = present[i - 1] ?? '';
    const curr = present[i] ?? '';
    if (declared.indexOf(curr) < declared.indexOf(prev)) inverted.push(`${curr} before ${prev}`);
  }
  if (inverted.length > 0) return { valid: false, inverted };
  const anchor = expected[0] ?? '';
  return { valid: present[0] === anchor, inverted: [] };
}

function evaluateHeadLayerAnchor(
  layers: readonly string[], customOrder?: readonly string[],
): { readonly valid: boolean; readonly inverted: readonly string[] } {
  if (customOrder && customOrder.length >= 2) return checkOrderedStack(layers, customOrder.map((l) => l.toLowerCase()));
  if (layers.includes('reset')) return checkOrderedStack(layers, RESET_STACK);
  return checkOrderedStack(layers, TAILWIND_V4_STACK);
}

const lineNumberAt = (text: string, index: number): number => text.slice(0, index).split('\n').length;

function maskCssStringsAndComments(text: string): string {
  const chars: string[] = [];
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? '';
    const next = text[i + 1] ?? '';
    if (quote !== null) {
      if (ch === '\\') { chars.push(' ', ' '); i++; continue; }
      if (ch === quote) quote = null;
      chars.push(ch === '\n' ? '\n' : ' ');
      continue;
    }
    if (ch === '/' && next === '*') {
      chars.push(' ', ' ');
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) { chars.push(text[i] === '\n' ? '\n' : ' '); i++; }
      chars.push(' ', ' ');
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; chars.push(' '); continue; }
    chars.push(ch);
  }
  return chars.join('');
}

function findUnexpandedRelativeImports(cssFile: CssFileInput): readonly LayerOrderViolation[] {
  const raw = cssFile.content;
  const masked = maskCssStringsAndComments(raw);
  const violations: LayerOrderViolation[] = [];
  let braceDepth = 0;
  let layerBlockSeen = false;
  const layerDepths: number[] = [];

  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i] ?? '';
    if (ch === '{') { braceDepth++; continue; }
    if (ch === '}') { if (layerDepths.at(-1) === braceDepth) layerDepths.pop(); braceDepth = Math.max(0, braceDepth - 1); continue; }
    if (ch !== '@') continue;
    const maskedTail = masked.slice(i);
    if (/^@layer\b/i.test(maskedTail)) {
      const semi = maskedTail.indexOf(';');
      const brace = maskedTail.indexOf('{');
      if (brace > 0 && (semi < 0 || brace < semi)) { layerBlockSeen = true; layerDepths.push(braceDepth + 1); }
    } else if (layerDepths.length > 0 || layerBlockSeen) {
      const imp = IMPORT_TARGET_RE.exec(raw.slice(i));
      const target = imp?.[1] ?? imp?.[2] ?? imp?.[3] ?? '';
      if (target !== '' && !EXTERNAL_URL_RE.test(target)) {
        const placement = layerDepths.length > 0 ? 'inside an @layer block' : 'after an @layer block';
        const where = `${cssFile.name}:${String(lineNumberAt(raw, i))}`;
        const detail = `unexpanded relative @import "${target}" appears ${placement}`;
        const fix = 'Inline or hoist relative CSS @import statements above all @layer blocks before shipping.';
        violations.push(mkLayerViolation('UNEXPANDED_RELATIVE_IMPORT_IN_OR_AFTER_LAYER', where, detail, fix));
      }
    }
  }
  return violations;
}

/** Audit HTML shell layer anchoring (inline `<style>` or matched `<head>` CSS) and CSS `@import` placement. */
export function auditHtmlLayerOrder(
  html: string, cssFiles: readonly CssFileInput[] = [], opts: HtmlLayerOrderOptions = {},
): LayerOrderAuditResult {
  const { head, afterHead } = extractHeadAndAfter(html);
  const { layers: headDeclaredLayers, headStyles } = extractHeadLayersAndCount(head, cssFiles, opts.htmlPath);
  const bodyStylesheetCount = countBodyStylesheetTriggers(afterHead, headStyles);
  const anchor = evaluateHeadLayerAnchor(headDeclaredLayers, opts.layerOrder);
  const violations: LayerOrderViolation[] = [];

  if (anchor.inverted.length > 0) {
    const fix = 'Declare `@layer reset, base, kit, app, utilities, overrides;` (or configured layerOrder) first in <head>.';
    violations.push(mkLayerViolation('HEAD_LAYER_ORDER_INVERTED', 'html:<head>', `CSS @layer order inverted in <head>: ${anchor.inverted.join(', ')}`, fix));
  }
  if (bodyStylesheetCount > 0 && !anchor.valid && anchor.inverted.length === 0) {
    const detail = `found ${String(bodyStylesheetCount)} stylesheet trigger(s) after </head> without a <head> @layer anchor`;
    const fix = 'Add `<style>@layer reset, base, kit, app, utilities, overrides;</style>` in <head> before stylesheets.';
    violations.push(mkLayerViolation('BODY_STYLESHEET_WITHOUT_HEAD_LAYER_ANCHOR', 'html:<body>', detail, fix));
  }
  const multiBundleReset = cssFiles.length >= 2 && cssFiles.some((f) => /@layer\s+reset\s*\{/i.test(stripCssComments(f.content)));
  if ((opts.hasLazyCssChunks === true || multiBundleReset) && !anchor.valid && anchor.inverted.length === 0) {
    const detail = 'multiple/lazy CSS bundles with @layer reset lack a <head> @layer order anchor';
    const fix = 'Pin `@layer reset, base, kit, app, utilities, overrides;` in <head> before any stylesheet.';
    violations.push(mkLayerViolation('LAZY_CSS_WITHOUT_HEAD_LAYER_ANCHOR', 'html:<head>', detail, fix));
  }
  for (const file of cssFiles) violations.push(...findUnexpandedRelativeImports(file));
  return { ok: violations.length === 0, headDeclaredLayers, bodyStylesheetCount, violations };
}

function isTransparentColor(raw: string): boolean {
  const s = raw.trim().toLowerCase();
  if (s === '' || s === 'transparent') return true;
  const rgba = /^rgba\(\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*([0-9.]+%?)\s*\)$/.exec(s);
  if (rgba?.[1] !== undefined) return Number.parseFloat(rgba[1]) === 0;
  const slash = /\/\s*([0-9.]+%?)\s*\)$/.exec(s);
  return slash?.[1] !== undefined && Number.parseFloat(slash[1]) === 0;
}

function isZeroDimension(raw: string): boolean {
  const s = raw.trim().toLowerCase();
  if (s === '' || s === 'none') return true;
  return s.split(/\s+/).every((p) => {
    const m = /^([0-9]*\.?[0-9]+)(?:px|rem|em|%)?$/.exec(p);
    return m?.[1] !== undefined && Number.parseFloat(m[1]) === 0;
  });
}

function checkPrimaryButton(sample: ComputedControlSample): readonly ResetRegressionViolation[] {
  if (!isTransparentColor(sample.backgroundColor) || !isZeroDimension(sample.borderRadius) || !isZeroDimension(sample.paddingLeft)) return [];
  const summary = `bg=${sample.backgroundColor}, radius=${sample.borderRadius}, paddingLeft=${sample.paddingLeft}`;
  const detail = `primary button "${sample.selector}" lost computed styling (${summary})`;
  const fix = 'Anchor `@layer reset` ahead of kit/app/utilities layers in <head> so reset rules do not override primary buttons.';
  return [mkResetViolation('PRIMARY_BUTTON_RESET_NUKE', sample.selector, sample.role, detail, fix)];
}

function checkBorderedControl(sample: ComputedControlSample): readonly ResetRegressionViolation[] {
  if (!isZeroDimension(sample.borderWidth)) return [];
  const detail = `${sample.role} "${sample.selector}" has collapsed borderWidth=${sample.borderWidth}`;
  const fix = 'Anchor `@layer reset` ahead of base/kit/app layers so border reset rules do not wipe bordered inputs or cards.';
  return [mkResetViolation('BORDERED_CONTROL_RESET_NUKE', sample.selector, sample.role, detail, fix)];
}

const CONTROL_STYLE_CHECKERS: Readonly<Record<ControlStyleRole, (s: ComputedControlSample) => readonly ResetRegressionViolation[]>> = {
  'primary-button': checkPrimaryButton,
  'bordered-input': checkBorderedControl,
  'selected-card': checkBorderedControl,
};

/** Audit real-browser computed control styles to catch `@layer reset` regressions wiping buttons, inputs, or cards. */
export function auditResetCascadeRegression(samples: readonly ComputedControlSample[]): ResetRegressionAuditResult {
  if (samples.length === 0) {
    const detail = 'received 0 computed control samples (vacuous pass refused)';
    const fix = 'Capture computed styles for primary buttons, bordered inputs, and selected cards in a live browser.';
    return { ok: false, checked: 0, violations: [mkResetViolation('EMPTY_CONTROL_SAMPLES', '<none>', 'none', detail, fix)] };
  }
  const violations: ResetRegressionViolation[] = [];
  for (const sample of samples) violations.push(...CONTROL_STYLE_CHECKERS[sample.role](sample));
  return { ok: violations.length === 0, checked: samples.length, violations };
}
