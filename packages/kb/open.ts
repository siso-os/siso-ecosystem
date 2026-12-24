// Open questions: what nobody has settled yet, each with the cheapest test that would. The bank is private to SISO, so a
// daily job writes it into the feeds folder as rows of kind "question", tied to the problems on the map they belong to.
// A question is never an answer and never a voice: it is shown on its own line, one at most, and only when it is close.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readJsonl, str } from './parse.ts';
import { words } from './words.ts';

export interface Open { readonly id: string; readonly question: string; readonly test: string; readonly on: readonly string[]; readonly searched: string }

/** Every question of every `*.jsonl` in the folder. One with no test is dropped: nobody could settle it. */
export function loadOpen(dir: string): Open[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.jsonl')).toSorted().flatMap((f) => readJsonl(join(dir, f)))
    .filter((r) => r['kind'] === 'question').flatMap((r): Open[] => {
      const id = str(r['id']), question = str(r['title']).trim(), test = str(r['says']).trim();
      const on = Array.isArray(r['on']) ? r['on'].map(str) : [];
      return id && question && test ? [{ id, question, test, on, searched: str(r['words']) }] : [];
    });
}

/** Tied to the asker's own problem, a question holds this many of the asker's words (all of them when there are fewer) and this share of their weight. */
const TIED = { words: 2, cover: 0.25 };
/** With no such tie it needs more: on 14 everyday questions two shared words named the wrong one 2 times in 3. */
const LOOSE = { words: 3, cover: 0.6 };

/** The one open question nearest to what was asked, or null. `problem` is where the question belongs on the map, when known. */
export function openNear(rows: readonly Open[], phrasings: readonly string[], problem: string | null): Open | null {
  const wanted = phrasings.map((p) => [...new Set(words(p))]).filter((w) => w.length > 0);
  const cards = rows.map((row) => ({ row, says: new Set(words(row.question)), held: new Set(words(`${row.question} ${row.searched}`)) }));
  const seen = new Map<string, number>();
  for (const { held } of cards) for (const w of held) seen.set(w, (seen.get(w) ?? 0) + 1);
  const rare = (w: string): number => Math.log(1 + rows.length / ((seen.get(w) ?? 0) + 0.5));
  const weigh = (list: readonly string[]): number => list.map(rare).reduce((a, b) => a + b, 0);
  let best: { row: Open; score: number } | null = null;
  for (const { row, says, held } of cards) {
    const tied = problem !== null && row.on.includes(problem), least = tied ? TIED : LOOSE;
    for (const list of wanted) {
      const share = weigh(list.filter((w) => held.has(w))) / weigh(list), said = list.filter((w) => says.has(w)).length;
      if (said < (tied ? Math.min(least.words, list.length) : least.words) || share < least.cover) continue;
      const score = share + (tied ? 1 : 0);
      if (!best || score > best.score) best = { row, score };
    }
  }
  return best?.row ?? null;
}

export const formatOpen = (q: Open | null): string =>
  q ? `\nNobody has settled this one yet: ${q.question} (${q.id})\n  The cheapest test that would: ${q.test}\n` : '';

/** The open questions the bank ties to one problem, the nearest to it first. */
export function openOn(
  rows: readonly Open[], problem: { readonly id: string; readonly question: string; readonly also: string },
): { readonly count: number; readonly first: Open | null } {
  const tied = rows.filter((r) => r.on.includes(problem.id)), about = new Set(words(`${problem.question} ${problem.also}`));
  const near = (r: Open): number => new Set(words(r.question).filter((w) => about.has(w))).size;
  return { count: tied.length, first: tied.toSorted((a, b) => near(b) - near(a) || a.id.localeCompare(b.id))[0] ?? null };
}
