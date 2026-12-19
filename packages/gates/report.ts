// Text and JSON reports. Every failing line carries its Fix and its See, inline.
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CheckResult } from './engine.ts';
import type { Finding } from './types.ts';

export const ENGINE_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

/** See paths are relative to the engine root; shown relative to where the command runs. */
const seePath = (see: string, cwd: string): string => relative(cwd, resolve(ENGINE_ROOT, see)) || see;

export function formatFinding(f: Finding, cwd: string): string {
  return `FAIL ${f.gate} ${f.file}:${f.line} [${f.rule}] ${f.message}\n  Fix: ${f.fix}\n  See: ${seePath(f.see, cwd)}`;
}

export function formatText(r: CheckResult, cwd: string, limit = 200): string {
  const lines: string[] = [];
  for (const f of r.comparison.regressions.slice(0, limit)) lines.push(formatFinding(f, cwd));
  if (r.comparison.regressions.length > limit) lines.push(`... ${r.comparison.regressions.length - limit} more (use --json for all)`);
  for (const g of r.gates) {
    const mine = r.findings.filter((f) => f.gate === g);
    const errors = mine.filter((f) => f.severity === 'error').length;
    const warnings = mine.filter((f) => f.severity === 'warn').length;
    const advisory = mine.length - errors - warnings;
    const regress = r.comparison.regressions.filter((f) => f.gate === g).length;
    const ms = r.timings.perGate.find((t) => t.gate === g)?.ms ?? 0;
    const advisoryNote = advisory ? `, ${advisory} advisory` : '';
    lines.push(`${regress ? 'FAIL' : 'PASS'} ${g}: ${errors} error(s), ${warnings} warning(s)${advisoryNote}, ${regress} new; ${ms} ms`);
  }
  if (r.write) lines.push(r.write.written ? 'baseline written' : `baseline NOT written (shrink-only):\n  ${r.write.refused.slice(0, 20).join('\n  ')}`);
  if (r.comparison.improved) lines.push(`${r.comparison.improved} baseline entr${r.comparison.improved === 1 ? 'y' : 'ies'} can shrink: run with --write-baseline`);
  lines.push(`frozen: ${r.frozenFiles} file(s), ${r.frozenSkipped} rewrite finding(s) skipped`);
  lines.push(`${r.exitCode ? 'FAIL' : 'PASS'}: ${r.scan.files.length} files scanned in ${r.timings.scanMs} ms (${r.timings.workers} workers), gates ${r.timings.gatesMs} ms, total ${r.timings.totalMs} ms`);
  return lines.join('\n');
}

export function toJson(r: CheckResult, cwd: string): unknown {
  return {
    exitCode: r.exitCode,
    gates: r.gates,
    regressions: r.comparison.regressions.map((f) => ({ ...f, see: seePath(f.see, cwd) })),
    counts: Object.fromEntries(r.gates.map((g) => [g, r.findings.filter((f) => f.gate === g && f.severity === 'error').length])),
    baselined: r.comparison.baselined,
    improved: r.comparison.improved,
    frozen: { files: r.frozenFiles, skipped: r.frozenSkipped },
    metrics: r.metrics,
    timings: r.timings,
  };
}
