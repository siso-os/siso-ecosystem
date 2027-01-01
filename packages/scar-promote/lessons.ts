// lessonFromScar: a client's row that brings its own rule becomes a lesson of the shared check, without anybody typing. The repo it goes to is
// public, so this is a wall: the examples must be written anew, and a text that holds the row's own words or code is refused, not cleaned.
// graduateLesson: escalates a proven zero-false-positive lesson from `warn` to `block` once corpus verification meets the bar.
import { err, ok, type Parsed } from '../contract/index.ts';
import { isRecord } from '../contract/contract.api.ts';
import {
  findLesson, knownMistakes, parseLesson,
  type Lesson, type LessonGraduation, type LessonHit,
} from '../gates/index.ts';
import { checkOssFence } from './fence.ts';

export interface LessonFile { readonly id: string; readonly path: string; readonly text: string }
export interface CorpusHit { readonly file: string; readonly from: number; readonly to: number }
export interface CorpusEvaluation { readonly filesScanned: number; readonly hits: readonly CorpusHit[] }

const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const SKIP_CORPUS = /(?:^|\/)(?:tests?|__tests__|fixtures|test-support|vendor|dist|node_modules|\.out|scratch)\/|\.(?:test|spec|fixture)\.[^/]+$|\.min\.js$/;
const BUNDLED_LINE = /[^\n]{2000}/;

/** This much of the row's own text, spaces not counted, is a copy and no accident. */
const COPIED = 30;
const packed = (s: string): string => s.toLowerCase().replaceAll(/[\s'"`\\]+/g, '');
const words = (v: unknown): readonly string[] =>
  typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(words) : isRecord(v) ? Object.values(v).flatMap(words) : [];

/** Which field of the row can be read back in `text`, or null. */
export function copiedField(scar: Readonly<Record<string, unknown>>, text: string): string | null {
  const said = packed(text);
  for (const [field, value] of Object.entries(scar)) {
    if (field === 'universalRule' || field === 'universalClass') continue;
    for (const one of words(value).map(packed)) {
      if (field === 'id' && one !== '' && said.includes(one)) return field;
      for (let i = 0; i + COPIED <= one.length; i++) if (said.includes(one.slice(i, i + COPIED))) return field;
    }
  }
  return null;
}

function serializeLesson(lesson: Lesson): string {
  const { patterns, needs, unless, message, fix, bad, good, enforcement, graduation } = lesson;
  return `${JSON.stringify({
    patterns, needs, unless, message, fix, bad, good,
    ...(enforcement === 'block' ? { enforcement } : {}),
    ...(graduation === undefined ? {} : { graduation }),
  }, null, 2)}\n`;
}

/** The file the row asks for, with its proof run, or why there is none. The reason never holds the row's text. */
export function lessonFromScar(scar: Readonly<Record<string, unknown>>, denyTerms: readonly string[]): Parsed<LessonFile> {
  if (denyTerms.every((t) => t.trim() === '')) return err('the fence needs a deny list: without one a client name would pass');
  const id = typeof scar['universalClass'] === 'string' ? scar['universalClass'] : '', made = parseLesson(id, scar['universalRule']);
  if (!made.ok) return err(made.error);
  if (made.value.enforcement === 'block') {
    return err('a newly promoted lesson must start at warn before graduating to block with zero-FP corpus evidence');
  }
  const { patterns, needs, unless, message, fix, bad, good } = made.value, path = `${id}.json`;
  const text = serializeLesson(made.value);
  const leaks = checkOssFence([{ path, text }], denyTerms);
  if (leaks.length > 0) return err(`the fence refused it: ${leaks.map((l) => `${l.rule}, ${l.hint}`).join('; ')}`);
  const copied = copiedField(scar, `${id} ${[...patterns, ...needs, ...unless, message, fix, ...bad, ...good].join('\n')}`);
  if (copied !== null) return err(`it repeats the row's own \`${copied}\`: write the rule and its examples anew, as another app would have them`);
  const seen = bad.map((one) => knownMistakes('src/a.ts', one).map((m) => m.rule));
  const already = seen[0]?.find((rule) => seen.every((rules) => rules.includes(rule)));
  return already === undefined ? ok({ id, path, text }) : err(`${already} finds every one of its bad examples already`);
}

/** Pure: scan a corpus of repo files (path -> source) with a lesson, skipping tests, fixtures and bundled files. */
export function evaluateLessonCorpus(lesson: Lesson, files: ReadonlyMap<string, string>): CorpusEvaluation {
  let filesScanned = 0;
  const hits: CorpusHit[] = [];
  for (const [file, source] of files) {
    if (!CODE_FILE.test(file) || SKIP_CORPUS.test(file) || BUNDLED_LINE.test(source)) continue;
    filesScanned++;
    const found: readonly LessonHit[] = findLesson(lesson, source, file.endsWith('x'));
    for (const h of found) hits.push({ file, from: h.from, to: h.to });
  }
  return { filesScanned, hits };
}

/** Pure: graduate a lesson from `warn` to `block` only when verified zero-FP graduation evidence passes fail-closed checks. */
export function graduateLesson(lesson: Lesson, graduation: LessonGraduation): Parsed<LessonFile> {
  const { id, patterns, needs, unless, message, fix, bad, good } = lesson;
  const checked = parseLesson(id, { patterns, needs, unless, message, fix, bad, good, enforcement: 'block', graduation });
  if (!checked.ok) return err(checked.error);
  return ok({ id, path: `${id}.json`, text: serializeLesson(checked.value) });
}
