// knip's answer without knip, where that is known to be the same. What reads as source is worked out by unused.ts. All else that knip
// looks at (package.json, workflows, configs, its own version, JavaScript) is one hash: under a hash never seen, knip is asked, its answer
// is given, and the hash is kept only if the two agree. So a tree where this would be wrong goes on asking knip, for ever.
// It is asked as well for a finding it never confirmed (nobody is accused on the engine's word alone), for commands nobody asked it about,
// for a use that is not told apart, and once in every EVERY answers to compare.
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, parseJson, sha256, writeFileWhole } from '../contract/contract.api.ts';
import type { ModuleGraph } from './graph.api.ts';
import { readRules, unused, type UnusedHere } from './unused.ts';

const EVERY = 50, MOST = 20;
/** Files that knip reads and the graph does not hold. */
const OUTSIDE = /(?:^|\/)(?:\.[^/]+|[^/]*\.config\.[^/]+|package(?:-lock)?\.json|tsconfig[^/]*\.json|[^/]+\.(?:c?js|mjs|cts|jsx|vue|svelte|astro|mdx|ya?ml))$/;

export interface UnusedAsk {
  readonly root: string; readonly config: string;
  /** Every file git does not leave out. */
  readonly files: readonly string[];
  /** What else the answer rests on: the versions of knip, of the program and of the rules here. */
  readonly about: string;
  /** Where kept answers live, shared by every checkout. */
  readonly keptIn: string;
  readonly named: () => { readonly graph: ModuleGraph; readonly names: string };
  readonly knip: () => { readonly code: number; readonly out: string; readonly err: string };
  readonly say: (line: string) => void;
}
export interface UnusedSaid { readonly code: number; readonly out: string; readonly err: string; readonly by: 'knip' | 'engine' }

/** `agreed`: the findings knip confirmed. `commands`: the programs knip did not know, by the key of a file and its commands.
 *  `outside`: those of files that are no modules. */
interface Kept {
  readonly answers: number; readonly agreed: readonly string[]; readonly commands: Readonly<Record<string, readonly string[]>>;
  readonly outside: readonly UnusedHere[];
}

const NAMES = new Set(['files', 'exports', 'types', 'enumMembers', 'duplicates', 'unlisted', 'unresolved', 'binaries']);
const isKnown = (t: string): t is UnusedHere['type'] => NAMES.has(t);
const isTexts = (v: unknown): v is readonly string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const line = (u: UnusedHere): string => `${u.type}\t${u.file}\t${u.names.join('|')}`;

/** What knip said, or null when it holds something that is not known here. */
function readKnip(text: string): readonly UnusedHere[] | null {
  let v: unknown;
  try { v = parseJson(text); } catch { return null; }
  if (!isRecord(v) || !Array.isArray(v['issues'])) return null;
  const all: UnusedHere[] = [];
  for (const row of v['issues'] as readonly unknown[]) {
    if (!isRecord(row) || typeof row['file'] !== 'string') return null;
    for (const [type, list] of Object.entries(row)) {
      if (type === 'file' || type === 'owners' || Array.isArray(list) && list.length === 0) continue;
      if (!isKnown(type) || !Array.isArray(list)) return null;
      for (const item of list as readonly unknown[]) {
        const names = (Array.isArray(item) ? item as readonly unknown[] : [item]).map((n) => isRecord(n) && typeof n['name'] === 'string' ? n['name'] : '');
        if (names.includes('')) return null;
        all.push({ file: row['file'], type, names, at: 0 });
      }
    }
  }
  return all;
}

function readKept(path: string): Kept | null {
  if (!existsSync(path)) return null;
  try {
    const v = parseJson(readFileSync(path, 'utf8'));
    if (!isRecord(v) || !Number.isSafeInteger(v['answers']) || !isRecord(v['commands'])) return null;
    if (!isTexts(v['agreed']) || typeof v['outside'] !== 'string') return null;
    const outside = readKnip(v['outside']), commands: Record<string, readonly string[]> = {};
    if (outside === null) return null;
    for (const [k, l] of Object.entries(v['commands'])) {
      if (!isTexts(l)) return null;
      commands[k] = l;
    }
    return { answers: Number(v['answers']), agreed: v['agreed'], commands, outside };
  } catch { return null; }
}

/** The oldest go when there are many: a file is a state of all that is not source. */
function makeRoom(dir: string): void {
  if (!existsSync(dir)) return;
  const age = (f: string): number => statSync(join(dir, f), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const all = readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => ({ f, at: age(f) })).toSorted((a, b) => b.at - a.at);
  for (const { f } of all.slice(MOST - 1)) rmSync(join(dir, f), { force: true });
}

/** knip's JSON: a row a file, and where each name stands. */
function asKnip(found: readonly UnusedHere[], bytes: (f: string) => Buffer): string {
  const rows = new Map<string, Record<string, unknown> & { file: string }>();
  for (const u of [...found].toSorted((a, b) => line(a) < line(b) ? -1 : 1)) {
    let row = rows.get(u.file);
    if (!row) rows.set(u.file, row = { file: u.file });
    let at = 1;
    if (u.at > 0) for (const b of bytes(u.file).subarray(0, u.at)) if (b === 10) at++;
    const names = u.names.map((name, i) => u.at > 0 && i === 0 ? { name, line: at } : { name });
    const list = Array.isArray(row[u.type]) ? row[u.type] as unknown[] : [];
    list.push(u.type === 'duplicates' ? names : names[0]);
    row[u.type] = list;
  }
  return `${JSON.stringify({ issues: [...rows.values()] })}\n`;
}

/** The files that scripts and workflows start: `node [flags] path` in a workflow, any path to a module in a script of package.json. */
function started(root: string, files: readonly string[]): readonly string[] {
  const all: string[] = [], read = (f: string): string => readFileSync(join(root, f), 'utf8');
  if (files.includes('package.json')) {
    const v = parseJson(read('package.json')), scripts = isRecord(v) && isRecord(v['scripts']) ? Object.values(v['scripts']) : [];
    for (const s of scripts) if (typeof s === 'string') for (const m of s.matchAll(/[\w./-]+\.(?:ts|mts|tsx)/g)) all.push(m[0]);
  }
  for (const f of files) {
    if (!/^\.github\/workflows\/[^/]+$/.test(f)) continue;
    for (const m of read(f).matchAll(/\bnode (?:--?\S+ )*([\w./-]+\.(?:ts|mts|mjs))/g)) all.push(m[1] ?? '');
  }
  return all.map((f) => f.replace(/^\.\//, ''));
}

/** knip's own answer, or the same one without it. */
export function unusedOrKnip(o: UnusedAsk): UnusedSaid {
  const knip = (why: string): UnusedSaid => { o.say(`knip is asked: ${why}`); return { ...o.knip(), by: 'knip' }; };
  const bytes = (f: string): Buffer => readFileSync(join(o.root, f));
  const text = bytes(o.config).toString('utf8'), rules = readRules(text);
  if ('why' in rules) return knip(rules.why);
  const outside = o.files.filter((f) => OUTSIDE.test(f)).toSorted();
  const seen = outside.map((f) => `${f}\0${existsSync(join(o.root, f)) ? sha256(bytes(f)) : 'gone'}`);
  const key = sha256([o.about, text, String(existsSync(join(o.root, 'node_modules'))), ...seen].join('\n')).slice(0, 32), path = join(o.keptIn, `${key}.json`);

  let graph: ModuleGraph, names: string;
  try { ({ graph, names } = o.named()); } catch (e) { return knip(e instanceof Error ? e.message : String(e)); }
  const here = new Set(o.files), modules = new Set(graph.files);
  const mine = unused(graph, names, rules, started(o.root, o.files), new Set(graph.files.filter((f) => !here.has(f))));
  const kept = readKept(path);
  const own = mine.found.map(line), agreed = new Set(kept?.agreed), first = own.find((l) => !agreed.has(l));
  const strangest = [...mine.commands].find(([, k]) => kept?.commands[k] === undefined)?.[0];
  const why = mine.ask[0] ?? (kept === null ? 'package.json, a workflow, a config or a tool is new here'
    : strangest !== undefined ? `${strangest} starts programs in a new way` : first !== undefined ? `is this so: ${first.replaceAll('\t', ' ')}`
    : kept.answers % EVERY === EVERY - 1 ? 'to compare' : null);
  const save = (k: Kept): void => { writeFileWhole(path, JSON.stringify({ ...k, outside: asKnip(k.outside, bytes) })); };
  if (why === null && kept) {
    const programs = [...mine.commands].flatMap(([file, k]) =>
      (kept.commands[k] ?? []).map((n): UnusedHere => ({ file, type: 'binaries', names: [n], at: 0 })));
    const found = [...mine.found, ...programs, ...kept.outside];
    save({ ...kept, answers: kept.answers + 1 });
    return { code: found.length > 0 ? 1 : 0, out: asKnip(found, bytes), err: '', by: 'engine' };
  }
  const said = knip(why ?? ''), theirs = said.code === 0 || said.code === 1 ? readKnip(said.out) : null;
  // A use that is not told apart may be why the two differ: nothing is learned from such an answer, for or against.
  if (theirs === null || mine.ask.length > 0) return said;
  const programs = theirs.filter((u) => u.type === 'binaries'), rest = theirs.filter((u) => u.type !== 'binaries').map(line).toSorted();
  const extra = own.filter((l) => !rest.includes(l)), missed = rest.filter((l) => !own.includes(l));
  const strange = programs.filter((u) => modules.has(u.file) && !mine.commands.has(u.file)).map(line);
  if (extra.length + missed.length + strange.length > 0) {
    writeFileWhole(path, '{}');
    o.say(`knip and the engine differ, so knip stays: ${[...extra.map((l) => `only here ${l}`), ...missed, ...strange].slice(0, 3).join('; ')}`);
    return said;
  }
  const commands: Record<string, readonly string[]> = { ...kept?.commands };
  for (const [f, k] of mine.commands) commands[k] = programs.filter((u) => u.file === f).flatMap((u) => u.names);
  for (const l of own) agreed.add(l);
  if (kept === null) makeRoom(o.keptIn);
  save({ answers: (kept?.answers ?? 0) + 1, agreed: [...agreed], commands, outside: programs.filter((u) => !modules.has(u.file)) });
  return said;
}
