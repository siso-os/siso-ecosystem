// Outcome builders shared by every signal, so the 100 signals score on the same few curves:
//   byCount   1 - n / failAt            (zero offenders scores 1; failAt offenders or more scores 0)
//   byDensity 1 - (n per kLOC) / failAt
//   byRatio   good / total, stretched so `floor` maps to 0
//   byParts   share of boolean checks that hold
//   atLeast   n / want, capped at 1
import { lineOf } from './lines.ts';
import { clamp01, round2 } from './types.ts';
import type { Hit, Outcome, SourceFile, View } from './types.ts';

const MAX_HITS = 25;

export function sortHits(hits: readonly Hit[]): Hit[] {
  return hits.toSorted((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
}

function viewOf(f: SourceFile, view: View): string {
  return view === 'code' ? f.code : view === 'noComments' ? f.noComments : view === 'noStrings' ? f.noStrings : f.text;
}

/** Every match of a global regex in one file, as hits. */
export function hitsIn(f: SourceFile, re: RegExp, view: View = 'code'): Hit[] {
  return [...viewOf(f, view).matchAll(re)].map((m) => ({ file: f.rel, line: lineOf(f, m.index) }));
}

export function scan(files: readonly SourceFile[], re: RegExp, view: View = 'code'): Hit[] {
  return files.flatMap((f) => hitsIn(f, re, view));
}

function has(f: SourceFile, re: RegExp, view: View = 'code'): boolean {
  re.lastIndex = 0;
  const r = re.test(viewOf(f, view));
  re.lastIndex = 0;
  return r;
}

export function filesWith(files: readonly SourceFile[], re: RegExp, view: View = 'code'): SourceFile[] {
  return files.filter((f) => has(f, re, view));
}

export function firstHit(f: SourceFile, re: RegExp, view: View = 'code'): Hit {
  re.lastIndex = 0;
  const m = re.exec(viewOf(f, view));
  re.lastIndex = 0;
  return { file: f.rel, line: m === null ? 1 : lineOf(f, m.index) };
}

export function out(score: number, value: string, hits: readonly Hit[] = [], count = 0): Outcome {
  return { score: round2(clamp01(score) * 100) / 100, value, applicable: true, count, hits: sortHits(hits).slice(0, MAX_HITS).map((h) => ({ file: h.file,
    line: h.line })) };
}

export function na(why: string): Outcome {
  return { score: 1, value: `n/a: ${why}`, applicable: false, count: 0, hits: [] };
}

export function byCount(hits: readonly Hit[], failAt: number, label: string): Outcome {
  return out(1 - hits.length / failAt, `${hits.length} ${label}`, hits, hits.length);
}

export function byDensity(hits: readonly Hit[], loc: number, failAtPerK: number, label: string): Outcome {
  const perK = loc > 0 ? (hits.length * 1000) / loc : 0;
  return out(1 - perK / failAtPerK, `${hits.length} ${label} (${round2(perK)}/kLOC)`, hits, hits.length);
}

export function byRatio(good: number, total: number, label: string, bad: readonly Hit[] = [], floor = 0): Outcome {
  if (total <= 0) return na(`no ${label}`);
  const r = good / total;
  return out((r - floor) / (1 - floor), `${good}/${total} ${label} (${round2(r * 100)}%)`, bad, total - good);
}

export function byParts(parts: readonly boolean[], label: string, hits: readonly Hit[] = []): Outcome {
  const okCount = parts.filter(Boolean).length;
  return out(parts.length === 0 ? 0 : okCount / parts.length, `${okCount}/${parts.length} ${label}`, hits, parts.length - okCount);
}

export function atLeast(n: number, want: number, label: string, hits: readonly Hit[] = []): Outcome {
  return out(n / want, `${round2(n)} ${label} (want >= ${want})`, hits, n >= want ? 0 : 1);
}

