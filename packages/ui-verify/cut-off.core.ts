// cut-off core: what did the page tell its visitor when its data did not arrive? Compares the words of a normal opening
// with the words of one whose requests were refused. Pure: the browser lives in cut-off.ts.

/** What a visitor can read: the visible lines, and the text of anything marked role="alert". */
export interface Seen { readonly lines: readonly string[]; readonly alerts: readonly string[] }

/**
 * same    the words are all still there (a counter may have moved)
 * says-so something is missing and the page admits it
 * claims-nothing  it says there is nothing, while it only failed to ask
 * blank   next to nothing is left
 * stuck   it still says that it is loading
 * silent  something is missing and nothing says why
 * unopened  even the normal opening showed next to nothing, so there is nothing to compare
 */
export type CutVerdict = 'same' | 'says-so' | 'claims-nothing' | 'blank' | 'stuck' | 'silent' | 'unopened';
export interface CutResult { readonly verdict: CutVerdict; readonly ok: boolean; readonly lost: number; readonly line: string }

const ADMITS = new RegExp([
  "(?:did|do|does|could|can|was|is)(?: not|n[’']t|not) (?:be )?(?:load|get|open|reach|connect|answer|possible|available|respond)",
  'went wrong', 'try again', '(?:you are|you[’\']re) offline', 'no (?:internet|connection)', 'unavailable', 'failed to load',
].join('|'), 'i');
const NOTHING = /(?:^|[.!?:] ?)(?:no|nothing|none)\b|\b(?:nothing|no (?:results|matches|items|data)) (?:found|here|yet|match)|(?:^|\s)0(?=\s+[a-z])/i;
const WAITS = /\b(?:loading|opening|reading|getting|fetching|connecting|please wait)\b|^…$|(?:…|\.\.\.)$/i;
/** Fewer letters than this is a blank page to a visitor. */
const BLANK = 40;

const words = (seen: Seen): Set<string> =>
  new Set(seen.lines.flatMap((l) => l.toLowerCase().match(/[\p{L}\p{M}]{2,}/gu) ?? [])); // no digits: counters move by themselves
const letters = (seen: Seen): number => seen.lines.join('').length;

/** A line that still says it is busy. While a page has one, it may not have finished opening. */
export const isWaiting = (seen: Seen): boolean => seen.lines.some((l) => WAITS.test(l));

/** A zero on a line of its own that was not there before, with the words it counts: "0 components read". */
function newZero(normal: Seen, cut: Seen): string | undefined {
  const zeros = (s: Seen): number => s.lines.filter((l) => l === '0').length;
  return zeros(cut) > zeros(normal) ? `0 ${cut.lines[cut.lines.indexOf('0') + 1] ?? ''}`.trim() : undefined;
}

export function judgeCut(normal: Seen, cut: Seen): CutResult {
  const left = words(cut);
  const had = words(normal);
  const lost = [...had].filter((w) => !left.has(w)).length;
  const before = new Set(normal.lines);
  const fresh = cut.lines.filter((l) => !before.has(l));
  const say = (verdict: CutVerdict, line = ''): CutResult => ({ verdict, ok: verdict === 'same' || verdict === 'says-so', lost, line });
  if (letters(normal) < BLANK) return say('unopened', normal.lines[0]);
  const claim = fresh.find((l) => NOTHING.test(l)) ?? newZero(normal, cut);
  // Two words in a hundred may go: a visitor count, a "live" badge. A new claim of nothing is never small.
  if (claim === undefined && lost <= Math.max(2, had.size / 50)) return say('same');
  const admits = cut.alerts.find((a) => a !== '' && !normal.alerts.includes(a)) ?? fresh.find((l) => ADMITS.test(l));
  if (admits !== undefined) return say('says-so', admits);
  if (claim !== undefined) return say('claims-nothing', claim);
  const waits = fresh.find((l) => WAITS.test(l));
  if (waits !== undefined) return say('stuck', waits);
  return letters(cut) < BLANK ? say('blank') : say('silent');
}
