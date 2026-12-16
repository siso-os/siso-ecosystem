// What a run prints: one line per file that ran, its errors when red, the totals with exact wall time, and the five
// slowest files whether they ran now or were served from the cache, so a long pole stays visible when it is cached.
import type { FileReport, SuiteResult } from './suite.ts';

export interface Slow { readonly file: string; readonly ms: number; readonly status: FileReport['status'] }

export function slowest(r: SuiteResult, n = 5): Slow[] {
  return r.files.filter((f) => f.status !== 'unaffected').toSorted((a, b) => b.ms - a.ms || (a.file < b.file ? -1 : 1)).slice(0, n)
    .map((f) => ({ file: f.file, ms: f.ms, status: f.status }));
}

export function formatHuman(r: SuiteResult, processMs: number): string {
  const lines: string[] = [];
  for (const f of r.files.filter((x) => x.status === 'pass' || x.status === 'fail')) {
    const why = f.isolation === 'process' ? `  [own process: ${f.isolatedBecause[0] ?? ''}]` : '';
    lines.push(`${f.status === 'pass' ? 'PASS' : 'FAIL'} ${f.file} ${f.ms} ms${f.reason ? ` (${f.reason})` : ''}${why}`);
    for (const e of f.errors.slice(0, 8)) lines.push(`  x ${e}`);
  }
  const c = r.counts;
  lines.push(`siso-test: ${c.files} files: ${c.cached} cached, ${c.ran} ran (${c.pass} pass, ${c.fail} fail)${c.unaffected ? `, ${c.unaffected} unaffected` : ''}`
    + ` in ${r.wallMs} ms engine wall, ${processMs} ms process wall`);
  lines.push(`  mode=${r.mode} trace=${r.trace.mode}${r.trace.mode === 'ftrace' ? '' : ` (${r.trace.why})`} isolation=${r.isolation} concurrency=${r.concurrency} node=${r.node} TZ=UTC`);
  lines.push('  slowest files (last measured run):');
  for (const [i, s] of slowest(r).entries()) lines.push(`    ${i + 1}. ${String(s.ms).padStart(8)} ms  ${s.file}${s.status === 'cached' ? '  (cached)' : ''}`);
  lines.push(r.ok ? 'PASS every selected test file is green' : `FAIL ${c.fail} red file(s): a red verdict is never cached`);
  return `${lines.join('\n')}\n`;
}
