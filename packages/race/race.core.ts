// The race's judgement, pure: what counts as the same answer, how strong the judge is, who wins and why nobody else does.
export interface Answer { readonly code: number | null; readonly out: string; readonly err: string }
export interface Wrong { readonly at: string; readonly today: string; readonly said: string }
export interface Edit { readonly file: string; readonly line: number; readonly from: string; readonly to: string }
/** An edit, and the whole file as it is with that edit made. */
export interface Planted extends Edit { readonly body: string }

/** Lines that today's own version prints differently from one run to the next (a time, a random id): they are never compared. */
function unsteady(a: string, b: string): ReadonlySet<number> {
  const x = a.split('\n'), y = b.split('\n'), out = new Set<number>();
  if (x.length !== y.length) for (let i = 0; i < Math.max(x.length, y.length); i++) out.add(i);
  else for (const [i, l] of x.entries()) if (l !== y[i]) out.add(i);
  return out;
}
const without = (text: string, skip: ReadonlySet<number>): string => text.split('\n').filter((_, i) => !skip.has(i)).join('\n');

export interface Mask { readonly out: ReadonlySet<number>; readonly err: ReadonlySet<number> }
export const maskOf = (a: Answer, b: Answer): Mask => ({ out: unsteady(a.out, b.out), err: unsteady(a.err, b.err) });
export const NO_MASK: Mask = { out: new Set(), err: new Set() };

/** null when the answers are the same: exit code, output and errors, less the lines today's version cannot repeat itself. */
export function differs(at: string, today: Answer, said: Answer, mask: Mask = NO_MASK): Wrong | null {
  const cry = said.err ? `: ${said.err.trim().slice(0, 160)}` : '';
  if (today.code !== said.code) return { at, today: `exit ${today.code}`, said: `exit ${said.code}${cry}` };
  for (const [a, b] of [[without(today.out, mask.out), without(said.out, mask.out)], [without(today.err, mask.err), without(said.err, mask.err)]] as const) {
    if (a === b) continue;
    const x = a.split('\n'), y = b.split('\n'), i = x.findIndex((l, n) => l !== y[n]), k = i < 0 ? x.length : i;
    return { at, today: (x[k] ?? '(nothing more)').slice(0, 200), said: (y[k] ?? '(nothing more)').slice(0, 200) };
  }
  return null;
}

/** How far two lines are apart, in letters. A duration moves by one or two; an id or a random number by many. */
function apart(a: string, b: string): number {
  let n = Math.abs(a.length - b.length);
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) n++;
  return n;
}
const RANDOM = 6;
/** What today's version never says twice (an id, a random number) nobody may say twice. Copies of one warm program would, and the mask
 *  would hide it. */
export function repeats(at: string, today: readonly [Answer, Answer], said: readonly [Answer, Answer]): Wrong | null {
  const [a, b, x, y] = [today[0].out, today[1].out, said[0].out, said[1].out].map((t) => t.split('\n')) as [string[], string[], string[], string[]];
  const i = a.length === b.length ? a.findIndex((l, n) => apart(l, b[n] ?? '') >= RANDOM && x[n] !== undefined && x[n] === y[n]) : -1;
  return i < 0 ? null : { at, today: `${a[i]}, then ${b[i]}`.slice(0, 200), said: `${x[i]} both times`.slice(0, 200) };
}

/** What a program left on disk: each file it made, changed or took away, and a fingerprint of what is in it now. */
export type Left = ReadonlyMap<string, string>;
/** Printing the same and writing something else is not the same. `again` is today's second run: names and contents that it cannot
 *  repeat are only counted. */
export function leftDiffers(today: Left, again: Left, said: Left): Wrong | null {
  const steady = new Set([...today.keys()].filter((f) => again.has(f)));
  for (const f of steady) {
    const [t, s] = [today.get(f) ?? '', said.get(f)];
    if (s === undefined || (t === again.get(f) && t !== s)) return { at: `the file ${f} it leaves behind`, today: t, said: s ?? '(as it was)' };
  }
  const own = today.size - steady.size, more = [...said.keys()].filter((f) => !steady.has(f));
  const such = more[0] ? `, such as ${more[0]}` : '';
  return more.length === own ? null : { at: `the files it leaves behind${such}`, today: `${own} more`, said: `${more.length} more` };
}

/** The lines of one function in a file, so that mistakes are planted where the race is and nowhere else. */
export function linesOf(source: string, fn: string | undefined): readonly [number, number] {
  const lines = source.split('\n');
  if (fn === undefined) return [1, lines.length];
  const start = lines.findIndex((l) => new RegExp(`^export (?:async )?(?:function|const) ${fn}\\b`).test(l));
  if (start < 0) return [1, lines.length];
  const end = lines.findIndex((l, i) => i >= start && (/^(?:\}|[\])].*;\s*$)/.test(l) || (i === start && /;\s*$/.test(l))));
  return [start + 1, (end < 0 ? lines.length - 1 : end) + 1];
}

const more = (n: string): string => String(Number(n) + 1);
/** What a hand slips on. `++` for `--` is left out: that loops for ever, which any judge sees, so it says nothing about this one. */
const SLIPS: readonly (readonly [RegExp, string | ((found: string) => string)])[] = [
  [/ === /g, ' !== '], [/ !== /g, ' === '], [/ <= /g, ' < '], [/ >= /g, ' > '], [/ < /g, ' <= '], [/ > /g, ' >= '],
  [/ && /g, ' || '], [/ \|\| /g, ' && '], [/ \+ /g, ' - '], [/ - /g, ' + '], [/ \* /g, ' + '], [/ \/ /g, ' * '], [/ % /g, ' / '],
  [/ \+= /g, ' -= '], [/ -= /g, ' += '], [/\btrue\b/g, 'false'], [/\bfalse\b/g, 'true'], [/\.every\(/g, '.some('], [/\.some\(/g, '.every('],
  [/\bMath\.min\b/g, 'Math.max'], [/\bMath\.max\b/g, 'Math.min'], [/(?<![\w.])\d+(?![\w.])/g, more],
];
/** Nothing runs here: blank lines, comments, imports, types. */
const IDLE = /^\s*(?:$|\/\/|\/?\*|import\b|export (?:type|interface)\b|type\b|interface\b)/;
const quoted = (line: string, at: number): boolean => (line.slice(0, at).match(/['"`]/g) ?? []).length % 2 === 1;

/** Every slip that these lines allow, one at a time: a judge is as strong as the mistakes it has been shown. */
export function plant(file: string, source: string, [from, to]: readonly [number, number]): Planted[] {
  const lines = source.split('\n');
  return lines.slice(from - 1, to).flatMap((text, i) => (IDLE.test(text) ? [] : SLIPS.flatMap(([re, into]) => [...text.matchAll(re)].flatMap((m): Planted[] => {
    if (quoted(text, m.index)) return [];
    const now = text.slice(0, m.index) + (typeof into === 'string' ? into : into(m[0])) + text.slice(m.index + m[0].length);
    return [{ file, line: from + i, from: text.trim(), to: now.trim(), body: lines.with(from - 1 + i, now).join('\n') }];
  }))));
}

/** The middle one, or halfway between the two in the middle: with two rounds the better one must not speak for both. */
export const median = (xs: readonly number[]): number => {
  const s = [...xs].toSorted((a, b) => a - b), half = s.length >> 1;
  return ((s[half] ?? 0) + (s[s.length - 1 - half] ?? 0)) / 2;
};

export interface Result {
  readonly name: string;
  readonly right: number;
  readonly asked: number;
  readonly wrong: readonly Wrong[];
  /** Work for each case (instructions, or ms of processor time), and to start with nothing to do. */
  readonly each: number;
  readonly start: number;
  readonly peakMb: number | null;
  /** today's seconds over this one's, taking turns, one number a round. */
  readonly clock: readonly number[];
  /** The same of processor time, where the counter does not see everybody's work. null where it does: one run each is then enough. */
  readonly spent: readonly number[] | null;
  /** How long its server took to be ready, when it has one. The counter does not see a server's work: only the clock can judge it. */
  readonly readyMs: number | null;
}
export interface Judge {
  readonly planted: number;
  readonly seen: number;
  readonly missed: readonly Edit[];
  /** Planted mistakes that change nothing anybody can see, each with somebody's reason. */
  readonly excused: number;
  readonly cases: number;
  readonly hidden: number;
  readonly seed: number;
  readonly laws: number;
}
export interface Verdict { readonly winner: string | null; readonly why: string; readonly strong: boolean; readonly against: Readonly<Record<string, string>> }

const STRONG = 0.9;
const WORTH = 1.2;
/** Twice today's memory, and a little for a program that is small to begin with. */
const ROOM_MB = 64;

/** Rounds that a verdict takes when it rests on time and not on counted work. Measured 25 Dec 2026 with programs of 50 ms on a machine with
 *  six times the load it has processors for: one round in twenty of the same program against itself was 6% off in processor time and 2.3
 *  times off by the clock, so it is the middle round by the clock that takes this many. */
export const ENOUGH = 15;

/** The rounds that speak for this one, or null when its work was counted. */
const byClock = (r: Result): boolean => r.readyMs !== null || r.each <= 0;
const timed = (r: Result): readonly number[] | null => (byClock(r) ? r.clock : r.spent);
export const gain = (r: Result, today: Result): number => { const rounds = timed(r); return rounds ? median(rounds) : today.each / r.each; };
/** What the gain is a gain of: a server's work is out of sight, so nobody may call its speed less work. */
const unit = (r: Result): string => (byClock(r) ? 'times as fast by the clock' : 'times less work');

/** Why this one cannot win, or null: it is right everywhere, a fifth cheaper at least, faster by the clock, and not hungry. */
function against(r: Result, today: Result): string | null {
  if (r.asked === 0) return 'was asked nothing';
  if (r.right < r.asked) return `wrong ${r.asked - r.right} of ${r.asked} times`;
  const rounds = timed(r)?.length ?? ENOUGH;
  if (rounds < ENOUGH) return `too few rounds to tell: it is judged by time, and that takes ${ENOUGH} rounds, not ${rounds}`;
  if (gain(r, today) < WORTH) return `${gain(r, today).toFixed(2)} ${unit(r)}, and it takes ${WORTH}`;
  // The middle round, so that one round lost to a busy machine decides nothing.
  if (r.clock.length && median(r.clock) <= 1) return `no faster by the clock (${median(r.clock).toFixed(2)}x)`;
  const [mine, now] = [r.peakMb ?? 0, today.peakMb ?? Number.POSITIVE_INFINITY];
  return mine > 2 * now + ROOM_MB ? `needs ${mine.toFixed(0)} MB where today needs ${now.toFixed(0)}` : null;
}

/** Excuses are for a few: with more than a quarter excused, the cases are what is wrong. */
export const isStrong = (j: Judge): boolean => {
  const real = j.planted - j.excused;
  return real > 0 && j.excused * 4 <= j.planted && j.seen / real >= STRONG;
};

/** A weak judge names nobody, however good the numbers look. */
export function decide(judge: Judge, today: Result, rivals: readonly Result[]): Verdict {
  const strong = isStrong(judge), out = new Map(rivals.flatMap((r) => { const why = against(r, today); return why ? [[r.name, why] as const] : []; }));
  const told = { strong, against: Object.fromEntries(out) }, { seen, planted, excused } = judge;
  const weak = `the cases noticed ${seen} of ${planted} planted mistakes (${excused} excused); it takes ${STRONG * 100}%`;
  if (!strong) return { ...told, winner: null, why: weak };
  const best = rivals.filter((r) => !out.has(r.name)).toSorted((a, b) => gain(b, today) - gain(a, today))[0];
  if (!best) return { ...told, winner: null, why: 'nobody was right and clearly cheaper' };
  return { ...told, winner: best.name, why: `right all ${best.asked} times, ${gain(best, today).toFixed(1)} ${unit(best)}` };
}
