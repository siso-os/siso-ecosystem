// Shared types, path normalization, and report builders for rewrite-gates seam checks.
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

const SEVERITY_MAP: Readonly<Record<SeamSeverity, Severity>> = { P0: 'hard', P1: 'hard', P2: 'soft' };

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
