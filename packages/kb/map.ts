// The map: every problem in software, from the God Questions down, in plain words. Each one holds its ideal answer, the
// best answer today and how sure we are of it, the gap, what failed, who disagrees and what to try next. `siso ask`
// says which problem a question belongs to, and the questions nobody could answer say which problem to work on next.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { openOn, type Open } from './open.ts';
import { isObj, objs, readJson, readJsonl, str } from './parse.ts';
import { words } from './words.ts';

/** held: a check in this repo refuses the mistake. shown: somebody measured it or runs on it. said: a view, with a name on it. */
export type Sure = 'held' | 'shown' | 'said';
export interface Finding { readonly says: string; readonly sure: Sure; readonly from: string }
export interface Problem {
  readonly id: string; readonly question: string;
  /** The words an expert would use for it. */
  readonly also: string;
  /** The ways people ask it in everyday words. */
  readonly asked: readonly string[];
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
  const dir = join(repo, 'GOALS', 'map');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.json')).toSorted().flatMap((f) => {
    const area = readJson(join(dir, f));
    return isObj(area) ? objs(area['problems']) : [];
  }).map((p) => {
    const d = p['disagree'];
    return {
      id: str(p['id']), question: str(p['question']), also: str(p['also']), asked: texts(p['asked']), ideal: str(p['ideal']), needs: texts(p['needs']),
      today: objs(p['today']).map((t) => ({ says: str(t['says']), sure: SURE[str(t['sure'])] ?? 'said', from: str(t['from']) })),
      gap: str(p['gap']), failed: texts(p['failed']), next: str(p['next']),
      disagree: isObj(d) ? { one: str(d['one']), other: str(d['other']), settle: str(d['settle']) } : null,
    };
  });
}

/** `problem` when we are sure. When we are not, `near` holds the closest ones and the asker picks: a wrong home hides a new problem. */
export interface Place { readonly problem: Problem | null; readonly near: readonly Problem[] }
/** Sure means: one way of asking has half its word weight here, and two of its words when it has them, */
const SURE_COVER = 0.6;
const SURE_WORDS = 2;
/** and the runner-up is this far behind. */
const SURE_LEAD = 1.75;
/** Another way of asking that points at the same place counts for this much. On our 69 questions 0.5 and 1 both put 67 right, and 0 put 65. */
const AGREES = 0.5;
const NEAR = 3;
/** Two ways to see that a question was asked before: the same sentence, or the same words that carry its topic, two at least. */
const marks = (question: string): string[] => {
  const topic = [...new Set(words(question))].toSorted();
  return [(question.toLowerCase().match(/[a-z0-9]+/g) ?? []).join(' '), ...(topic.length > 1 ? [`= ${topic.join(' ')}`] : [])];
};

interface Home { readonly problem: Problem; readonly marks: readonly string[]; readonly held: ReadonlySet<string> }
interface Homes { readonly homes: readonly Home[]; /** How many problems hold a word. */ readonly seen: ReadonlyMap<string, number> }
const known = new WeakMap<readonly Problem[], Homes>();
/** The words of every problem, worked out once for each map and not again for each question. */
function homesOf(problems: readonly Problem[]): Homes {
  const before = known.get(problems);
  if (before) return before;
  const homes = problems.map((p): Home => ({
    problem: p, marks: [p.question, ...p.asked].flatMap(marks), held: new Set(words([p.question, p.also, ...p.asked].join(' '))),
  }));
  const seen = new Map<string, number>();
  for (const { held } of homes) for (const w of held) seen.set(w, (seen.get(w) ?? 0) + 1);
  const found = { homes, seen };
  known.set(problems, found);
  return found;
}

/**
 * Where a question belongs. Asking with a problem's own name goes straight to it, and so does a way of asking that is on the
 * map already: when those were weighed like any other, 87 of our own 727 led nowhere. For the rest, rare words weigh more
 * than common ones.
 */
export function place(problems: readonly Problem[], phrasings: readonly string[]): Place {
  const named = problems.find((p) => phrasings.includes(p.id));
  if (named) return { problem: named, near: [] };
  const said = new Set(phrasings.flatMap(marks)), { homes, seen } = homesOf(problems);
  const [asked, ...others] = homes.filter((h) => h.marks.some((m) => said.has(m)));
  if (asked && others.length === 0) return { problem: asked.problem, near: [] };
  const weigh = (list: readonly string[]): number => list.reduce((n, w) => n + Math.log(1 + homes.length / ((seen.get(w) ?? 0) + 0.5)), 0);
  const wanted = phrasings.map((p) => [...new Set(words(p))]);
  const ranked = homes.map(({ problem, held }) => {
    const tries = wanted.map((list) => {
      const shared = list.filter((w) => held.has(w)), score = weigh(shared);
      return { score, enough: score >= SURE_COVER * weigh(list) && shared.length >= Math.min(SURE_WORDS, list.length) };
    });
    const [best, ...rest] = tries.toSorted((a, b) => b.score - a.score);
    return { problem, enough: best?.enough ?? false, score: (best?.score ?? 0) + AGREES * rest.reduce((n, t) => n + t.score, 0) };
  }).filter((x) => x.score > 0).toSorted((a, b) => b.score - a.score);
  const [first, second] = ranked;
  const sure = first !== undefined && first.enough && first.score >= SURE_LEAD * (second?.score ?? 0);
  return sure ? { problem: first.problem, near: [] } : { problem: null, near: ranked.slice(0, NEAR).map((x) => x.problem) };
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

export const formatNear = (near: readonly Problem[]): string => near.length === 0 ? ''
  : `\nThe nearest problems on our map. If one fits, ask again with --also "<its name>":\n${near.map((p) => `- ${p.id}: ${p.question}\n`).join('')}`;

/** One question somebody asked: whether we knew, and the problem it belongs to. */
export interface Asked { readonly question: string; readonly known: boolean; readonly problem: string }
export const loadAsked = (file: string): Asked[] =>
  readJsonl(file).map((a) => ({ question: str(a['question']), known: a['known'] === true, problem: str(a['problem']) }));
export interface Next { readonly problem: Problem; readonly asked: number; readonly unlocks: number }
/** `homeless` are the questions that belong to no problem yet. */
export interface WorkList { readonly next: readonly Next[]; readonly homeless: readonly string[] }

/** 0 when nothing is written down, 1 for somebody's view, 2 when it was measured, 3 when a check here holds it. */
const proof = (p: Problem): number => Math.max(0, ...p.today.map((t) => ({ said: 1, shown: 2, held: 3 })[t.sure]));

/** The problems to work on next: the weakest proof, then what was asked most, then what most others wait for. */
export function nextUp(problems: readonly Problem[], asked: readonly Asked[], limit: number): WorkList {
  const waiting = (id: string, met: Set<string>): Set<string> => {
    for (const p of problems) if (p.needs.includes(id) && !met.has(p.id)) waiting(p.id, met.add(p.id));
    return met;
  };
  const next = problems.map((problem) => ({
    problem, asked: asked.filter((a) => a.problem === problem.id).length, unlocks: waiting(problem.id, new Set()).size,
  })).toSorted((a, b) => proof(a.problem) - proof(b.problem) || b.asked - a.asked || b.unlocks - a.unlocks);
  const housed = new Set(asked.filter((a) => a.problem !== '').map((a) => a.question)); // asked again, with the problem's name
  const homeless = new Set(asked.filter((a) => !a.known).map((a) => a.question).filter((q) => !housed.has(q)));
  return { next: next.slice(0, limit), homeless: [...homeless].slice(-limit) };
}

/** `open` is the bank of God Questions, shown under the problem each belongs to; `blocks` is what trades pay for (wanted.ts). */
export function formatNext({ next, homeless }: WorkList, open: readonly Open[] = [], blocks = ''): string {
  const asks = (p: Problem): string => {
    const { count, first } = openOn(open, p);
    return first ? `   God Questions on it: ${count}. The nearest: ${first.question} (${first.id})\n     Cheapest test: ${first.test}\n` : '';
  };
  const rows = next.map(({ problem: p, asked, unlocks }, i) => `${i + 1}. ${p.question} (${p.id})\n`
    + `   Times asked: ${asked}. Problems that wait for it: ${unlocks}. Best proof so far: ${['none', HOW.said, HOW.shown, HOW.held][proof(p)]}.\n`
    + (p.next ? `   Try next: ${p.next}\n` : '') + asks(p));
  const lost = homeless.length > 0 ? `\nAsked, and on no part of the map yet:\n${homeless.map((q) => `- ${q}\n`).join('')}` : '';
  return `What to work on next:\n${rows.join('')}${blocks}${lost}`;
}
