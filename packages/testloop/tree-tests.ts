// Tests whose answer rests on folders they read and do not import: one that walks packages/ is reached by every change there, and nothing
// in its imports says so. tree-tests.json names those folders for each, from a trace of what it really opened; no line of it is by hand.
//   'bin/*'  the files right in bin        'bin/**'  and in all folders below        '**'  the whole tree        'bin/x.ts'  that file

/** A test that opens this many files of a folder it does not import has gone through a list of them, such as `git ls-files`. */
const MANY = 5;
export type FoldersRead = Readonly<Record<string, readonly string[]>>;
export interface Seen { readonly path: string; readonly kind: string }

const folderOf = (file: string): string => (file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '.');
const within = (folder: string, top: string): boolean => top === '.' || folder === top || folder.startsWith(`${top}/`);

/** Every folder of the tracked files, the root as '.'. */
export function foldersOf(files: readonly string[]): string[] {
  const out = new Set(['.']);
  for (const f of files) for (let d = folderOf(f); d !== '.'; d = folderOf(d)) out.add(d);
  return [...out].toSorted();
}

/** The folders among `seen`, in the fewest patterns. `own`: what the test imports. `files`: the tracked ones; a folder without any is none. */
export function foldersRead(seen: readonly Seen[], own: ReadonlySet<string>, files: readonly string[]): string[] {
  const all = foldersOf(files), known = new Set(all), tracked = new Set(files), opened = new Map<string, Set<string>>();
  const read = new Set(seen.filter((s) => s.kind === 'D' && known.has(s.path)).map((s) => s.path));
  for (const s of seen) {
    const d = folderOf(s.path);
    if (s.kind === 'O' && tracked.has(s.path) && !own.has(s.path)) opened.set(d, (opened.get(d) ?? new Set()).add(s.path));
  }
  for (const [d, n] of opened) if (n.size >= MANY) read.add(d);
  const whole: string[] = [], out: string[] = [];
  for (const d of [...read].toSorted((a, b) => (a === '.' ? -1 : b === '.' ? 1 : a < b ? -1 : 1))) {
    if (whole.some((w) => within(d, w))) continue;
    if (all.every((x) => !within(x, d) || read.has(x))) whole.push(d);
    else out.push(`${d}/*`);
  }
  const folders = [...out, ...whole.map((d) => (d === '.' ? '**' : `${d}/**`))];
  const single = [...opened.values()].flatMap((f) => [...f]).filter((f) => !folders.some((p) => reaches(p, f)));
  return [...folders, ...single].toSorted();
}

/** Does a change of `file` reach a test that reads `pattern`? */
export const reaches = (pattern: string, file: string): boolean =>
  pattern === '**' || pattern === file || (pattern.endsWith('/**') ? within(folderOf(file), pattern.slice(0, -3)) : folderOf(file) === pattern.slice(0, -2));

/** The tests that a change of these files reaches through a folder. */
export const reachedBy = (map: FoldersRead, changed: readonly string[]): string[] =>
  Object.keys(map).filter((t) => map[t]?.some((p) => changed.some((f) => reaches(p, f))));

/** What a trace shows and the map does not say, as folders of today's tree. */
export function unsaid(map: FoldersRead, test: string, seen: readonly string[], files: readonly string[]): string[] {
  const said = map[test] ?? [], all = foldersOf(files);
  const covers = (ps: readonly string[], d: string): boolean => ps.some((p) => reaches(p, d === '.' ? 'x' : `${d}/x`));
  return seen.filter((p) => (p.includes('*') ? all.some((d) => covers([p], d) && !covers(said, d)) : !said.some((q) => reaches(q, p))));
}
