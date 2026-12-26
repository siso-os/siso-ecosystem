// SPDX-License-Identifier: MIT
// Web dimension: auto-activates when HTML/CSS/JSX/TSX assets exist; checks viewport, alt, doc metadata, unsafe links, and unsourced hype.
import type { Facts } from '../../code-grader/index.ts';
import { lintText } from '../../scan/scan.api.ts';
import { clamp100, lineAtOffset, mkDim, mkFinding, mkHit, mkPartner } from './types.ts';
import type { BenchHit, DimensionFinding, DimensionScore } from './types.ts';

type SourceFile = Facts['files'][number];
const WEB_HTML_EXT = new Set(['html', 'htm']);
const WEB_CSS_EXT = new Set(['css']);
const WEB_JSX_EXT = new Set(['jsx', 'tsx']);

interface WebBuckets {
  readonly missingViewport: BenchHit[];
  readonly missingLang: BenchHit[];
  readonly missingTitle: BenchHit[];
  readonly missingAlt: BenchHit[];
  readonly unsafeLinkHits: BenchHit[];
  readonly hypeHits: BenchHit[];
}

export function stripHtmlTagsForCopy(html: string): string {
  const blank = (m: string): string => m.replace(/[^\n]/g, ' ');
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, blank)
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, blank)
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/<[^>]+>/g, blank);
}

function scanHtmlFile(f: SourceFile, b: WebBuckets): void {
  if (/<!doctype\s+html|<html\b|<head\b/i.test(f.text)) {
    if (!/<meta\b[^>]*name\s*=\s*["']viewport["'][^>]*>/i.test(f.text)) b.missingViewport.push(mkHit(f.rel, 1, 'missing <meta name="viewport">'));
    if (!/<html\b[^>]*\blang\s*=\s*["'][^"']+["'][^>]*>/i.test(f.text)) b.missingLang.push(mkHit(f.rel, 1, 'missing <html lang="...">'));
    if (!/<title\b[^>]*>[^<]+<\/title>/i.test(f.text)) b.missingTitle.push(mkHit(f.rel, 1, 'missing non-empty <title>'));
  }
  for (const m of f.text.matchAll(/<img\b[^>]*>/gi)) {
    if (!/\balt\s*=/i.test(m[0])) b.missingAlt.push(mkHit(f.rel, lineAtOffset(f.text, m.index), '<img> missing alt attribute'));
  }
  for (const m of f.text.matchAll(/<a\b[^>]*target\s*=\s*["']_blank["'][^>]*>/gi)) {
    const hit = mkHit(f.rel, lineAtOffset(f.text, m.index), 'target="_blank" without rel="noopener"');
    if (!/\brel\s*=\s*["'][^"']*noopener/i.test(m[0])) b.unsafeLinkHits.push(hit);
  }
  for (const m of f.text.matchAll(/\bhref\s*=\s*["']\s*javascript:/gi)) {
    b.unsafeLinkHits.push(mkHit(f.rel, lineAtOffset(f.text, m.index), 'javascript: URL in href'));
  }
  for (const u of lintText(stripHtmlTagsForCopy(f.text), f.rel)) {
    if (u.kind === 'multiplier' || u.kind === 'bound') b.hypeHits.push(mkHit(u.file, u.line, `unsourced claim "${u.claim}"`));
  }
}

function buildWebFindings(b: WebBuckets): { readonly findings: DimensionFinding[]; readonly penalty: number } {
  const findings: DimensionFinding[] = [];
  let penalty = 0;
  const push = (hits: readonly BenchHit[], id: string, sev: DimensionFinding['severity'], unit: number, cap: number, msg: string, fix: string): void => {
    if (hits.length === 0) return;
    const p = Math.min(cap, hits.length * unit);
    penalty += p;
    findings.push(mkFinding(id, sev, msg, fix, hits.length, p, hits.slice(0, 5)));
  };
  push(b.missingViewport, 'web:missing-viewport', 'high', 15, 30,
    `${b.missingViewport.length} HTML document(s) missing <meta name="viewport">.`,
    'Add <meta name="viewport" content="width=device-width, initial-scale=1"> to <head>.');
  push(b.missingAlt, 'web:missing-alt', 'high', 12, 36,
    `${b.missingAlt.length} <img> element(s) missing an alt attribute.`,
    'Add descriptive alt text (or alt="" for decorative images) on every <img>.');
  push([...b.missingLang, ...b.missingTitle], 'web:doc-metadata', 'medium', 8, 16,
    `${b.missingLang.length + b.missingTitle.length} HTML document metadata issue(s) (lang=${b.missingLang.length}, title=${b.missingTitle.length}).`,
    'Set <html lang="en"> and a descriptive <title> in every HTML document.');
  push(b.hypeHits, 'web:unsourced-hype', 'medium', 10, 30,
    `${b.hypeHits.length} unsourced multiplier/speed claim(s) in HTML copy.`,
    'Source numeric multipliers with [MEASURED: <receipt>] / [PRIMARY: <url>] or remove hype.');
  push(b.unsafeLinkHits, 'web:unsafe-links', 'medium', 8, 16,
    `${b.unsafeLinkHits.length} unsafe HTML link attribute(s).`,
    'Add rel="noopener noreferrer" to target="_blank" links and avoid javascript: URLs.');
  return { findings, penalty };
}

export function scoreWeb(facts: Facts): DimensionScore {
  const webFiles = facts.files.filter((f) => f.kind !== 'fixture' && (WEB_HTML_EXT.has(f.ext) || WEB_CSS_EXT.has(f.ext) || WEB_JSX_EXT.has(f.ext)));
  const htmlFiles = webFiles.filter((f) => WEB_HTML_EXT.has(f.ext));
  const cssFiles = webFiles.filter((f) => WEB_CSS_EXT.has(f.ext));
  const jsxFiles = webFiles.filter((f) => WEB_JSX_EXT.has(f.ext));
  if (webFiles.length === 0) {
    return mkDim('web', 'UI, A11y & Web Hygiene', 'N/A', null, 'No HTML/CSS/JSX/TSX web assets found — excluded from overall average',
      mkPartner('web-asset-denominator', '0 web assets (N/A)', true, 'Auto-activates whenever HTML, CSS, JSX, or TSX files exist.'), [],
      { webAssets: 0, htmlFiles: 0, cssFiles: 0, jsxFiles: 0 });
  }
  const b: WebBuckets = { missingViewport: [], missingLang: [], missingTitle: [], missingAlt: [], unsafeLinkHits: [], hypeHits: [] };
  for (const f of htmlFiles) scanHtmlFile(f, b);
  for (const f of jsxFiles) {
    if (f.kind === 'test') continue;
    for (const m of f.noComments.matchAll(/<img\b[^>]*>/gi)) {
      if (!/\balt\s*=|\{\.\.\./i.test(m[0])) b.missingAlt.push(mkHit(f.rel, lineAtOffset(f.noComments, m.index), 'JSX <img> missing alt attribute'));
    }
  }
  const built = buildWebFindings(b);
  const score = clamp100(100 - built.penalty);
  const partnerOk = b.missingViewport.length === 0 && b.missingAlt.length === 0;
  const summary = `${webFiles.length} web asset(s) (html=${htmlFiles.length}, css=${cssFiles.length}, jsx/tsx=${jsxFiles.length}); `
    + `${built.findings.length} issue class(es)`;
  const p = mkPartner('web-asset-denominator',
    `${webFiles.length} asset(s), missingAlt=${b.missingAlt.length}, missingViewport=${b.missingViewport.length}`,
    partnerOk, partnerOk ? 'All checked web assets pass viewport and alt checks.' : 'A11y/viewport gaps found in web assets.');
  const m = { webAssets: webFiles.length, htmlFiles: htmlFiles.length, cssFiles: cssFiles.length, jsxFiles: jsxFiles.length,
    missingViewport: b.missingViewport.length, missingAlt: b.missingAlt.length, unsourcedHype: b.hypeHits.length, unsafeLinks: b.unsafeLinkHits.length };
  return mkDim('web', 'UI, A11y & Web Hygiene', 'MEASURED', score, summary, p, built.findings, m);
}
