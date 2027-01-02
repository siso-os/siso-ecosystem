// What a person or an agent reads: each failing finding as `file:line: [code] message` then `  fix: <hint>`, stale
// baseline entries the same way, warnings prefixed `warn:`, and one summary line. --json prints the report object.
import type { DocGcReport } from './run.ts';

export interface Rendered { readonly out: string; readonly err: string }

export function render(r: DocGcReport): Rendered {
  const err: string[] = r.warnings.map((w) => `warn: ${w}`);
  for (const f of r.fresh) err.push(`${f.file}:${f.line}: [${f.code}] ${f.message}`, `  fix: ${f.fix}`);
  for (const s of r.stale) {
    err.push(`${s.file}:${s.line}: [stale-baseline] "${s.entry}" matches no finding`,
      `  fix: delete it from ${s.file} (the baseline only shrinks)`);
  }
  if (r.error) err.push(`siso-doc-gc: ${r.error}`);
  const scanned = `${r.inbox} inbox doc(s), ${r.permanent} permanent doc(s)`;
  const kept = r.tolerated.length ? ` (${r.tolerated.length} baselined)` : '';
  if (r.wrote) return { out: `siso-doc-gc: baseline of ${r.findings.length} written to ${r.wrote}; ${scanned}\n`, err: lines(err) };
  if (r.exit === 0) return { out: `siso-doc-gc: ok, ${scanned}, no finding${kept}\n`, err: lines(err) };
  if (r.exit === 1 && !r.error) {
    const noun = `entr${r.stale.length === 1 ? 'y' : 'ies'}`;
    err.push(`siso-doc-gc: ${r.fresh.length} finding(s), ${r.stale.length} stale baseline ${noun}; ${scanned}${kept}`);
  }
  return { out: '', err: lines(err) };
}

const lines = (xs: readonly string[]): string => (xs.length ? `${xs.join('\n')}\n` : '');
