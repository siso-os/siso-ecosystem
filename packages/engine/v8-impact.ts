// Which tests to run for a change, from what each test ran last time. Node writes the record itself (NODE_V8_COVERAGE=<dir>); this reads it
// and turns it round: for every source file, the tests that loaded it. What the record does not know is never skipped:
//   - a changed file that no recorded test loaded (new, configuration, data, types only) goes to the caller's static answer;
//   - a changed test runs, and so does a test that has no record yet (`allTestFiles`);
//   - a program that a test started leaves a record without a test in it, which counts for every test of that folder. Give each test its own
//     folder and name it (`testFile`) for an exact answer.
// Not in the record: files a test reads without loading them. Keep such tests always on.
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { shouldRunDirectTests, type SemanticChange } from './dice-semhash.ts';

/** From, up to and without, in UTF-16 units of the source, as V8 counts them. */
export type Interval = readonly [start: number, end: number];
export interface TestCoverage {
  readonly testFile: string;
  /** Repository path to the parts that ran, for every file the test loaded except itself. */
  readonly sources: Readonly<Record<string, readonly Interval[]>>;
}
export interface ImpactIndex {
  readonly schema: 'siso.v8-impact/1';
  readonly tests: Readonly<Record<string, readonly string[]>>;
  readonly knownSourceFiles: readonly string[];
  readonly knownTestFiles: readonly string[];
}

const TEST = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const sorted = (all: Iterable<string>): string[] => [...new Set(all)].toSorted();

interface Range { readonly start: number; readonly end: number; readonly count: number }

/** The innermost range says whether a place ran. V8's ranges nest and never cross. */
function ran(ranges: readonly Range[]): Interval[] {
  const out: [number, number][] = [], open: Range[] = [];
  let at = 0;
  const upTo = (end: number): void => {
    const top = open.at(-1), last = out.at(-1);
    if (top && top.count > 0 && end > at) {
      if (last && last[1] === at) last[1] = end;
      else out.push([at, end]);
    }
    at = Math.max(at, end);
  };
  const close = (before: number): void => {
    for (let top = open.at(-1); top && top.end <= before; top = open.at(-1)) { upTo(top.end); open.pop(); }
  };
  for (const r of ranges.toSorted((a, b) => a.start - b.start || b.end - a.end)) { close(r.start); upTo(r.start); open.push(r); }
  close(Infinity);
  return out;
}

function union(all: readonly Interval[]): Interval[] {
  const out: [number, number][] = [];
  for (const [start, end] of all.toSorted((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  }
  return out;
}

function rangesOf(script: Record<string, unknown>, where: string): Range[] {
  const functions = script['functions'];
  if (!Array.isArray(functions)) throw new Error(`${where}: a script without functions is not V8 coverage`);
  return functions.flatMap((f: unknown) => {
    const ranges = isRecord(f) ? f['ranges'] : null;
    if (!Array.isArray(ranges)) throw new Error(`${where}: a function without ranges is not V8 coverage`);
    return ranges.map((r: unknown) => {
      const { startOffset: start, endOffset: end, count } = isRecord(r) ? r : {};
      if (typeof start !== 'number' || typeof end !== 'number' || typeof count !== 'number') throw new Error(`${where}: not a V8 range`);
      return { start, end, count };
    });
  });
}

/** A repository path with forward slashes, or null for Node's own modules, packages and files elsewhere. */
function inRepo(url: string, roots: readonly string[]): string | null {
  if (!url.startsWith('file:')) return null;
  const file = fileURLToPath(url);
  for (const root of roots) {
    const rel = relative(root, file);
    if (rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
      const parts = rel.split(sep);
      return parts.includes('node_modules') ? null : parts.join('/');
    }
  }
  return null;
}

type Loaded = Map<string, readonly Interval[]>;
function readReport(file: string, roots: readonly string[]): Loaded {
  const report = parseJson(readFileSync(file, 'utf8')), found: Loaded = new Map();
  if (!isRecord(report) || !Array.isArray(report['result'])) throw new Error(`${file} is not V8 coverage`);
  for (const script of report['result']) {
    if (!isRecord(script) || typeof script['url'] !== 'string') throw new Error(`${file}: a script without a url is not V8 coverage`);
    const path = inRepo(script['url'], roots);
    if (path === null) continue;
    const parts = ran(rangesOf(script, file));
    if (parts.length > 0) found.set(path, union([...found.get(path) ?? [], ...parts]));
  }
  return found;
}

export interface ParseOptions {
  /** The one test that ran with this folder: everything in it is that test's, the programs it started too. */
  readonly testFile?: string;
  readonly isTestFile?: (file: string) => boolean;
}

/** What each test in a coverage folder loaded and ran. A record that cannot be read throws: without it a test would be skipped unseen. */
export function parseV8CoverageDir(dir: string, repoRoot: string, options: ParseOptions = {}): TestCoverage[] {
  const root = resolve(repoRoot), roots = [...new Set([root, existsSync(root) ? realpathSync(root) : root])];
  const isTest = options.isTestFile ?? ((f: string) => TEST.test(f));
  const reports = readdirSync(dir).filter((f) => /^coverage-.*\.json$/.test(f)).toSorted().map((f) => readReport(join(dir, f), roots));
  const testsIn = (r: Loaded): string[] => [...r.keys()].filter(isTest);
  const all = options.testFile === undefined ? sorted(reports.flatMap(testsIn)) : [options.testFile];
  const byTest = new Map(all.map((t) => [t, new Map<string, readonly Interval[]>()]));
  for (const report of reports) {
    const own = testsIn(report);
    for (const test of options.testFile === undefined && own.length > 0 ? own : all) {
      const into = byTest.get(test);
      for (const [file, parts] of report) if (file !== test) into?.set(file, union([...into.get(file) ?? [], ...parts]));
    }
  }
  return [...byTest].map(([testFile, files]) => ({
    testFile, sources: Object.fromEntries([...files].toSorted(([a], [b]) => (a < b ? -1 : 1))),
  }));
}

function indexOf(edges: ReadonlyMap<string, readonly string[]>, knownTests: Iterable<string>): ImpactIndex {
  // A file that no test loads any more is not known: a change to it has to go to the static answer.
  const live = [...edges].filter(([, tests]) => tests.length > 0).toSorted(([a], [b]) => (a < b ? -1 : 1));
  return {
    schema: 'siso.v8-impact/1', tests: Object.fromEntries(live.map(([file, tests]) => [file, sorted(tests)])),
    knownSourceFiles: live.map(([file]) => file), knownTestFiles: sorted(knownTests),
  };
}

export function buildImpactIndex(perTestCoverage: readonly TestCoverage[]): ImpactIndex {
  const edges = new Map<string, string[]>();
  for (const { testFile, sources } of perTestCoverage) {
    for (const file of Object.keys(sources)) edges.set(file, [...edges.get(file) ?? [], testFile]);
  }
  return indexOf(edges, perTestCoverage.map((c) => c.testFile));
}

/** A test in `update` is known by its new record alone; the others keep theirs. */
export function mergeImpactIndex(prev: ImpactIndex, update: ImpactIndex): ImpactIndex {
  const again = new Set(update.knownTestFiles);
  const edges = new Map(Object.entries(prev.tests).map(([file, tests]) => [file, tests.filter((t) => !again.has(t))]));
  for (const [file, tests] of Object.entries(update.tests)) edges.set(file, [...edges.get(file) ?? [], ...tests]);
  return indexOf(edges, [...prev.knownTestFiles, ...update.knownTestFiles]);
}

export interface SelectOptions {
  /** What happened to a file (classifyChange). A recorded source where only comments moved selects nothing. */
  readonly changeOf?: (file: string) => SemanticChange;
  /** Every test there is now: one without a record runs whatever changed. */
  readonly allTestFiles?: readonly string[];
  readonly isTestFile?: (file: string) => boolean;
}
export interface Selection {
  readonly tests: readonly string[];
  /** Changed files the record does not know, answered by the static fallback. */
  readonly fallback: readonly string[];
  /** Changed files that need no test, because no token of them changed. */
  readonly cutOff: readonly string[];
}

export function selectImpactedTests(index: ImpactIndex, changedFiles: readonly string[],
  staticFallbackFn: (file: string) => readonly string[], options: SelectOptions = {}): Selection {
  const sources = new Set(index.knownSourceFiles), known = new Set(index.knownTestFiles);
  const isTest = options.isTestFile ?? ((f: string) => TEST.test(f));
  const tests = new Set((options.allTestFiles ?? []).filter((t) => !known.has(t))), fallback: string[] = [], cutOff: string[] = [];
  for (const file of new Set(changedFiles)) {
    const itself = known.has(file) || isTest(file);
    if (itself) tests.add(file);
    if (sources.has(file)) {
      if (options.changeOf && !shouldRunDirectTests(options.changeOf(file))) { if (!itself) cutOff.push(file); continue; }
      for (const t of index.tests[file] ?? []) tests.add(t);
    } else if (!known.has(file)) {
      fallback.push(file);
      for (const t of staticFallbackFn(file)) tests.add(t);
    }
  }
  return { tests: [...tests].toSorted(), fallback, cutOff };
}
