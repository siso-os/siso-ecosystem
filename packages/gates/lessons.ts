// Lessons as data. A mistake one repo paid for becomes one file in `lessons/`, and the next release looks for it in every repo that runs the
// shared check. There is no code to write, so a client's repo can hand one in by itself (packages/scar-promote). Each file carries its proof:
// code that has the mistake and correct code like it, both run by lessons.test.ts. A lesson starts at `warn` and graduates to `block` only
// with recorded zero-false-positive corpus verification evidence (`graduation`).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok, type Parsed } from '../contract/index.ts';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { lexJs } from '../scan/scan.api.ts';

export type LessonEnforcement = 'warn' | 'block';

export interface LessonGraduation {
  /** ISO calendar date (YYYY-MM-DD) when the corpus check verified zero false positives. */
  readonly verifiedAt: string;
  /** Number of non-test source files scanned during verification (>= MIN_GRADUATION_FILES). */
  readonly filesScanned: number;
  /** Number of distinct repositories scanned (>= 1). */
  readonly reposScanned: number;
  /** Verified false positives across the corpus scan; MUST be 0 to graduate to `block`. */
  readonly falsePositives: number;
  /** Verified true positives caught during the corpus scan (>= 0). */
  readonly truePositives: number;
}

export interface LessonText {
  /** Code as it is written. `$NAME` is one expression, `$$$` any amount of code, both with their brackets closed. Any of them is a hit. */
  readonly patterns: readonly string[];
  /** When given, one of these has to be inside the hit, at any depth. */
  readonly needs: readonly string[];
  /** Found inside the hit, at any depth, one of these makes it correct. */
  readonly unless: readonly string[];
  readonly message: string; readonly fix: string;
  readonly bad: readonly string[]; readonly good: readonly string[];
  readonly enforcement?: LessonEnforcement;
  readonly graduation?: LessonGraduation;
}
export interface Lesson extends LessonText {
  readonly id: string;
  readonly enforcement: LessonEnforcement;
}
export interface LessonHit { readonly from: number; readonly to: number }

export const MIN_GRADUATION_FILES = 500;

interface Token { readonly text: string; readonly from: number; readonly to: number }
/** `close[i]` is the place of the bracket that closes the one at `i`, or -1. */
interface Tokens { readonly list: readonly Token[]; readonly close: readonly number[] }

const ONE = /^\$[A-Z][A-Z0-9_]*$/, MANY = /^\$\$\$[A-Z0-9_]*$/, NAME = /^[A-Za-z_$][\w$]*$/;
const PIECE = /[\w$]+|=>|\.{3}|[!=]==?|&&|\|\||\?\?|\?\.|[<>]=|\+\+|--|[+-]=|\S/g;
const CLOSES: Readonly<Record<string, string>> = { ')': '(', ']': '[', '}': '{' };
/** One expression does not run on into the next statement, also where nobody writes semicolons. */
const ENDS_ONE = new Set([',', ';', 'const', 'let', 'var', 'return', 'if', 'for', 'while', 'throw']);
const ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+){1,7}$/;
const FIELDS = new Set(['patterns', 'needs', 'unless', 'message', 'fix', 'bad', 'good', 'enforcement', 'graduation']);
const GRAD_FIELDS = new Set(['verifiedAt', 'filesScanned', 'reposScanned', 'falsePositives', 'truePositives']);
const MOST = { patterns: 6, needs: 12, unless: 12, bad: 8, good: 8 } as const;

/** Comments, spaces, a last comma and the kind of quote make no difference. */
function tokens(text: string, jsx = false): Tokens {
  const { code } = lexJs(text, jsx), list: Token[] = [], close: number[] = [], open: number[] = [];
  let at = 0;
  for (const m of code.matchAll(PIECE)) {
    if (m.index < at) continue; // the closing quote of a string that was taken whole
    const c = m[0], quoted = c === '"' || c === "'" ? code.indexOf(c, m.index + 1) : -1;
    at = quoted < 0 ? m.index + c.length : quoted + 1;
    const from = CLOSES[c];
    if (from !== undefined && list.at(-1)?.text === ',') { list.pop(); close.pop(); }
    if (from !== undefined) {
      const last = open.at(-1);
      if (last !== undefined && list[last]?.text === from) { close[last] = list.length; open.pop(); }
    }
    if ('([{'.includes(c)) open.push(list.length);
    list.push({ text: quoted < 0 ? c : `'${text.slice(m.index + 1, quoted)}'`, from: m.index, to: at });
    close.push(-1);
  }
  return { list, close };
}

/** Where the pattern ends when it starts at `start`, or -1. A place that failed once is not tried again, so no pattern can take for ever. */
function endOf(pattern: readonly Token[], code: Tokens, start: number, stop: number, failed: Set<number>): number {
  const from = (p: number, i: number): number => {
    const wanted = pattern[p]?.text;
    if (wanted === undefined) return i;
    const key = p * (code.list.length + 1) + i;
    if (failed.has(key)) return -1;
    const many = MANY.test(wanted);
    let end = -1;
    if (many || ONE.test(wanted)) {
      if (many) end = from(p + 1, i);
      for (let at = i; end < 0 && at < stop;) {
        const text = code.list[at]?.text ?? '', closing = code.close[at] ?? -1;
        if (CLOSES[text] !== undefined || (!many && ENDS_ONE.has(text))) break;
        at = closing >= 0 ? closing + 1 : at + 1;
        end = from(p + 1, at);
      }
    } else if (i < stop && code.list[i]?.text === wanted) end = from(p + 1, i + 1);
    if (end < 0) failed.add(key);
    return end;
  };
  return from(0, start);
}

const asPattern = (text: string): readonly Token[] => {
  const { list } = tokens(text);
  return list.at(-1)?.text === ';' ? list.slice(0, -1) : list;
};
/** `fetch(...)` is not `cache.fetch(...)`, and not `function fetch(...)` either. */
const ownWord = (first: string, before: string | undefined): boolean => !NAME.test(first) || !['.', '?.', 'function'].includes(before ?? '');
const wordOf = (pattern: string): string => asPattern(pattern).find((t) => NAME.test(t.text) && !t.text.startsWith('$'))?.text ?? '';

function places(pattern: string, code: Tokens, start = 0, stop = code.list.length): { readonly at: number; readonly end: number }[] {
  const wanted = asPattern(pattern), first = wanted[0]?.text ?? '', failed = new Set<number>(), found = [];
  for (let at = start; at < stop; at++) {
    if (code.list[at]?.text !== first || !ownWord(first, code.list[at - 1]?.text)) continue;
    const end = endOf(wanted, code, at, stop, failed);
    if (end > at) found.push({ at, end });
  }
  return found;
}

/** Every place in `text` that has the mistake. */
export function findLesson(lesson: LessonText, text: string, jsx = false): LessonHit[] {
  const asked = lesson.patterns.filter((p) => text.includes(wordOf(p)));
  if (asked.length === 0) return [];
  const code = tokens(text, jsx), hits = new Map<number, LessonHit>();
  for (const { at, end } of asked.flatMap((p) => places(p, code))) {
    const inside = (one: string): boolean => places(one, code, at, end).length > 0;
    if ((lesson.needs.length > 0 && !lesson.needs.some(inside)) || lesson.unless.some(inside)) continue;
    const from = code.list[at]?.from ?? 0;
    hits.set(from, { from, to: (code.list[end - 1]?.to ?? from + 1) - 1 });
  }
  return [...hits.values()];
}

const line = (v: unknown): string => (typeof v === 'string' && v.trim() !== '' && v.length <= 300 && !/[\r\n]/.test(v) ? v.trim() : '');
function lines(v: unknown, most: number): readonly string[] | null {
  if (!Array.isArray(v) || v.length > most) return null;
  const all = v.filter((one: unknown): one is string => typeof one === 'string' && one.trim() !== '' && one.length <= 1_500);
  return all.length === v.length ? all : null;
}

function patternProblem(pattern: string): string | null {
  const list = asPattern(pattern).map((t) => t.text), fixed = list.filter((t) => !ONE.test(t) && !MANY.test(t));
  const names = list.filter((t) => ONE.test(t));
  if (list.some((t) => t.startsWith('$') && t.length > 1 && !ONE.test(t) && !MANY.test(t))) return 'a hole is `$NAME` in capitals, or `$$$`';
  if (ONE.test(list[0] ?? '$A') || MANY.test(list[0] ?? '')) return 'it must start with a word or a sign that is written in the code';
  if (MANY.test(list.at(-1) ?? '')) return 'it must not end in `$$$`: nothing says where the mistake stops';
  if (new Set(names).size < names.length) return 'a name stands for one place: the same name twice is not compared';
  return fixed.length >= 4 && fixed.some((t) => NAME.test(t)) ? null : 'it names too little of the code, so it would be found everywhere';
}

function nonNegInt(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

function validIsoDate(v: unknown): string | null {
  if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(v)) return null;
  const ms = Date.parse(v);
  return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(v) ? v : null;
}

/** Validate graduation evidence fail-closed. */
export function parseGraduation(raw: unknown): Parsed<LessonGraduation> {
  if (!isRecord(raw)) return err('graduation must be an object with verifiedAt, filesScanned, reposScanned, falsePositives and truePositives');
  const odd = Object.keys(raw).find((k) => !GRAD_FIELDS.has(k));
  if (odd !== undefined) return err(`graduation.${odd} is not a recognized field`);
  const verifiedAt = validIsoDate(raw['verifiedAt']);
  if (verifiedAt === null) return err('graduation.verifiedAt must be a valid YYYY-MM-DD calendar date');
  const filesScanned = nonNegInt(raw['filesScanned']);
  const reposScanned = nonNegInt(raw['reposScanned']);
  const falsePositives = nonNegInt(raw['falsePositives']);
  const truePositives = nonNegInt(raw['truePositives']);
  if (filesScanned === null || reposScanned === null || falsePositives === null || truePositives === null) {
    return err('graduation counts (filesScanned, reposScanned, falsePositives, truePositives) must be non-negative integers');
  }
  return ok({ verifiedAt, filesScanned, reposScanned, falsePositives, truePositives });
}

/** Reason graduation to `block` is refused, or null when proven zero-FP on enough files. */
export function checkGraduationReady(graduation: LessonGraduation): string | null {
  if (graduation.falsePositives > 0) {
    return `cannot graduate to block with ${graduation.falsePositives} false positive(s): must be 0`;
  }
  if (graduation.filesScanned < MIN_GRADUATION_FILES) {
    return `cannot graduate to block after scanning only ${graduation.filesScanned} files (minimum ${MIN_GRADUATION_FILES})`;
  }
  if (graduation.reposScanned < 1) {
    return 'cannot graduate to block without scanning at least 1 repository';
  }
  return null;
}

/** A lesson from a file or from a client's row, with its proof run. The error says what to mend. */
export function parseLesson(id: string, raw: unknown): Parsed<Lesson> {
  if (!ID.test(id)) return err('the class must be two or more words, kebab-case');
  if (!isRecord(raw)) return err('a lesson is an object with patterns, message, fix, bad and good');
  const odd = Object.keys(raw).find((k) => !FIELDS.has(k));
  if (odd !== undefined) return err(`${odd} is no field of a lesson`);
  const rawEnforcement = raw['enforcement'];
  if (rawEnforcement !== undefined && rawEnforcement !== 'warn' && rawEnforcement !== 'block') {
    return err('enforcement must be `warn` or `block`');
  }
  const enforcement: LessonEnforcement = rawEnforcement ?? 'warn';
  let graduation: LessonGraduation | undefined;
  if (raw['graduation'] !== undefined) {
    const parsedGrad = parseGraduation(raw['graduation']);
    if (!parsedGrad.ok) return err(parsedGrad.error);
    graduation = parsedGrad.value;
  }
  if (enforcement === 'block') {
    if (graduation === undefined) return err('enforcement `block` requires graduation proof with 0 false positives');
    const notReady = checkGraduationReady(graduation);
    if (notReady !== null) return err(notReady);
  }
  const patterns = lines(raw['patterns'], MOST.patterns), needs = lines(raw['needs'] ?? [], MOST.needs), unless = lines(raw['unless'] ?? [], MOST.unless);
  const bad = lines(raw['bad'], MOST.bad), good = lines(raw['good'], MOST.good), message = line(raw['message']), fix = line(raw['fix']);
  if (!patterns?.length || needs === null || unless === null) {
    return err(`patterns is a list of 1 to ${MOST.patterns} pieces of code; needs and unless hold at most ${MOST.unless}`);
  }
  if (message === '' || fix === '') return err('message and fix are one line each, of at most 300 characters');
  if (bad === null || good === null || bad.length < 2 || good.length < 2) return err('bad and good need two examples each, at most 8');
  for (const p of patterns) { const no = patternProblem(p); if (no !== null) return err(`the pattern \`${p}\`: ${no}`); }
  const lesson: Lesson = {
    id, patterns, needs, unless, message, fix, bad, good, enforcement,
    ...(graduation === undefined ? {} : { graduation }),
  };
  const missed = bad.findIndex((one) => findLesson(lesson, one).length === 0), blamed = good.findIndex((one) => findLesson(lesson, one).length > 0);
  if (missed >= 0) return err(`it does not see its own mistake: bad example ${missed + 1}`);
  if (blamed >= 0) return err(`it blames correct code: good example ${blamed + 1}`);
  const idle = patterns.find((p) => !bad.some((one) => findLesson({ ...lesson, patterns: [p] }, one).length > 0));
  if (idle !== undefined) return err(`no bad example needs the pattern \`${idle}\``);
  const unused = unless.find((u) => !good.some((one) => findLesson({ ...lesson, unless: unless.filter((o) => o !== u) }, one).length > 0));
  if (unused !== undefined) return err(`no good example needs the exception \`${unused}\``);
  const freed = needs.length === 0 || good.some((one) => findLesson({ ...lesson, needs: [] }, one).length > 0);
  if (!freed) return err('no good example shows why it has `needs`');
  const near = patterns.map(wordOf);
  return good.some((g) => near.some((word) => g.includes(word))) ? ok(lesson) : err('no good example is like the mistake, so they prove nothing');
}

const LESSONS = join(import.meta.dirname, 'lessons');
/** Every lesson that ships. One that cannot be read stops the check: a lesson that is silently gone would read as a clean repo. */
export function readLessons(dir = LESSONS): readonly Lesson[] {
  return readdirSync(dir).filter((f) => f.endsWith('.json')).toSorted().map((f) => {
    const one = parseLesson(f.slice(0, -'.json'.length), parseJson(readFileSync(join(dir, f), 'utf8')));
    if (!one.ok) throw new Error(`lessons/${f}: ${one.error}`);
    return one.value;
  });
}
