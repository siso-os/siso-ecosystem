// The terminal scorecard: overall score and grade, the 7 layers as bars, active ceilings, and the top 10 fixes
// with the file:line evidence behind each. With fix groups, --verbose also shows each failing signal's first real
// source line and its why, and the footer points at the --agent punch list.
import type { FixGroup } from './agent.ts';
import type { GradeReport, Hit, SignalResult } from './types.ts';

export interface TextExtras { readonly groups: readonly FixGroup[]; readonly agentCmd: string }

function bar(score: number, width = 24): string {
  const full = Math.round((score / 100) * width);
  return `${'█'.repeat(full)}${'░'.repeat(width - full)}`;
}

function where(hits: readonly Hit[]): string {
  return hits.map((h) => (h.line > 0 ? `${h.file}:${h.line}` : h.file)).join(', ');
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + ' '.repeat(n - s.length);
}

function signalLine(s: SignalResult): string {
  const mark = !s.applicable ? '·' : s.score >= 1 ? '✓' : s.score >= 0.5 ? '~' : '✗';
  return `    ${mark} ${s.id} ${pad(s.key, 26)} ${s.applicable ? (s.score * 100).toFixed(0).padStart(3) : ' --'}  ${s.value}`;
}

function evidence(g: FixGroup | undefined): string[] {
  const first = g?.samples[0];
  if (g === undefined || first === undefined) return [];
  return [`        at ${first.file}:${first.line}  ${first.snippet}`, `        why: ${g.why}${g.verifyFirst ? ` (precision ${g.precision})` : ''}`];
}

export function renderText(r: GradeReport, runtimeMs: number | null, verbose: boolean, extras: TextExtras | null = null): string {
  const lines: string[] = [];
  const byId = new Map((extras?.groups ?? []).map((g) => [g.signalId, g]));
  const counts = `${r.counts['files'] ?? 0} files, ${r.counts['tsFiles'] ?? 0} TS files`;
  lines.push(`SISO GRADE-100  ${r.repo}`);
  lines.push(`  overall ${r.overall.toFixed(2)} / 100   grade ${r.grade}${r.raw > r.overall ? `   (raw ${r.raw.toFixed(2)}, capped)` : ''}`);
  if (runtimeMs !== null) lines.push(`  ${counts}, ${r.counts['applicable'] ?? 0}/${r.counts['signals'] ?? 0} signals applicable, ${runtimeMs} ms`);
  lines.push('', '  LAYERS');
  for (const l of r.layers) {
    lines.push(`    L${l.layer} ${pad(l.name, 40)} ${bar(l.score)} ${l.score.toFixed(2).padStart(6)}  (${l.applicable}/${l.total})`);
    if (!verbose) continue;
    for (const s of r.signals.filter((x) => x.layer === l.layer)) lines.push(signalLine(s), ...evidence(byId.get(s.id)));
  }
  if (r.caps.length > 0) {
    lines.push('', '  HARD CEILINGS');
    for (const c of r.caps) {
      const note = c.binding ? '' : ` [advisory: precision ${c.precision}, not applied]`;
      lines.push(`    ${c.ceiling}  ${c.id}: ${c.reason} — ${c.count} found: ${where(c.hits.slice(0, 3))}${note}`);
    }
  }
  lines.push('', '  TOP 10 FIXES (points gained)');
  for (const [i, x] of r.topFixes.entries()) {
    lines.push(`    ${String(i + 1).padStart(2)}. +${x.gain.toFixed(2).padStart(5)}  ${x.id}  ${x.title}`);
    if (x.hits.length > 0) lines.push(`              ${x.count} at ${where(x.hits.slice(0, 3))}${x.count > 3 ? ', ...' : ''}`);
  }
  if (extras !== null) lines.push('', `  agent punch list: ${extras.agentCmd}`);
  return `${lines.join('\n')}\n`;
}
