// The map: every problem in software, from the God Questions down, in plain words. Each one holds its ideal answer, the
// best answer today and how sure we are of it, the gap, what failed, who disagrees and what to try next. `siso ask`
// says which problem a question belongs to, and the questions nobody could answer say which problem to work on next.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { listen, type Row } from './feeds.ts';
import { isObj, objs, readJson, readJsonl, str } from './parse.ts';

/** held: a check in this repo refuses the mistake. shown: somebody measured it or runs on it. said: a view, with a name on it. */
export type Sure = 'held' | 'shown' | 'said';
export interface Finding { readonly says: string; readonly sure: Sure; readonly from: string }
export interface Problem {
  readonly id: string; readonly question: string;
  /** The words an expert would use for it. */
  readonly also: string;
  readonly ideal: string;
  /** Problems a better answer to this one waits for. */
  readonly needs: readonly string[];
  /** Empty while nobody has answered it here. */
  readonly today: readonly Finding[];
  readonly gap: string; readonly failed: readonly string[];
  readonly disagree: { readonly one: string; readonly other: string; readonly settle: string } | null;
  readonly next: string;
}

const texts = (v: unknown): string[] => (Array.isArray(v) ? v.map(str) : []);
const SURE: Readonly<Record<string, Sure>> = { held: 'held', shown: 'shown' };

export function loadMap(repo: string): Problem[] {
  const dir = join(repo, 'GOD-QUESTIONS', 'map');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.json')).toSorted().flatMap((f) => {
    const area = readJson(join(dir, f));
    return isObj(area) ? objs(area['problems']) : [];
  }).map((p) => {
    const d = p['disagree'];
    return {
      id: str(p['id']), question: str(p['question']), also: str(p['also']), ideal: str(p['ideal']), needs: texts(p['needs']),
      today: objs(p['today']).map((t) => ({ says: str(t['says']), sure: SURE[str(t['sure'])] ?? 'said', from: str(t['from']) })),
      gap: str(p['gap']), failed: texts(p['failed']), next: str(p['next']),
      disagree: isObj(d) ? { one: str(d['one']), other: str(d['other']), settle: str(d['settle']) } : null,
    };
  });
}

/** The problem a question belongs to, found the way a lead is. Null when it is about none: a wrong home hides a new problem. */
export function place(problems: readonly Problem[], phrasings: readonly string[]): Problem | null {
  const rows = problems.map((p): Row => ({
    voice: { title: `${p.question} ${p.also}`, says: '', who: [p.id], against: [], date: '', url: '' },
    searched: [p.ideal, p.gap, p.next, ...p.today.map((t) => t.says)].join(' '),
  }));
  const id = listen(rows, phrasings, 1)[0]?.who[0];
  return problems.find((p) => p.id === id) ?? null;
}

const HOW: Readonly<Record<Sure, string>> = { held: 'held here by a check', shown: 'measured or in use', said: 'one view' };

export function formatProblem(p: Problem | null): string {
  if (!p) return '';
  const best = p.today.map((t) => `- ${t.says} [${HOW[t.sure]}: ${t.from}]`), d = p.disagree;
  const split = d ? [`People disagree: ${d.one}`, `  or: ${d.other}`, `  what would settle it: ${d.settle}`] : [];
  return ['', `The bigger problem: ${p.question} (${p.id})`, `Perfect would be: ${p.ideal}`,
    ...(best.length > 0 ? ['Best answer today:', ...best] : ['Best answer today: none here yet.']),
    ...p.failed.map((f) => `Tried and failed: ${f}`), ...split,
    ...(p.gap ? [`Still open: ${p.gap}`] : []), ...(p.next ? [`Try next: ${p.next}`] : []), ''].join('\n');
}

/** One question somebody asked: whether we knew, and the problem it belongs to. */
export interface Asked { readonly question: string; readonly known: boolean; readonly problem: string }
export const loadAsked = (file: string): Asked[] =>
  readJsonl(file).map((a) => ({ question: str(a['question']), known: a['known'] === true, problem: str(a['problem']) }));
export interface Next { readonly problem: Problem; readonly asked: number; readonly unlocks: number }
/** `homeless` are the questions that belong to no problem yet. */
export interface WorkList { readonly next: readonly Next[]; readonly homeless: readonly string[] }

/** The problems to work on next: most often asked without an answer, then those that most other problems wait for. */
export function nextUp(problems: readonly Problem[], asked: readonly Asked[], limit: number): WorkList {
  const waiting = (id: string, met: Set<string>): Set<string> => {
    for (const p of problems) if (p.needs.includes(id) && !met.has(p.id)) waiting(p.id, met.add(p.id));
    return met;
  };
  const missed = asked.filter((a) => !a.known);
  const next = problems.map((problem) => ({
    problem, asked: missed.filter((a) => a.problem === problem.id).length, unlocks: waiting(problem.id, new Set()).size,
  })).filter((n) => n.asked > 0 || n.problem.today.length === 0)
    .toSorted((a, b) => b.asked - a.asked || b.unlocks - a.unlocks);
  const homeless = new Set(missed.filter((a) => a.problem === '').map((a) => a.question));
  return { next: next.slice(0, limit), homeless: [...homeless].slice(-limit) };
}

export function formatNext({ next, homeless }: WorkList): string {
  const rows = next.map(({ problem: p, asked, unlocks }, i) => `${i + 1}. ${p.question} (${p.id})\n`
    + `   asked without an answer: ${asked}. Problems that wait for it: ${unlocks}.${p.today.length === 0 ? ' Nothing written down yet.' : ''}\n`);
  const lost = homeless.length > 0 ? `\nAsked, and on no part of the map yet:\n${homeless.map((q) => `- ${q}\n`).join('')}` : '';
  return `What to work on next:\n${rows.join('')}${lost}`;
}
