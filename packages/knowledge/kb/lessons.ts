// Lessons: what our own projects paid for, asked for in the words of somebody who does not know the lesson yet. A lesson says how
// a thing was mended ("ON CONFLICT DO NOTHING without a check of the row count"), and a person asks how it hurts ("two people got the
// same slot"). So a feed row of ours carries `asks`: plain questions it answers, written when it was gathered. A question is matched to
// those, both ways: most of what is asked must be in the lesson, and most of one of its questions must be in what is asked. Unsure is silent.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readJsonl, str } from './parse.ts';
import { clip } from './record.ts';
import { words } from './words.ts';

export interface Lesson { readonly title: string; readonly says: string; readonly from: string; readonly date: string; readonly url: string }
interface Row { readonly lesson: Lesson; readonly asks: readonly ReadonlySet<string>[]; readonly told: ReadonlySet<string> }

/** Every row in the folder that says which questions it answers and links to what taught it. */
export function loadLessons(dir: string): Row[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.jsonl')).toSorted().flatMap((f) => readJsonl(join(dir, f))).flatMap((row): Row[] => {
    const asks = Array.isArray(row['asks']) ? row['asks'].map(str).filter(Boolean) : [], url = str(row['url']), title = str(row['title']).trim();
    if (asks.length === 0 || title === '' || !/^https?:\/\//.test(url)) return [];
    const says = str(row['says']).trim(), who = Array.isArray(row['who']) ? str(row['who'][0]) : '';
    return [{
      lesson: { title, says: clip(says, 320), from: who, date: str(row['date']), url },
      asks: asks.map((a) => new Set(words(a))), told: new Set(words(`${title} ${says} ${asks.join(' ')}`)),
    }];
  });
}

/** The lesson holds this share of the question's word weight, */
const HELD = 0.75;
/** one of its own questions and this one share this much, counted against both, */
const ALIKE = 0.5;
/** and they share this many words: one shared word is a coincidence. */
const WORDS = 2;

/** The lessons that surely answer, best first. */
export function lessonsFor(rows: readonly Row[], phrasings: readonly string[], limit = 2): Lesson[] {
  const seen = new Map<string, number>();
  for (const { told } of rows) for (const w of told) seen.set(w, (seen.get(w) ?? 0) + 1);
  const weigh = (list: Iterable<string>): number => [...list].reduce((n, w) => n + Math.log(1 + rows.length / ((seen.get(w) ?? 0) + 0.5)), 0);
  return phrasings.map((p) => new Set(words(p))).filter((q) => q.size >= WORDS).flatMap((asked) => {
    const all = weigh(asked);
    return rows.flatMap(({ lesson, asks, told }) => {
      const held = weigh([...asked].filter((w) => told.has(w))) / all;
      if (held < HELD) return [];
      const alike = Math.max(0, ...asks.map((ask) => {
        const both = [...asked].filter((w) => ask.has(w));
        return both.length < WORDS ? 0 : weigh(both) / Math.sqrt(all * weigh(ask));
      }));
      return alike >= ALIKE ? [{ lesson, score: held + alike }] : [];
    });
  }).toSorted((a, b) => b.score - a.score).map((x) => x.lesson).filter((l, i, list) => list.indexOf(l) === i).slice(0, limit);
}
