// ask: a plain question in, the few records that answer it out, each with the place it came from. Ranking is the
// knowledge engine's BM25 over stemmed words, so a rare word counts for more than a common one and no single word has
// to match. When the best record covers too little of the question, the map of problems answers; when the map does not
// know either, the answer is "we do not know yet": a gap to research is worth more than a confident wrong record.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { searcher, type CompiledEntry } from '../knowledge/index.ts';
import { loadExternalCorpus } from './cold.ts';
import { listen, loadFeeds, type Voice } from './feeds.ts';
import { loadHot } from './hot.ts';
import { lessonsFor, loadLessons, type Lesson } from './lessons.ts';
import { formatNear, formatProblem, loadMap, place, type Place } from './map.ts';
import { isObj, objs, readJson, str } from './parse.ts';
import { clip, record, type KbRecord } from './record.ts';
import { canon, spoken, stem, words } from './words.ts';

/** A record's own words, without the JSON field names every record shares or `.ts` file extensions. */
const prose = (r: KbRecord): string => r.text.replace(/"[a-z0-9_]+":|\.ts\b/g, ' ');

export interface Answer {
  readonly record: KbRecord; readonly score: number; readonly answers: boolean;
  /** Share of the question's word weight this record holds, 0 to 1. */
  readonly cover: number;
}
interface Ranked {
  readonly question: string; readonly known: boolean; readonly answers: readonly Answer[]; readonly records: number; readonly missing: readonly string[];
}
export interface AskResult extends Ranked, Place {
  /** No record answers it, but the map does: the question surely belongs to a problem that has an answer. */
  readonly mapped: boolean;
  /** What people and papers outside say about it: leads, never counted in `known`. */
  readonly heard: readonly Voice[];
  /** What our own projects paid for and that surely answers this question. They count in `known`. */
  readonly lessons: readonly Lesson[];
}
/** `also` holds the same question in an expert's words: records are written in those. */
type Ask<T> = (question: string, limit?: number, also?: readonly string[]) => T;
export interface Shelf { readonly records: readonly KbRecord[]; readonly ask: Ask<AskResult> }

/** Lists of third-party parts. They rank below what we have learned, or a question about a database table finds a table widget. */
const PARTS = /corpus:(?:ui\/|raw\/|infra\/radar-latest)/;

/** An answer holds this share of the question's word weight, and its title touches the question. Anything less is a neighbour. */
const KNOWN = 0.6;
const TITLE_TOUCH = 0.2;
/** It shares this many of the asked words, unless every way of asking is shorter. "Log" alone finds a log file for "what should I never log". */
const WORDS_SHARED = 2;
/** We know when one of this many best records answers. */
const DECIDED_BY = 3;

function rules(repo: string): KbRecord[] {
  const file = readJson(join(repo, 'rules.json'));
  return !isObj(file) ? [] : objs(file['rules']).map((r) => record({
    section: 'adopted', tier: 'hot', ref: `rules.json#${str(r['id'])}`, title: str(r['rule']), status: 'ENFORCED',
    why: str(r['incident']), handles: [str(r['id'])], raw: r,
  }));
}

function decisions(repo: string): KbRecord[] {
  const dir = join(repo, 'docs', 'adr');
  return !existsSync(dir) ? [] : readdirSync(dir).filter((f) => f.endsWith('.md')).toSorted().map((f) => {
    const text = readFileSync(join(dir, f), 'utf8'), title = /^#\s+(.+)$/m.exec(text)?.[1] ?? f;
    const why = clip(text.split('\n').find((l) => /^[A-Z][^|]{60,}/.test(l)) ?? '', 200);
    return record({ section: 'adopted', tier: 'hot', ref: `docs/adr/${f}`, title, status: 'DECIDED', why, raw: text });
  });
}

/** At most this many outside voices beside an answer, so they never crowd out our own records. */
const VOICES = 3;

/** Everything the repo and its corpus know, once each: a corpus file read through two doors is one record. `feeds` adds what others say. */
export function loadShelf(repo: string, corpus: string | null, feeds: string | null = null): Shelf {
  const all = [...loadHot(repo).records, ...rules(repo), ...decisions(repo), ...(corpus ? loadExternalCorpus(corpus) : [])];
  const unique = new Map<string, KbRecord>();
  for (const r of all) {
    const id = `${r.ref.replace('corpus:', 'corpus/')} ${r.title}`;
    if (!unique.has(id)) unique.set(id, r);
  }
  const own = shelf([...unique.values()]), voices = feeds ? loadFeeds(feeds) : [], problems = loadMap(repo), paid = feeds ? loadLessons(feeds) : [];
  const ask: Ask<AskResult> = (question, limit, also = []) => {
    const home = place(problems, [question, ...also]), name = home.problem?.id;
    const said = [question === name ? home.problem?.question ?? '' : question, ...also.filter((a) => a !== name)]; // a name is not a way of asking
    const found = own.ask(said[0] ?? '', limit, said.slice(1)), mapped = !found.known && (home.problem?.today.length ?? 0) > 0;
    const lessons = lessonsFor(paid, said), told = new Set(lessons.map((l) => l.url + l.title)); // said once, as ours
    const heard = listen(voices, said, VOICES).filter((v) => !told.has(v.url + v.title));
    return { ...found, known: found.known || mapped || lessons.length > 0, mapped, question, lessons, heard, ...home };
  };
  return { records: own.records, ask };
}

function shelf(records: readonly KbRecord[]): { readonly records: readonly KbRecord[]; readonly ask: Ask<Ranked> } {
  const entries = records.map((r, i): CompiledEntry => ({
    id: String(i), topic: r.title, aliases: r.handles.map((h) => h.trim()), area: r.section, status: PARTS.test(r.ref) ? 'stale' : 'current',
    verifiedDate: '', expires: null, settled: false,
    summary: prose(r), home: r.ref, also: [], supersededBy: null,
  }));
  const sources = { corpusSha256: '', claimsSha256: '' };
  const engine = searcher({ schema: 'knowledge-compiler.index/1', compiledFor: '', sources, areas: {}, entries, claims: [] }, (text) => words(text).join(' '));
  const cards = records.map((r) => {
    const name = `${r.title} ${r.handles.join(' ')}`;
    return { record: r, title: new Set(words(name)), held: new Set(words(`${name} ${prose(r)}`)) };
  });
  const seen = new Map<string, number>();
  for (const { held } of cards) for (const w of held) seen.set(w, (seen.get(w) ?? 0) + 1);
  const sum = (list: readonly string[]): number => list.reduce((n, w) => n + Math.log(1 + records.length / ((seen.get(w) ?? 0) + 0.5)), 0);
  return {
    records,
    ask(question, limit = 5, also = []) {
      const phrasings = [question, ...also].map(spoken);
      const missing = phrasings[0]?.filter((w) => !seen.has(canon(w))) ?? [];
      // "type checking" also asks for "typecheck": two words count as one when some record writes them as one.
      const joined = phrasings.flatMap((said) => said.slice(1).map((w, i) => canon(`${said[i] ?? ''}${stem(w)}`))).filter((w) => seen.has(w));
      const wanted = phrasings.map((said) => [...new Set(said.map(canon))]).filter((asked) => asked.length > 0);
      const share = (has: ReadonlySet<string>, asked: readonly string[]): number => sum(asked.filter((w) => has.has(w))) / sum(asked);
      const ranked = engine.search([...phrasings.flat(), ...joined].join(' '), 40).flatMap((h): Answer[] => {
        const card = cards[Number(h.entry.id)];
        if (!card) return [];
        const cover = Math.max(0, ...wanted.map((asked) => share(card.held, asked)));
        const asked = [...new Set(wanted.flat())], shared = asked.filter((w) => card.held.has(w)).length;
        const least = Math.min(WORDS_SHARED, Math.max(...wanted.map((said) => said.length)));
        const touches = shared >= least && share(card.title, asked) >= TITLE_TOUCH;
        return [{ record: card.record, score: h.score * Math.sqrt(cover), cover, answers: cover >= KNOWN && touches }];
      }).toSorted((a, b) => b.score - a.score);
      // Decided before `limit` cuts the list, so asking for one answer cannot turn a known question into an unknown one.
      const known = ranked.slice(0, DECIDED_BY).some((a) => a.answers);
      return { question, known, answers: ranked.slice(0, limit), records: records.length, missing };
    },
  };
}

/** What a record says in one line. A record with no reason of its own is quoted by its longest sentence. */
function says(r: KbRecord): string {
  if (r.why.length >= 25) return r.why;
  const quoted = [...r.text.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1] ?? '');
  const sentences = quoted.filter((v) => v.includes(' ') && v !== r.title.toLowerCase());
  return sentences.toSorted((x, y) => y.length - x.length)[0] ?? r.why;
}

const few = (people: readonly string[]): string => people.length > 4 ? `${people.slice(0, 3).join(', ')} and ${people.length - 3} more` : people.join(', ');
/** What people outside say, under a heading that says it is not proven here. Empty when nobody said anything close. */
function formatHeard(r: AskResult): string {
  const rows = r.heard.map((x) => [
    `- ${clip(x.title, 240)}`, ...(x.says ? [`  ${x.says}`] : []), `  said by: ${few(x.who)}${x.date ? ` (${x.date})` : ''}`,
    ...(x.against.length > 0 ? [`  disagrees: ${few(x.against)}`] : []), `  from: ${x.url}`,
  ].join('\n'));
  return rows.length === 0 ? '' : `\nWhat others say. Leads to test, not proven here:\n${rows.join('\n')}\n`;
}

/** What it cost us, first: the asker is about to do the same. */
const formatLessons = (lessons: readonly Lesson[]): string => lessons.length === 0 ? '' : `We have paid for something like this before:\n${lessons.map((l) =>
  [`- ${clip(l.title, 240)}`, ...(l.says ? [`  ${l.says}`] : []), `  ${l.from}${l.date ? `, ${l.date}` : ''}: ${l.url}`, ''].join('\n')).join('')}\n`;

export interface AnswerLine {
  readonly title: string; readonly status: string; readonly dead: boolean; readonly says: string;
  readonly reopen: string; readonly ref: string; readonly answers: boolean;
}
export const answerLines = (r: AskResult): AnswerLine[] => r.answers.map(({ record: x, answers }) => ({
  title: x.title, status: x.status || x.section, dead: x.section === 'dead', says: clip(says(x), 320),
  reopen: x.section === 'dead' ? clip(x.reopen, 160) : '', ref: x.ref, answers,
}));

/**
 * Only what surely answers the question, `limit` records at most. A reader believes whatever is printed: shown our closest
 * misses as well, an agent gave worse answers than with nothing (S19-036). So records speak only when the asker added an
 * expert's words, which is when they are right. For a plain question the map answers, or nobody does.
 */
export function askSure(on: Shelf, question: string, limit = 5, also: readonly string[] = []): AskResult {
  const r = on.ask(question, Math.max(limit, DECIDED_BY), also), expert = also.some((a) => a !== r.problem?.id);
  const answers = expert ? r.answers.filter((a) => a.answers).slice(0, limit) : [];
  const mapped = answers.length === 0 && (r.problem?.today.length ?? 0) > 0;
  return { ...r, answers, mapped, known: answers.length > 0 || mapped || r.lessons.length > 0, near: [] };
}

export function formatAnswer(r: AskResult): string {
  const rows = answerLines(r).map((x, i) => [
    `${i + 1}. ${x.dead ? 'DO NOT: ' : ''}${clip(x.title, 160)} [${x.status}]`,
    ...(x.says ? [`   ${x.says}`] : []), ...(x.reopen ? [`   reopen if: ${x.reopen}`] : []), `   from: ${x.ref}`,
  ].join('\n'));
  const closest = rows.length > 0 ? `\nClosest records, which may not answer it:\n${rows.join('\n')}\n` : '';
  const again = 'Ask again with --also "<the words an expert would use>": our records only answer to those. --near shows the closest misses.\n';
  const paid = formatLessons(r.lessons);
  if (r.mapped) return `${paid}${formatProblem(r.problem).trimStart()}${closest}\nToo broad? ${again}${formatHeard(r)}`;
  const rest = `${formatProblem(r.problem)}${formatNear(r.near)}${formatHeard(r)}`;
  if (r.known) return `${paid}${rows.length > 0 ? `${rows.join('\n')}\n` : ''}${rest}`.trimStart();
  return `We do not know yet: none of ${r.records} records clearly answers this. Go on with what you know, or research it.\n`
    + `${again}It is a gap: add what you learn to corpus/.\n${closest}${rest}`;
}
