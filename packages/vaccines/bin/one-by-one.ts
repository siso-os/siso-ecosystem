// one-by-one: the runs guards-in-one.ts makes, in one thread: each its own suite, its own copy of every module of the repo, its own TMPDIR.
// Whatever else a run could leave for the next is looked at before and after it: globals, the environment, built-in objects and modules,
// the folder it stands in, listeners, timers. A run that changed any of it ends the whole answer there, for the runs after it could see it.
import { mkdirSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { after, before, describe } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Plant } from '../replant.ts';

/** One run of a guard: as the repo is, or with one edit made while the file is loaded. */
export interface Run { readonly guard: string; readonly plant?: Plant }
/** `spoiled`: told once, by the first run that left something behind or could not be loaded without a bug in it. It ends the process. */
interface Work { readonly root: string; readonly temp: string; readonly runs: readonly Run[]; readonly spoiled: (why: string) => void }
let work: Work = { root: '', temp: '', runs: [], spoiled: () => undefined };

const RUN = /\?run=(\d+)$/;
function loadFresh({ root, runs }: Work): void {
  const home = pathToFileURL(`${root}/`).href, kept = new Map<string, string>();
  const ours = (url: string): boolean => url.startsWith(home) && !url.includes('/node_modules/') && !url.includes('?');
  const bugs = runs.map((r) => (r.plant === undefined ? '' : pathToFileURL(join(root, r.plant.file)).href));
  registerHooks({
    resolve(name, context, next) {
      const found = next(name, context), run = RUN.exec(context.parentURL ?? '')?.[0];
      return run !== undefined && ours(found.url) ? { ...found, url: found.url + run } : found;
    },
    load(asked, context, next) {
      const run = RUN.exec(asked);
      if (run === null) return next(asked, context);
      const url = asked.slice(0, run.index), i = Number(run[1]), { search, replace } = runs[i]?.plant ?? { search: '', replace: '' }, bug = url === bugs[i];
      const known = bug ? undefined : kept.get(url);
      if (known !== undefined) return { format: 'module', source: known, shortCircuit: true };
      const file = next(url, context), typed = file.format === 'module-typescript';
      if (!typed && file.format !== 'module') return { ...file, shortCircuit: true };
      const raw = typeof file.source === 'string' ? file.source : new TextDecoder().decode(file.source), text = bug ? raw.replace(search, () => replace) : raw;
      const source = typed ? stripTypeScriptTypes(text) : text;
      if (!bug) kept.set(url, source);
      return { format: 'module', source, shortCircuit: true };
    },
  });
}

type Holder = Readonly<Record<string, unknown>>;
const BUILT_IN = ['fs', 'fs/promises', 'child_process', 'os', 'path', 'http', 'https', 'net', 'crypto', 'timers', 'worker_threads']
  .map((name) => process.getBuiltinModule(name) as Holder);
const SHARED = [globalThis, process, console, Math, JSON, Reflect, Intl, ...[Object, Function, Array, String, Number, Boolean, RegExp, Date, Error, Map, Set,
  WeakMap, Promise, Buffer, URL].flatMap((c) => [c, c.prototype as Holder]), ...BUILT_IN];
type Look = readonly [what: string, value: unknown][];
/** What every run can reach. Values are compared as they are: a function put in the place of another is another value. */
function look(): Look {
  const env = { ...process.env, TMPDIR: '' }, waiting = process.getActiveResourcesInfo().filter((r) => /^(?:Timeout|ProcessWrap|TCP)/.test(r));
  return [['the environment', JSON.stringify(env)], ['the folder it stands in', process.cwd()], ['the exit code', process.exitCode],
    ['what still runs', waiting.length],
    ...process.eventNames().map((e): [string, unknown] => [`listeners of ${String(e)}`, process.listenerCount(e)]),
    ...SHARED.flatMap((o, i) => Reflect.ownKeys(o).map((key): [string, unknown] => {
      const at = Reflect.getOwnPropertyDescriptor(o, key);
      return [`${String(i)} ${String(key)}`, at?.get ?? at?.value];
    }))];
}
function same(a: Look, b: Look): string | null {
  const was = new Map(a), now = new Map(b);
  return [...new Set([...was.keys(), ...now.keys()])].find((k) => was.has(k) !== now.has(k) || !Object.is(was.get(k), now.get(k))) ?? null;
}

let clean: Look = [];
function enter(i: number): void {
  process.env['TMPDIR'] = join(work.temp, `t${String(i)}`);
  mkdirSync(process.env['TMPDIR'], { recursive: true });
}
function leave(i: number, when: string): void {
  const left = same(clean, look());
  if (left !== null) work.spoiled(`run ${String(i)} (${work.runs[i]?.guard ?? ''}) left ${left} changed ${when}`);
}

/** Tells the runs, then hands over to runs.mjs, which node:test loads. */
export function prepare(w: Work): void { work = w; loadFresh(w); }
export async function inOrder(): Promise<void> {
  look(); // some globals become what they are when they are first looked at
  clean = look();
  // node:test builds async suites concurrently. Serialize imports too, before another guard can change TMPDIR.
  for (const [i, { guard, plant }] of work.runs.entries()) {
    await new Promise<void>((loaded) => {
      describe(`@@${String(i)}`, async () => {
        before(() => { enter(i); });
        enter(i);
        try { await import(`${pathToFileURL(join(work.root, guard)).href}?run=${String(i)}`); }
        catch (e) { if (plant === undefined) work.spoiled(`${guard} did not load: ${String(e)}`); }
        leave(i, 'while it was loaded');
        after(() => { leave(i, 'after its tests'); });
        loaded();
      });
    });
  }
}
