// query: every record holding all the terms, dead ends first. The verdict fits in 40 lines: each non-empty section
// keeps its heading and at least one row, the rest is counted ("+N more"); --json lists every row.
import { loadCold, loadExternalCorpus, searchResearch } from './cold.ts';
import { loadHot } from './hot.ts';
import { clip, HEADINGS, norm, SECTIONS } from './record.ts';
import type { KbRecord, Section } from './record.ts';

export interface QueryResult {
  readonly term: string; readonly sections: Readonly<Record<Section, readonly KbRecord[]>>;
  readonly ms: { readonly hot: number; readonly cold: number; readonly total: number }; readonly vault: boolean;
}

export const terms = (term: string): string[] => term.toLowerCase().split(/\s+/).filter(Boolean);
const ms = (t0: number): number => Math.round((performance.now() - t0) * 10) / 10;

export function query(repo: string, vault: string | null, term: string, corpusDir: string | null = null): QueryResult {
  const t0 = performance.now();
  const words = terms(term);
  const hit = (r: KbRecord): boolean => words.every((w) => r.text.includes(w));
  const hot = loadHot(repo).records.filter(hit);
  const tHot = ms(t0);
  const t1 = performance.now();
  const cold = [
    ...(vault ? [...loadCold(vault).filter(hit), ...searchResearch(vault, words)] : []),
    ...(corpusDir ? loadExternalCorpus(corpusDir).filter(hit) : []),
  ];
  const tCold = vault || corpusDir ? ms(t1) : 0;
  const phrase = norm(term);
  const named = (r: KbRecord): number => (r.handles.some((h) => h.includes(phrase) || phrase.includes(h)) || norm(r.title).includes(phrase) ? 0 : 1);
  const all = [...hot, ...cold];
  const sections = Object.fromEntries(
    SECTIONS.map((s) => [s, all.filter((r) => r.section === s).toSorted((a, b) => named(a) - named(b))]),
  ) as Record<Section, KbRecord[]>;
  return { term, sections, ms: { hot: tHot, cold: tCold, total: ms(t0) }, vault: vault !== null };
}

const row = (r: KbRecord): string[] => {
  const line = clip(`  ${r.status}  ${r.ref}  ${r.title}${r.section === 'dead' || !r.why ? '' : `: ${r.why}`}`, 220);
  return r.section === 'dead' ? [line, clip(`      why: ${r.why || '(none recorded)'} | reopen: ${r.reopen}`, 220)] : [line];
};

export function formatQuery(r: QueryResult, maxLines = 40): string {
  const count = (s: Section): number => r.sections[s].length;
  const lines = [
    `siso-kb "${r.term}": ${count('dead')} dead end(s), ${count('adopted')} adopted/stack, `
    + `${count('radar')} radar, ${count('assumption')} assumption(s), `
    + `${count('corpus')} corpus, ${count('gq')} god-question(s) in ${r.ms.total} ms `
    + `(hot ${r.ms.hot} ms${r.vault ? `, vault ${r.ms.cold} ms` : ', no --vault'})`,
  ];
  const shown = SECTIONS.filter((s) => s === 'dead' || count(s) > 0);
  for (const [i, s] of shown.entries()) {
    const room = maxLines - lines.length - 2 * (shown.length - i - 1) - 1;
    lines.push(HEADINGS[s]);
    const rows = r.sections[s];
    if (!rows.length) {
      lines.push('  none');
      continue;
    }
    const start = lines.length;
    let n = 0;
    for (const rec of rows) {
      const out = row(rec);
      const used = lines.length - start;
      if (used + out.length + (n + 1 < rows.length ? 1 : 0) > room) break;
      lines.push(...out);
      n++;
    }
    if (n < rows.length) lines.push(`  +${rows.length - n} more (--json lists every row)`);
  }
  return `${lines.join('\n')}\n`;
}
