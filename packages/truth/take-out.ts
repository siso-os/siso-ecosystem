// take-out: a feature's check proves something only if it goes red with the feature gone. For every feature on a list, this
// empties the functions of each file the feature owns, one file at a time (a part); siso-ach-mutate then runs the feature's
// own check against each part. A check that stays green did not need that code, whatever its name says.
import ts from 'typescript';
import { ON_ASSERTION } from './lib/kill.ts';

/** `code` holds repo paths or globs; `fn` narrows the cut to the functions of that name, for a file that many features share. */
export interface Listed { readonly id: string; readonly title: string; readonly code: readonly string[]; readonly fn?: string; readonly verifier: string }
export interface Edit { readonly search: string; readonly replace: string }
export interface TakeOut extends Edit { readonly id: string; readonly invariant: string; readonly file: string; readonly test: string }
export interface Ran { readonly id: string; readonly status: string; readonly reason: string }

/** What a check did with the code gone. `only-starts`: it went red because the program no longer loads, so nothing says it missed the feature. */
export type PartAnswer = 'notices' | 'only-starts' | 'blind' | 'unjudged';
/** `spare`: the check notices, but no program that runs uses the code it noticed, so it says nothing about what people get. */
export type Answer = PartAnswer | 'spare' | 'no-check' | 'no-code';
export interface Part { readonly file: string; readonly answer: PartAnswer; readonly reason: string }
export interface Row { readonly id: string; readonly title: string; readonly answer: Answer; readonly parts: readonly Part[] }

const CODE = /\.[cm]?[jt]sx?$/;
const NOT_CODE = /\.d\.[cm]?ts$|\.(?:test|spec|bench|stories)\.[cm]?[jt]sx?$|(?:^|\/)(?:tests?|__tests__|fixtures?|node_modules)\//;
export const canEmpty = (path: string): boolean => CODE.test(path) && !NOT_CODE.test(path);

const GONE = "{ throw Object.assign(new Error('this feature was taken out'), { name: 'AssertionError', code: 'ERR_ASSERTION' }); }";

/** The name a reader would call it by: its own, or the variable, property or field that holds it. */
function nameOf(fn: ts.SignatureDeclaration, file: ts.SourceFile): string {
  const held = fn.parent, holds = ts.isVariableDeclaration(held) || ts.isPropertyAssignment(held) || ts.isPropertyDeclaration(held);
  return (fn.name ?? (holds ? held.name : undefined))?.getText(file) ?? '';
}

/** One edit that empties a file's outermost functions, or every function called `fn`. Null when there is none to empty. */
export function emptied(path: string, source: string, fn?: string): Edit | null {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const spans: (readonly [number, number])[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isFunctionLike(n) && 'body' in n && n.body !== undefined && (fn === undefined || nameOf(n, file) === fn)) {
      const body = n.body as ts.Node; spans.push([body.getStart(file), body.getEnd()]);
    } else ts.forEachChild(n, visit);
  };
  visit(file);
  const first = spans[0], last = spans.at(-1);
  if (first === undefined || last === undefined) return null;
  let start = first[0], end = last[1];
  // The runner wants a passage that is in the file exactly once: widen it until it is.
  while (source.indexOf(source.slice(start, end)) !== source.lastIndexOf(source.slice(start, end))) {
    start = Math.max(0, start - 1); end = Math.min(source.length, end + 1);
  }
  let replace = '', from = start;
  for (const [a, b] of spans) { replace += source.slice(from, a) + GONE; from = b; }
  replace += source.slice(from, end);
  return { search: source.slice(start, end), replace };
}

/** With no list to go by: a file and the test beside it (a.ts, a.test.ts) are a feature and its check. */
export function filePairs(paths: readonly string[]): Listed[] {
  const there = new Set(paths);
  return paths.filter(canEmpty).flatMap((file) => {
    const own = file.replace(CODE, (ext) => `.test${ext}`), beside = [own, own.replace(/x$/, '')].find((p) => there.has(p));
    return beside === undefined ? [] : [{ id: file, title: beside, code: [file], verifier: `node --test ${beside}` }];
  });
}

/** Every part of every feature that has a check. `files` turns a feature's paths and globs into the files that exist. */
export function planTakeOuts(features: readonly Listed[], files: (code: readonly string[]) => readonly string[], read: (path: string) => string): TakeOut[] {
  return features.filter((f) => f.verifier !== '').flatMap((f) => files(f.code).filter(canEmpty).flatMap((file, i) => {
    const edit = emptied(file, read(file), f.fn);
    return edit === null ? [] : [{ id: `${f.id}~${i}`, invariant: f.id, file, ...edit, test: f.verifier }];
  }));
}

const partAnswer = (r: Ran | undefined): PartAnswer => {
  if (r?.status === 'KILLED') return r.reason === ON_ASSERTION ? 'notices' : 'only-starts';
  return r?.status === 'SURVIVED' ? 'blind' : 'unjudged';
};
const BEST_FIRST: readonly PartAnswer[] = ['notices', 'only-starts', 'blind', 'unjudged'];

/** A feature gets the best answer of its parts; the parts say which files its check never missed. `runs` says whether a program
 *  that really runs uses a file; leave it out for a library, which has none. */
export function takeOutRows(features: readonly Listed[], plan: readonly TakeOut[], ran: readonly Ran[], runs: (file: string) => boolean = () => true): Row[] {
  const verdicts = new Map(ran.map((r) => [r.id, r]));
  return features.map(({ id, title, verifier }) => {
    const parts = plan.filter((p) => p.invariant === id).map((p): Part => {
      const verdict = verdicts.get(p.id);
      return { file: p.file, answer: partAnswer(verdict), reason: verdict?.reason ?? 'the runner gave no verdict' };
    });
    const best = BEST_FIRST.find((a) => parts.some((p) => p.answer === a));
    const spare = best === 'notices' && !parts.some((p) => p.answer === 'notices' && runs(p.file));
    return { id, title, answer: verifier === '' ? 'no-check' : spare ? 'spare' : best ?? 'no-code', parts };
  });
}
