// Shared types, pure matching helpers, and report builders for rewrite-gates seam checks.
import { readTree } from '../fs-walk.ts';
import type { Finding, GateReport, Severity } from '../types.ts';

export type SeamSeverity = 'P0' | 'P1' | 'P2';
export type SeamStatus = 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'BLOCKED';
export type SourceTree = ReadonlyMap<string, string>;
export interface SeamFinding extends Finding {
  readonly level: SeamSeverity;
  readonly blocking: boolean;
  readonly evidence?: string;
}
export interface SeamReport extends GateReport {
  readonly status: SeamStatus;
  readonly findings: readonly SeamFinding[];
  readonly summary: string;
}

const SOURCE_EXTENSIONS: readonly string[] = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const DEFAULT_SEAM_SKIP_DIRS: readonly string[] = [
  'node_modules', '.git', '.out', 'dist', 'build', 'coverage', '.bedrock', '.cache', 'scratch',
];
const SEVERITY_MAP: Readonly<Record<SeamSeverity, Severity>> = { P0: 'hard', P1: 'hard', P2: 'soft' };
const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function seamFinding(
  gate: string, code: string, level: SeamSeverity, subject: string, message: string,
  options: { readonly blocking?: boolean; readonly evidence?: string } = {},
): SeamFinding {
  const base: SeamFinding = {
    gate, code, severity: SEVERITY_MAP[level], level, blocking: options.blocking ?? level === 'P0', subject, message,
  };
  return options.evidence === undefined ? base : { ...base, evidence: options.evidence };
}

export function seamReport(
  gate: string, findings: readonly SeamFinding[], stats: Readonly<Record<string, number>>,
  options: { readonly inconclusive?: boolean; readonly summary?: string } = {},
): SeamReport {
  const hasBlocking = findings.some((f) => f.level === 'P0' && f.blocking);
  const hasHard = findings.some((f) => f.severity === 'hard');
  const status: SeamStatus = hasBlocking ? 'BLOCKED' : options.inconclusive === true ? 'INCONCLUSIVE' : hasHard ? 'FAIL' : 'PASS';
  const p0 = findings.filter((f) => f.level === 'P0').length;
  const p1 = findings.filter((f) => f.level === 'P1').length;
  const p2 = findings.filter((f) => f.level === 'P2').length;
  const summary = options.summary ?? `${status} ${gate}: ${findings.length} finding(s) (P0=${p0}, P1=${p1}, P2=${p2})`;
  return { gate, ok: status === 'PASS', status, findings, stats, summary };
}

export function normalizeRelPath(raw: string): string {
  const segs: string[] = [];
  for (const part of raw.replaceAll('\\', '/').trim().split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..' && segs.length > 0 && segs[segs.length - 1] !== '..') segs.pop();
    else segs.push(part);
  }
  return segs.join('/');
}

export const isSourcePath = (path: string): boolean =>
  !path.endsWith('.d.ts') && !path.endsWith('.d.mts') && !path.endsWith('.d.cts') && SOURCE_EXTENSIONS.some((e) => path.endsWith(e));

export function isTestPath(path: string, extraGlobs: readonly string[] = []): boolean {
  const norm = normalizeRelPath(path);
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(norm)) return true;
  if (norm.split('/').some((p) => p === '__tests__' || p === 'fixtures' || p === '__fixtures__')) return true;
  return matchesAnyGlob(norm, extraGlobs);
}

function compileGlob(pattern: string): RegExp {
  const norm = normalizeRelPath(pattern);
  let rx = '^';
  for (let i = 0; i < norm.length; ) {
    const ch = norm[i] ?? '';
    if (ch === '*' && norm[i + 1] === '*') {
      rx += norm[i + 2] === '/' ? '(?:.*/)?' : '.*';
      i += norm[i + 2] === '/' ? 3 : 2;
    } else if (ch === '*') { rx += '[^/]*'; i += 1; }
    else if (ch === '?') { rx += '[^/]'; i += 1; }
    else if (ch === '{') {
      const close = norm.indexOf('}', i + 1);
      if (close > i) { rx += `(?:${norm.slice(i + 1, close).split(',').map(escRe).join('|')})`; i = close + 1; }
      else { rx += '\\{'; i += 1; }
    } else { rx += escRe(ch); i += 1; }
  }
  return new RegExp(`${rx}$`);
}

function matchesGlob(path: string, pattern: string): boolean {
  const normPath = normalizeRelPath(path), normPat = normalizeRelPath(pattern);
  if (normPat === '') return false;
  return !/[*?{]/.test(normPat) ? normPath === normPat || normPath.startsWith(`${normPat}/`) : compileGlob(normPat).test(normPath);
}

export const matchesAnyGlob = (path: string, globs: readonly string[]): boolean => globs.some((g) => matchesGlob(path, g));

function advanceQuoted(text: string, start: number, quote: string): number {
  for (let i = start + 1; i < text.length; i += 1) {
    const c = text[i];
    if (c === '\\') i += 1;
    else if (c === quote) return i + 1;
  }
  return text.length;
}

export function stripCodeComments(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; ) {
    const c = text[i] ?? '', n = text[i + 1] ?? '';
    if (c === '/' && n === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
    } else if (c === '/' && n === '*') {
      const end = text.indexOf('*/', i + 2), stop = end < 0 ? text.length : end + 2;
      for (let k = i; k < stop; k += 1) if (text[k] === '\n') out += '\n';
      out += ' '; i = stop;
    } else if (c === "'" || c === '"' || c === '`') {
      const stop = advanceQuoted(text, i, c); out += text.slice(i, stop); i = stop;
    } else { out += c; i += 1; }
  }
  return out;
}

export const dedupeSorted = (items: Iterable<string>): string[] => [...new Set(items)].toSorted();
export const readSeamTree = (
  root: string,
  options: { readonly extensions?: readonly string[]; readonly skipDirs?: readonly string[] } = {},
): SourceTree => readTree(root, {
  ...(options.extensions === undefined ? {} : { extensions: options.extensions }),
  skipDirs: options.skipDirs ?? DEFAULT_SEAM_SKIP_DIRS,
});

export const toRegExp = (pattern: string | RegExp): RegExp =>
  pattern instanceof RegExp ? new RegExp(pattern.source, pattern.global ? pattern.flags : `${pattern.flags}g`) : new RegExp(pattern, 'g');
