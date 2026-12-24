// Feeds: what people and papers say about building software, gathered by other systems into a folder outside this repo.
// A row is a lead with a name and a link on it. Many people saying a thing makes it worth testing, never proven, so rows
// are shown beside our own answers and cannot turn "we do not know yet" into an answer.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readJsonl, str } from './parse.ts';
import { clip } from './record.ts';
import { canon, spoken, words } from './words.ts';

export interface Voice {
  /** The claim, then the reason or the quote behind it. */
  readonly title: string; readonly says: string;
  /** The people or authors who say it, then those who say the opposite. */
  readonly who: readonly string[]; readonly against: readonly string[];
  readonly date: string; readonly url: string;
}
/** A voice and the extra words it can be found by. */
export interface Row { readonly voice: Voice; readonly searched: string }

const names = (v: unknown): string[] => [...new Set((Array.isArray(v) ? v : []).map(str).filter((s) => s.trim() !== ''))];

/** Every row of every `*.jsonl` in the folder. A row with no claim, no name or no link is dropped: nobody could check it. */
export function loadFeeds(dir: string): Row[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.jsonl')).toSorted().flatMap((f) => readJsonl(join(dir, f))).flatMap((row): Row[] => {
    if (row['kind'] === 'question') return []; // an open question is nobody's view: open.ts shows those
    const title = str(row['title']).trim(), who = names(row['who']), url = str(row['url']);
    if (title === '' || who.length === 0 || !/^https?:\/\//.test(url)) return [];
    const says = clip(str(row['says']).trim(), 320), voice = { title, says, who, against: names(row['against']), date: str(row['date']), url };
    return [{ voice, searched: `${says} ${str(row['words'])}` }];
  });
}

/** A voice speaks to a question when it holds this share of the question's word weight, its claim alone this much, and */
const COVER = 0.6;
const IN_CLAIM = 0.3;
/** its claim this many of the question's words, or all of them when there are fewer. One shared word is a coincidence. */
const WORDS_IN_CLAIM = 2;
/** The question is more than this share of what the claim talks about. A long quote shares two words with almost anything. */
const ABOUT_IT = 0.2;
/** Backing lifts a claim up to here: past a handful of people, what it says about the question counts for more. */
const ENOUGH_PEOPLE = 8;

/** The voices that speak to a question, best first. More people behind a claim lifts it; one pass, so a large feed stays quick. */
export function listen(rows: readonly Row[], phrasings: readonly string[], limit: number): Voice[] {
  const wanted = phrasings.map((p) => [...new Set(words(p))]), asked = new Set(wanted.flat());
  const said = (text: string): Set<string> => new Set(spoken(text).map(canon));
  const held = (all: ReadonlySet<string>): Set<string> => new Set([...all].filter((w) => asked.has(w)));
  const cards = rows.map(({ voice, searched }) => {
    const claim = said(voice.title), title = held(claim);
    return { voice, title, rest: held(said(searched)), about: title.size > ABOUT_IT * claim.size };
  });
  const seen = new Map([...asked].map((w) => [w, cards.filter((c) => c.title.has(w) || c.rest.has(w)).length]));
  const weigh = (list: readonly string[]): number => list.reduce((n, w) => n + Math.log(1 + rows.length / ((seen.get(w) ?? 0) + 0.5)), 0);
  const spoke = new Set<string>();
  return cards.filter((c) => c.about).flatMap(({ voice, title, rest }) => {
    const best = Math.max(0, ...wanted.map((list) => {
      const claimed = list.filter((w) => title.has(w)), all = weigh(list), inClaim = weigh(claimed);
      const covered = weigh(list.filter((w) => title.has(w) || rest.has(w)));
      const speaks = covered >= COVER * all && inClaim >= IN_CLAIM * all && claimed.length >= Math.min(WORDS_IN_CLAIM, list.length);
      return speaks ? covered + inClaim : 0; // a weight, not a share: matching four rare words says more than matching the only word
    }));
    return best > 0 ? [{ voice, score: best * (1 + Math.log2(Math.min(voice.who.length, ENOUGH_PEOPLE)) / 4) }] : [];
  }).toSorted((a, b) => b.score - a.score).map((x) => x.voice).filter(({ who }) => {
    const speaker = who.join(), again = spoke.has(speaker); // one turn each: people repeat themselves
    spoke.add(speaker);
    return !again;
  }).slice(0, limit);
}
