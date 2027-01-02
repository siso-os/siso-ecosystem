// Which of a UI suite's own test files a change can reach, and which parts of a partitioned suite can sit out a check before
// merge (main still runs every part after it). Import graphs miss what UI tests really use: a test also reads a page, a
// style or a fixture by its path. So every quoted string that names a file or a folder counts as a use of it, as does a
// template that builds a name (`../styles/${sheet}`: all of that folder), an `@/` alias and a workspace package's exports.
// A test-side file (a test, a test helper, a tool) that lists folders (readdir, glob, ls-files) may read anything, so it
// runs whatever changed. A change that touches the harness, lockfiles or compiler settings reaches every test: null.
// Generalized from a client screens suite split into 12 parts, where it was checked against every file each test opened.
import { posix } from 'node:path';
import { isRecord, parseJson } from '../contract/contract.api.ts';

const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
const CODE = /\.(?:[cm]?[jt]sx?|css)$/;
const QUOTED = /'([^'\n\\]{2,200})'|"([^"\n\\]{2,200})"|`([^`\n\\$]{2,200})`/g;
/** A name built as it runs, `../styles/${sheet}`: all of the folder it starts in. */
const MADE_UP = /`((?:\.{1,2}\/|@\/)[^`$\s]*\/)?[^`$\s]*\$\{/g;
const ENDS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '/index.ts', '/index.tsx', '/index.js'];
const TEST_SIDE = /(?:\.test\.|\.test-util\.|\/(?:testing|tests?|tools|scripts)\/)/;
const LISTS = /(?<!import\.meta\.)\b(?:(?:readdir|opendir|glob)(?:Sync)?\(|ls-files\b)/;
/** Marks a test-side file that lists folders: it uses the whole suite. */
const ALL = '*';

export interface SurfaceConfig {
  /** The folder the suite lives in, with its trailing slash; '' for the repo root. */
  readonly root: string;
  /** A change to a path this matches reaches every test (the harness, installs, compiler settings): the answer is null. */
  readonly everywhere: RegExp;
  readonly testFile?: RegExp;
  /** Tests, test helpers and tools: only these may list folders, and a string in a page is an address, not a file. */
  readonly testSide?: RegExp;
  /** The folder `@/x` resolves under for a file, or null where it has no alias. */
  readonly alias?: (from: string) => string | null;
  /** Workspace packages by import name: `{ '@acme/ui': 'web/packages/ui' }`. Their package.json `exports` are read too. */
  readonly packages?: Readonly<Record<string, string>>;
}

/** Who names what, from every test of the suite on. */
export interface SurfaceUses {
  readonly files: ReadonlySet<string>;
  readonly tests: readonly string[];
  readonly usedBy: ReadonlyMap<string, ReadonlySet<string>>;
}

type Doors = ReadonlyMap<string, Readonly<Record<string, string>>>;

function doorsOf(cfg: SurfaceConfig, files: ReadonlySet<string>, read: (path: string) => string): Doors {
  return new Map(Object.entries(cfg.packages ?? {}).map(([name, folder]) => {
    const at = `${folder}/package.json`;
    let said: unknown = null;
    if (files.has(at)) {
      try { said = parseJson(read(at)); } catch { said = null; } // an unreadable package.json has no doors: its files still resolve by path
    }
    const exp = isRecord(said) ? said['exports'] : null;
    return [name, Object.fromEntries(Object.entries(isRecord(exp) ? exp : {}).filter((e): e is [string, string] => typeof e[1] === 'string'))];
  }));
}

/** The nearest folder above `from` with its own package.json: where a test's bare paths start. */
function appOf(from: string, files: ReadonlySet<string>, root: string): string | undefined {
  for (let d = posix.dirname(from); d !== '.' && `${d}/`.startsWith(root); d = posix.dirname(d)) if (files.has(`${d}/package.json`)) return d;
  return undefined;
}

function packageTries(cfg: SurfaceConfig, said: string, doors: Doors): string[] | null {
  const name = Object.keys(cfg.packages ?? {}).filter((p) => said === p || said.startsWith(`${p}/`)).toSorted((a, b) => b.length - a.length)[0];
  if (name === undefined) return null;
  const folder = cfg.packages?.[name] ?? '', sub = said === name ? undefined : said.slice(name.length + 1);
  const door = doors.get(name)?.[sub === undefined ? '.' : `./${sub}`];
  return [...(door === undefined ? [] : [door]), sub ?? 'index', `src/${sub ?? 'index'}`].map((at) => posix.join(folder, at));
}

/** What the file's quoted strings name: files, and folders with a `/` at their end. */
function namedIn(cfg: SurfaceConfig, from: string, text: string, files: ReadonlySet<string>, folders: ReadonlySet<string>, doors: Doors): Set<string> {
  const here = posix.dirname(from), out = new Set<string>();
  const reads = (cfg.testSide ?? TEST_SIDE).test(from), app = reads ? appOf(from, files, cfg.root) : undefined;
  const top = cfg.root === '' ? '.' : cfg.root.slice(0, -1);
  const bases = reads ? [here, ...(app === undefined ? [] : [app, `${app}/src`]), top, '.'] : [];
  for (const m of [...text.matchAll(QUOTED), ...text.matchAll(MADE_UP)]) {
    const said = (m[1] ?? m[2] ?? m[3] ?? '').replace(/\?[\w&=]*$|\/$/, '');
    if (!/[./]/.test(said) || /[\s<>{}()|]/.test(said)) continue;
    const alias = said.startsWith('@/') ? cfg.alias?.(from) ?? null : null;
    const tries = alias !== null ? [posix.join(alias, said.slice(2))]
      : packageTries(cfg, said, doors)
        ?? (said.startsWith('.')
          ? [posix.join(here, said), ...(reads && /\w/.test(said) ? [posix.join(here, '..', said)] : [])]
          : bases.map((b) => posix.join(b, said)));
    for (const t of tries) {
      const path = posix.normalize(t), end = /\w/.test(said) ? ENDS.find((e) => files.has(path + e)) : undefined;
      // `./page.js` is written for the page.ts or page.tsx beside it.
      const source = /\.jsx?$/.test(path) ? ['.ts', '.tsx'].map((e) => path.replace(/\.jsx?$/, e)).find((f) => files.has(f)) : undefined;
      if (end !== undefined) out.add(path + end);
      else if (source !== undefined) out.add(source);
      else if (reads && folders.has(path)) out.add(`${path}/`);
    }
  }
  if (reads && LISTS.test(text)) out.add(ALL);
  return out;
}

/** Walks every test of the suite and what it names, transitively. `files` are repo-relative posix paths. */
export function surfaceUses(cfg: SurfaceConfig, files: ReadonlySet<string>, read: (path: string) => string): SurfaceUses {
  const folders = new Set<string>();
  for (const f of files) for (let d = posix.dirname(f); d !== '.' && !folders.has(d); d = posix.dirname(d)) folders.add(d);
  const testFile = cfg.testFile ?? TEST_FILE;
  const tests = [...files].filter((f) => f.startsWith(cfg.root) && testFile.test(f)).toSorted();
  const usedBy = new Map<string, Set<string>>(), seen = new Set(tests), todo = [...tests], doors = doorsOf(cfg, files, read);
  for (let f = todo.pop(); f !== undefined; f = todo.pop()) {
    if (!CODE.test(f)) continue;
    for (const to of namedIn(cfg, f, read(f), files, folders, doors)) {
      const by = usedBy.get(to) ?? new Set<string>();
      usedBy.set(to, by.add(f));
      if (seen.has(to)) continue;
      seen.add(to);
      // Of a folder all its files are used, and what those use in turn.
      if (!to.endsWith('/')) { if (to !== ALL) todo.push(to); }
      else for (const one of files) if (one.startsWith(to) && !seen.has(one)) { seen.add(one); todo.push(one); }
    }
  }
  return { files, tests, usedBy };
}

/** The suite's test files `changed` can reach, sorted; null where nobody can tell, and every one runs. */
export function surfaceTestsFor(cfg: SurfaceConfig, u: SurfaceUses, changed: readonly string[]): string[] | null {
  if (changed.some((f) => cfg.everywhere.test(f) || (f.startsWith(cfg.root) && !u.files.has(f)))) return null;
  const testSide = cfg.testSide ?? TEST_SIDE;
  // Among pages a change goes by folder too: who builds from a folder has its pages. Among tests and tools it goes only to who
  // names them: a script beside the pages that lists every folder would otherwise make each change one of the whole suite.
  const reached = new Set(changed), pages = [...changed], tools = [...(u.usedBy.get(ALL) ?? [])];
  for (let f = pages.pop(); f !== undefined; f = pages.pop()) {
    const names = [f];
    for (let d = posix.dirname(f); d !== '.'; d = posix.dirname(d)) names.push(`${d}/`);
    for (const by of names.flatMap((n) => [...(u.usedBy.get(n) ?? [])])) {
      if (reached.has(by)) continue;
      reached.add(by);
      (testSide.test(by) ? tools : pages).push(by);
    }
  }
  const run = new Set(tools);
  for (let f = tools.pop(); f !== undefined; f = tools.pop()) for (const by of u.usedBy.get(f) ?? []) if (!run.has(by)) { run.add(by); tools.push(by); }
  return u.tests.filter((t) => run.has(t) || reached.has(t));
}

/** A suite split into named parts, each run by one runner test; every test file belongs to exactly one part. */
export interface Partition<P extends string> {
  readonly parts: readonly P[];
  partOf(test: string): P;
}

/** The first rule that matches names a test's part, and `fallback` takes what none names. Misconfiguration throws. */
export function definePartition<P extends string>(parts: readonly P[], rules: readonly (readonly [P, (test: string) => boolean])[], fallback: P): Partition<P> {
  if (new Set(parts).size !== parts.length) throw new Error('definePartition: a part is named twice');
  const unknown = [fallback, ...rules.map(([p]) => p)].find((p) => !parts.includes(p));
  if (unknown !== undefined) throw new Error(`definePartition: ${unknown} is not one of the parts`);
  return { parts, partOf: (test) => rules.find(([, match]) => match(test))?.[0] ?? fallback };
}

/** A pre-merge run cut to the parts the change reaches: `tests` still run, `idle` runner tests wait for main. Null where no
 *  runner was selected or the reach is unknown (everything runs). A runner file that itself changed always runs. */
export function shortParts<P extends string>(o: {
  readonly selected: readonly string[];
  readonly runnerOf: (part: P) => string;
  readonly partition: Partition<P>;
  readonly reached: readonly string[] | null;
  readonly changed: readonly string[];
}): { readonly tests: readonly string[]; readonly idle: readonly string[]; readonly parts: readonly P[] } | null {
  const runners = new Map(o.partition.parts.map((p) => [o.runnerOf(p), p]));
  if (o.reached === null || !o.selected.some((t) => runners.has(t))) return null;
  const parts = new Set(o.reached.map((t) => o.partition.partOf(t)));
  const idle = (t: string): boolean => { const p = runners.get(t); return p !== undefined && !parts.has(p) && !o.changed.includes(t); };
  return { tests: o.selected.filter((t) => !idle(t)), idle: o.selected.filter(idle), parts: o.partition.parts.filter((p) => parts.has(p)) };
}

/** Parts holding fewer tests than their recorded floor: a rule that stopped matching makes a part run nothing and stay green. */
export function partsBelowFloor<P extends string>(partition: Partition<P>, tests: readonly string[], floor: Readonly<Record<P, number>>): string[] {
  const counts = new Map<P, number>(partition.parts.map((p) => [p, 0]));
  for (const t of tests) { const p = partition.partOf(t); counts.set(p, (counts.get(p) ?? 0) + 1); }
  return partition.parts.filter((p) => (counts.get(p) ?? 0) < floor[p]).map((p) => `${p}: ${String(counts.get(p) ?? 0)} tests, floor ${String(floor[p])}`);
}

/** Tests that open a real browser must be registered (they need their own runner and process). Returns the unregistered ones
 *  and registered names that are no test any more. */
export function browserRegistration(tests: readonly string[], read: (path: string) => string, registered: ReadonlySet<string>,
  opens = /(?:from\s*|import\(\s*)['"](?:puppeteer|playwright)(?:-core)?['"]/,
): { readonly unregistered: readonly string[]; readonly stale: readonly string[] } {
  const all = new Set(tests);
  return {
    unregistered: tests.filter((f) => !registered.has(f) && opens.test(read(f))),
    stale: [...registered].filter((f) => !all.has(f)).toSorted(),
  };
}

/** The suite files to run now: all of them, or only those a pre-merge selection named, one repo-relative path a line. A name
 *  written another way would match no file and the part would run nothing and be green, so it throws. */
export function askedTests(files: readonly string[], list: string | undefined, testFile: RegExp = TEST_FILE): string[] {
  if (list === undefined || list.trim() === '') return [...files];
  const named = new Set(list.split('\n').map((l) => l.trim()).filter((l) => l !== ''));
  const strange = [...named].filter((f) => f.startsWith('/') || f.startsWith('.') || /\s/.test(f) || !testFile.test(f));
  if (strange.length > 0) throw new Error(`askedTests: name each test by its repo-relative path, such as web/app/x.test.ts: ${strange.join(', ')}`);
  return files.filter((f) => named.has(f));
}
