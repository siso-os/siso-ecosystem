// What a person or an agent reads: each finding as `file:line: [code] message` then `  fix: <hint>`, one summary line,
// and with --cost-report the boot prefix's bytes, tokens and per-model price of a miss, a 5m write and a hit.
import type { PrefixCost, CacheLintReport, KvCacheLintReport } from './run.ts';

export interface Rendered { readonly out: string; readonly err: string }

const lines = (xs: readonly string[]): string => (xs.length ? `${xs.join('\n')}\n` : '');
const dollars = (n: number): string => `$${n.toFixed(6)}`;

function table(rows: readonly (readonly string[])[]): string[] {
  const widths = (rows[0] ?? []).map((_, c) => Math.max(...rows.map((r) => (r[c] ?? '').length)));
  return rows.map((r) => r.map((cell, c) => cell.padEnd(widths[c] ?? 0)).join('  ').trimEnd());
}

export function costLines(c: PrefixCost): string[] {
  const parts = c.files.map((f) => `${f.file} (${f.bytes} B)`).join(' + ') || '(no CLAUDE.md or AGENTS.md)';
  const head = ['model', 'tier', 'miss $/req', 'write $/req', 'hit $/req', 'read', 'miss/hit', 'saved per 1k hits'];
  const rows = c.costs.map((x) => [
    x.model, x.tier, dollars(x.missUsd),
    x.write5mUsd === undefined ? `30m ${dollars(x.write30mUsd ?? 0)}` : `5m ${dollars(x.write5mUsd)}`,
    dollars(x.hitUsd), `${x.readMultiplier}x`, `${x.missOverHit}x`, `$${(1000 * (x.missUsd - x.hitUsd)).toFixed(2)}`,
  ]);
  return [
    `boot prefix: ${parts} = ${c.bytes} bytes, ${c.tokens} tokens [${c.tokensGrade}]`,
    ...table([head, ...rows]),
    `prices [${c.source}]: a hit bills the read price, a miss the base price, the first cache write uses the listed duration.`,
  ];
}

export function render(r: CacheLintReport): Rendered {
  const err = r.findings.flatMap((f) => [`${f.file}:${f.line}: [${f.code}] ${f.message}`, `  fix: ${f.fix}`]);
  const scanned = `${r.markdown} prompt doc(s), ${r.code} code file(s)`;
  if (r.error) err.push(`siso-cache-lint: ${r.error}`);
  else if (r.exit === 1) err.push(`siso-cache-lint: ${r.findings.length} finding(s); ${scanned}`);
  const out = [...(r.exit === 0 ? [`siso-cache-lint: ok, ${scanned}, no finding`] : []), ...(r.cost ? costLines(r.cost) : [])];
  return { out: lines(out), err: lines(err) };
}

export function formatKvCacheReport(report: KvCacheLintReport): string {
  if (report.ok) {
    return `KV-CACHE PASS ${report.filesScanned} files (${report.totalBytesScanned}B, 0 killers) ${report.elapsedMs}ms\n`;
  }
  const rows = [
    `KV-CACHE FAIL ${report.findings.length} killer(s) across ${report.filesScanned} files `
      + `(${report.totalPrefixBytesInvalidated}/${report.totalBytesScanned}B invalidated) ${report.elapsedMs}ms`,
  ];
  for (const f of report.findings) {
    rows.push(`  ${f.location} [${f.kind}] invalidates ${f.prefixBytesInvalidated}B (${Math.round(f.offsetRatio * 100)}%) — ${f.fix}`);
  }
  return `${rows.join('\n')}\n`;
}
