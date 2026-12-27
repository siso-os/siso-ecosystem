// Shared types, pure matching/lexing helpers, and report builders for the Static Seam X-Ray gate pack.
import { readTree } from '../fs-walk.ts';
import type { Finding, GateReport, Severity } from '../types.ts';
import { extractStrings } from '../v22/gates/index.ts';

export type SeamSeverity = 'P0' | 'P1' | 'P2';
export type SeamStatus = 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'BLOCKED';
export type SourceTree = ReadonlyMap<string, string>;
export interface SeamFinding extends Finding { readonly level: SeamSeverity; readonly blocking: boolean; readonly evidence?: string }
export interface SeamReport extends GateReport { readonly status: SeamStatus; readonly findings: readonly SeamFinding[]; readonly summary: string }
export interface SqlLiteral { readonly text: string; readonly line: number; readonly template: boolean }

export const SOURCE_EXTENSIONS: readonly string[] = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
export const DEFAULT_SEAM_SKIP_DIRS: readonly string[] = ['node_modules', '.git', '.out', 'dist', 'build', 'coverage', '.bedrock', '.cache', 'scratch'];
const SEVERITY_MAP: Readonly<Record<SeamSeverity, Severity>> = { P0: 'hard', P1: 'hard', P2: 'soft' };
const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function seamFinding(
  gate: string, code: string, level: SeamSeverity, subject: string, message: string,
  options: { readonly blocking?: boolean; readonly evidence?: string } = {},
): SeamFinding {
  const base: SeamFinding = { gate, code, severity: SEVERITY_MAP[level], level, blocking: options.blocking ?? level === 'P0', subject, message };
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

export function matchesGlob(path: string, pattern: string): boolean {
  const normPath = normalizeRelPath(path), normPat = normalizeRelPath(pattern);
  if (normPat === '') return false;
  return !/[*?{]/.test(normPat) ? normPath === normPat || normPath.startsWith(`${normPat}/`) : compileGlob(normPat).test(normPath);
}

export const matchesAnyGlob = (path: string, globs: readonly string[]): boolean => globs.some((g) => matchesGlob(path, g));

export function lineOfOffset(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

function advanceQuoted(text: string, start: number, quote: string, doubleEsc: boolean): number {
  for (let i = start + 1; i < text.length; i += 1) {
    const c = text[i];
    if (!doubleEsc && c === '\\') i += 1;
    else if (c === quote) { if (doubleEsc && text[i + 1] === quote) i += 1; else return i + 1; }
  }
  return text.length;
}

function advanceDollarTag(text: string, start: number): number | undefined {
  const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(start));
  if (m === null) return undefined;
  const end = text.indexOf(m[0], start + m[0].length);
  return end < 0 ? text.length : end + m[0].length;
}

function stripComments(text: string, sqlMode: boolean): string {
  let out = '';
  for (let i = 0; i < text.length; ) {
    const c = text[i] ?? '', n = text[i + 1] ?? '';
    if ((!sqlMode && c === '/' && n === '/') || (sqlMode && c === '-' && n === '-')) {
      while (i < text.length && text[i] !== '\n') i += 1;
    } else if (c === '/' && n === '*') {
      const end = text.indexOf('*/', i + 2), stop = end < 0 ? text.length : end + 2;
      for (let k = i; k < stop; k += 1) if (text[k] === '\n') out += '\n';
      out += ' '; i = stop;
    } else if (c === "'" || (!sqlMode && (c === '"' || c === '`'))) {
      const stop = advanceQuoted(text, i, c, sqlMode); out += text.slice(i, stop); i = stop;
    } else if (sqlMode && c === '$') {
      const stop = advanceDollarTag(text, i);
      if (stop !== undefined) { out += text.slice(i, stop); i = stop; } else { out += c; i += 1; }
    } else { out += c; i += 1; }
  }
  return out;
}

export const stripCodeComments = (source: string): string => stripComments(source, false);
export const stripSqlComments = (sql: string): string => stripComments(sql, true);

/** Splits SQL on top-level semicolons while respecting strings, quoted identifiers, and dollar-quoted bodies. */
export function splitSqlStatements(sql: string): string[] {
  const clean = stripSqlComments(sql), out: string[] = [];
  let start = 0;
  for (let i = 0; i < clean.length; ) {
    const c = clean[i] ?? '';
    if (c === "'" || c === '"') i = advanceQuoted(clean, i, c, true);
    else if (c === '$') i = advanceDollarTag(clean, i) ?? i + 1;
    else if (c === ';') { const s = clean.slice(start, i).trim(); if (s.length > 0) out.push(s); start = i + 1; i += 1; }
    else i += 1;
  }
  const tail = clean.slice(start).trim();
  if (tail.length > 0) out.push(tail);
  return out;
}

/** Finds matching ')' index for '(' at openIndex, skipping SQL single/double quotes. */
export function findMatchingParen(text: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; ) {
    const c = text[i];
    if (c === "'" || c === '"') { i = advanceQuoted(text, i, c, true); continue; }
    if (c === '(') depth += 1;
    else if (c === ')') { depth -= 1; if (depth === 0) return i; }
    i += 1;
  }
  return -1;
}

/** Splits on top-level commas, respecting nested parens and SQL single/double quotes. */
export function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = [];
  let start = 0, depth = 0;
  for (let i = 0; i < body.length; ) {
    const c = body[i];
    if (c === "'" || c === '"') { i = advanceQuoted(body, i, c, true); continue; }
    if (c === '(') depth += 1;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) { const p = body.slice(start, i).trim(); if (p.length > 0) parts.push(p); start = i + 1; }
    i += 1;
  }
  const tail = body.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

export const extractSqlLiterals = (source: string): SqlLiteral[] =>
  extractStrings(source).map((lit) => ({ text: lit.text, line: lineOfOffset(source, lit.offset), template: lit.template }));

export function normalizeSqlIdent(raw: string): string | undefined {
  const parts = raw.trim().replace(/;+$/, '').split('.')
    .map((p) => p.trim().replace(/^"(.*)"$/, '$1').toLowerCase()).filter((p) => p.length > 0);
  if (parts.length === 0 || (parts.length > 1 && (parts[0] === 'pg_catalog' || parts[0] === 'information_schema'))) return undefined;
  const name = parts[parts.length - 1] ?? '';
  return name === '' || name.startsWith('pg_') || name.startsWith('$') ? undefined : name;
}

export const dedupeSorted = (items: Iterable<string>): string[] => [...new Set(items)].toSorted();
export const readSeamTree = (root: string, options: { readonly extensions?: readonly string[]; readonly skipDirs?: readonly string[] } = {}): SourceTree =>
  readTree(root, { extensions: options.extensions, skipDirs: options.skipDirs ?? DEFAULT_SEAM_SKIP_DIRS });

export function formatSeamReport(report: SeamReport): string {
  const sorted = [...report.findings].toSorted((a, b) => a.level.localeCompare(b.level) || a.subject.localeCompare(b.subject) || a.code.localeCompare(b.code));
  return [report.summary, ...sorted.map((f) => `  [${f.blocking ? `${f.level} BLOCKING` : f.level}] ${f.code} ${f.subject}: ${f.message}`)].join('\n');
}

export const toRegExp = (pattern: string | RegExp): RegExp =>
  pattern instanceof RegExp ? new RegExp(pattern.source, pattern.global ? pattern.flags : `${pattern.flags}g`) : new RegExp(pattern, 'g');
