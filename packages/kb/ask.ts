// ask: a plain question in, the few records that answer it out, each with the place it came from. Ranking is the
// knowledge engine's BM25 over stemmed words, so a rare word counts for more than a common one and no single word has
// to match. When the best record covers too little of the question, the answer is "we do not know yet": a gap to
// research is worth more than a confident wrong record.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { searcher, type CompiledEntry } from '../knowledge/index.ts';
import { loadExternalCorpus } from './cold.ts';
import { loadHot } from './hot.ts';
import { isObj, objs, readJson, str } from './parse.ts';
import { clip, record, type KbRecord } from './record.ts';

/** Words that carry no topic in a question about software. */
const FILLER = new Set((
  'a about actually after again all already also am an and another any anyone anything are as ask at avoid away be because been before being best '
  + 'better between big both but by can come correct could did do does doing done each else ever every find for from get give go going good got had '
  + 'happen has have he help her here him his how i if in into is it its just keep kind know let like long look lot make many may me might more most '
  + 'much must my need never new no not now of off ok on once one only or other our out over own pick please put really right same say see set should '
  + 'show so some someone something still stop such take tell than that the their them then there these they thing think this those to too true try two '
  + 'under up us use used using very want was way we well were what when where whether which while who why will with without work would yes yet you '
  + 'your'
).split(' '));

/** Different words for one idea. Each group is stemmed, and the first word stands for the rest. */
const SAME: readonly string[] = [
  'flaky flake flakiness intermittent randomly', 'postgres postgresql pg', 'typescript ts', 'javascript js', 'pr prs', 'price money currency cent',
  'idempotent idempotency', 'monolith microservice', 'timeout deadline', 'permission authorization authorisation', 'login auth authentication',
  'judge grader grade evaluator', 'invalid illegal bad', 'impossible unrepresentable', 'cost expensive spend bill',
  'licence license', 'colour color', 'delete remove', 'fast quick speed', 'slow latency', 'doc documentation', 'screen page',
  'agent subagent', 'kubernetes k8s', 'secret credential', 'verify proof prove',
];

/** One spelling per word: caching, cached and cache are the same word. */
export function stem(word: string): string {
  let w = word;
  if (w.length > 4 && w.endsWith('ies')) w = `${w.slice(0, -3)}y`;
  else if (w.length > 3 && w.endsWith('s') && !/(ss|us|is)$/.test(w)) w = w.slice(0, -1);
  const cut = /^(.{3,})(?:ing|ed|ion)$/.exec(w)?.[1];
  if (cut !== undefined && /[aeiouy]/.test(cut)) w = cut.replace(/([^aeiouls])\1$/, '$1');
  return w.length > 3 && w.endsWith('e') ? w.slice(0, -1) : w;
}

const ALIAS = new Map(SAME.flatMap((group) => {
  const words = group.split(' ').map(stem);
  return words.map((w) => [w, words[0] ?? w] as const);
}));
const canonical = new Map<string, string>();
const canon = (word: string): string => {
  const known = canonical.get(word), found = known ?? ALIAS.get(stem(word)) ?? stem(word);
  canonical.set(word, found);
  return found;
};
const spoken = (text: string): string[] => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length > 1 && !FILLER.has(w));
const words = (text: string): string[] => spoken(text).map(canon);
const normalize = (text: string): string => words(text).join(' ');
/** A record's own words, without the JSON field names every record shares. */
const prose = (r: KbRecord): string => r.text.replace(/"[a-z0-9_]+":/g, ' ');

export interface Answer {
  readonly record: KbRecord; readonly score: number; readonly answers: boolean;
  /** Share of the question's word weight this record holds, 0 to 1. */
  readonly cover: number;
}
export interface AskResult {
  readonly question: string; readonly known: boolean; readonly answers: readonly Answer[]; readonly records: number; readonly missing: readonly string[];
}
export interface Shelf {
  readonly records: readonly KbRecord[];
  /** `also` holds the same question in an expert's words: records are written in those. */
  ask(question: string, limit?: number, also?: readonly string[]): AskResult;
}

/** Lists of third-party parts. They rank below what we have learned, or a question about a database table finds a table widget. */
const PARTS = /corpus:(?:ui\/|raw\/|infra\/radar-latest)/;

/** An answer holds this share of the question's word weight, and its title touches the question. Anything less is a neighbour. */
const KNOWN = 0.6;
const TITLE_TOUCH = 0.05;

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

/** Everything the repo and its corpus know, once each: a corpus file read through two doors is one record. */
export function loadShelf(repo: string, corpus: string | null): Shelf {
  const all = [...loadHot(repo).records, ...rules(repo), ...decisions(repo), ...(corpus ? loadExternalCorpus(corpus) : [])];
  const unique = new Map<string, KbRecord>();
  for (const r of all) {
    const id = `${r.ref.replace('corpus:', 'corpus/')} ${r.title}`;
    if (!unique.has(id)) unique.set(id, r);
  }
  return shelf([...unique.values()]);
}

function shelf(records: readonly KbRecord[]): Shelf {
  const entries = records.map((r, i): CompiledEntry => ({
    id: String(i), topic: r.title, aliases: r.handles.map((h) => h.trim()), area: r.section, status: PARTS.test(r.ref) ? 'stale' : 'current',
    verifiedDate: '', expires: null, settled: false,
    summary: prose(r), home: r.ref, also: [], supersededBy: null,
  }));
  const sources = { corpusSha256: '', claimsSha256: '' };
  const engine = searcher({ schema: 'knowledge-compiler.index/1', compiledFor: '', sources, areas: {}, entries, claims: [] }, normalize);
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
        const touches = share(card.title, [...new Set(wanted.flat())]) >= TITLE_TOUCH;
        return [{ record: card.record, score: h.score * Math.sqrt(cover), cover, answers: cover >= KNOWN && touches }];
      }).toSorted((a, b) => b.score - a.score);
      // Decided before `limit` cuts the list, so asking for one answer cannot turn a known question into an unknown one.
      const known = ranked.slice(0, 3).some((a) => a.answers);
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

export interface AnswerLine {
  readonly title: string; readonly status: string; readonly dead: boolean; readonly says: string;
  readonly reopen: string; readonly ref: string; readonly answers: boolean;
}
export const answerLines = (r: AskResult): AnswerLine[] => r.answers.map(({ record: x, answers }) => ({
  title: x.title, status: x.status || x.section, dead: x.section === 'dead', says: clip(says(x), 320),
  reopen: x.section === 'dead' ? clip(x.reopen, 160) : '', ref: x.ref, answers,
}));

export function formatAnswer(r: AskResult): string {
  const rows = answerLines(r).map((x, i) => [
    `${i + 1}. ${x.dead ? 'DO NOT: ' : ''}${clip(x.title, 160)} [${x.status}]`,
    ...(x.says ? [`   ${x.says}`] : []), ...(x.reopen ? [`   reopen if: ${x.reopen}`] : []), `   from: ${x.ref}`,
  ].join('\n'));
  if (r.known) return `${rows.join('\n')}\n`;
  const closest = rows.length > 0 ? `\nClosest records, which may not answer it:\n${rows.slice(0, 2).join('\n')}` : '';
  return `We do not know yet: none of ${r.records} records clearly answers this.${closest}\n`
    + 'Ask again with --also "<the words an expert would use>". Still nothing? It is a gap: research it and add what you learn to corpus/.\n';
}
