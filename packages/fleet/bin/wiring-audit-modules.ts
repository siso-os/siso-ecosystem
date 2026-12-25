// Which modules inside a package nothing runs. The package counts as wired as soon as one of its files is; this asks file by file.
import { basename, dirname, join, normalize } from 'node:path/posix';

/** Not a module of its own: a door only shows what others hold, the rest is there for tests. */
const DOOR = /(?:^|\/)index\.ts$|\.api\.ts$/, FOR_TESTS = /(?:^|\/)test-util\.ts$|\.fixture\.ts$|\.d\.ts$/;
const CODE = /\.[cm]?[jt]sx?$/, FILE = /[\w./-]+\.[cm]?[jt]sx?\b/g;
const MADE = /\b(packages\/[\w./-]*)\$\{[^{}]*\}([\w.-]*\.[cm]?[jt]sx?)\b/g;
const SHOWN = /\bexport\s+(?:type\s+)?(\*|\{[^{}]*\})(?:\s+as\s+\w+)?\s*from\s*['"](\.[^'"]+)['"]/g;
const IMPORTED = /\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)['"](\.[^'"]+)['"]/g;
const MADE_HERE = /\bexport\s+(?:declare\s+|abstract\s+|async\s+)*(?:const|let|function\*?|class|interface|type|enum)\s+(\w+)/g;
const LISTED = /\bexport\s+(?:type\s+)?\{([^{}]*)\}(?!\s*from)/g;

/** `{ a, type b as c }` as pairs of the name inside and the name outside. */
const pairs = (list: string): [string, string][] => list.replace(/[{}]/g, '').split(',').flatMap((part): [string, string][] => {
  const [inner = '', outer = inner] = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/);
  return inner === '' ? [] : [[inner, outer]];
});

/** The Blood programs of a workspace, each its own tool: one runs when code outside its package asks for it, or for a part of it, by name. */
function unasked(sources: ReadonlyMap<string, string>, live: ReadonlySet<string>): string[] {
  return [...sources].flatMap(([file, manifest]) => {
    const tool = dirname(file), home = dirname(tool);
    if (basename(file) !== 'package.blood' || !sources.has(`${home}/workspace.blood`) || !/\bentry:/.test(manifest)) return [];
    const asked = Array.from(manifest.matchAll(/\bname:\s*"(\w+)"/g), ([, name]) => new RegExp(`['"]${String(name)}['"]`));
    return [...sources].some(([f, text]) => live.has(f) && !f.startsWith(`${home}/`) && asked.some((name) => name.test(text))) ? [] : [tool];
  });
}

/**
 * `sources`: every file that is no test, without its comments. `roots`: the texts that start programs (scripts, workflows, skills). Code
 * outside packages/ counts as run. The answer has one name per dead island: whoever wires or deletes that one meets the next.
 */
export function unwired(sources: ReadonlyMap<string, string>, roots: readonly string[]): string[] {
  const byName = new Map<string, string[]>();
  for (const f of sources.keys()) byName.set(basename(f), [...byName.get(basename(f)) ?? [], f]);
  const at = (from: string, to: string): string => normalize(join(dirname(from), to));
  /** The files a text names: by a whole path, as a neighbour, or by an end that only they have. `dir/${word}.ts` names those whose word it quotes. */
  const named = (text: string, from = ''): string[] => [
    ...Array.from(text.matchAll(FILE), ([word]) => word.replace(/^.*\/(?=packages\/)|^(?:\.{0,2}\/)+/, '')).flatMap((path) => {
      const near = [path, at(from, path)].filter((f) => sources.has(f));
      const hits = (byName.get(basename(path)) ?? []).filter((f) => f.endsWith(`/${path}`));
      return near.length > 0 ? near : hits.length === 1 ? hits : [];
    }),
    ...Array.from(text.matchAll(MADE)).flatMap(([, start = '', end = '']) => [...sources.keys()].filter((f) =>
      f.startsWith(start) && f.endsWith(end) && new RegExp(`['"]${f.slice(start.length, -end.length)}['"]`).test(text))),
  ];
  const kept = new Map<string, Map<string, Set<string>>>();
  /** Each name that a file exports, with the files it passes through on its way from where it is made. */
  const exportsOf = (file: string): Map<string, Set<string>> => {
    const known = kept.get(file), source = sources.get(file) ?? '', all = known ?? new Map<string, Set<string>>();
    if (known) return known;
    kept.set(file, all); // before its doors are read: two that show each other end here
    const add = (name: string, files: Iterable<string>): void => { all.set(name, new Set([...all.get(name) ?? [], ...files])); };
    for (const [, name = ''] of source.matchAll(MADE_HERE)) add(name, [file]);
    for (const [, list = ''] of source.matchAll(LISTED)) for (const [, outer] of pairs(list)) add(outer, [file]);
    for (const [, list = '', path = ''] of source.matchAll(SHOWN)) {
      const to = at(file, path), theirs = exportsOf(to);
      const shown = list === '*' ? [...theirs.keys()].map((name): [string, string] => [name, name]) : pairs(list);
      for (const [inner, outer] of shown) add(outer, [to, ...theirs.get(inner) ?? []]);
    }
    return all;
  };
  const calls = new Map<string, Set<string>>();
  for (const [file, source] of sources) {
    if (!CODE.test(file)) continue;
    const text = source.replace(SHOWN, ''), words = new Set(text.match(/\w+/g)), to = new Set(named(text.replace(IMPORTED, ''), file));
    for (const [, path = ''] of text.matchAll(IMPORTED)) {
      const door = at(file, path);
      to.add(door);
      for (const [name, files] of exportsOf(door)) if (words.has(name)) for (const f of files) to.add(f);
    }
    to.delete(file);
    calls.set(file, to);
  }
  const live = new Set([...roots.flatMap((text) => named(text)), ...[...sources.keys()].filter((f) => !f.startsWith('packages/'))]);
  const reach = (): void => { for (const f of live) for (const to of calls.get(f) ?? []) live.add(to); };
  reach();
  const tools = unasked(sources, live);
  const dead = [...calls.keys()].filter((f) => !live.has(f) && !DOOR.test(f) && !FOR_TESTS.test(f)).toSorted();
  const called = new Set(dead.flatMap((f) => [...calls.get(f) ?? []])), out: string[] = [];
  for (const file of [...dead.filter((f) => !called.has(f)), ...dead]) {
    if (live.has(file)) continue;
    out.push(file);
    live.add(file);
    reach();
  }
  return [...out, ...tools].toSorted();
}
