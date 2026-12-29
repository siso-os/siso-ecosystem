// Many test files in one process, each with its own copy of every repo module: a query on the address makes the copy.
// Packages under node_modules stay shared. What a copy cannot separate (globals, environment, folder, timers) is watched.
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { invoke, REPORTER } from './exec.ts';
import type { FileResult } from './exec.ts';

export interface SharedOptions { readonly root: string; readonly files: readonly string[]; readonly timeoutMs?: number }
const COPY = /[?&]siso_iso=(\d+)/;
/** Handles that outlive a test file only when it forgot them. */
const HANDLES = /^(?:Timeout|TCPServerWrap|PipeServerWrap|ProcessWrap|FSEventWrap|UDPWrap)$/;
type State = ReadonlyMap<string, unknown>;

function look(): State {
  const state = new Map<string, unknown>([['cwd', process.cwd()]]);
  for (const [k, v] of Object.entries(process.env)) state.set(`env ${k}`, v);
  // A getter stands for itself: asking a lazy global for its value would load it.
  for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(globalThis))) state.set(`global ${k}`, Reflect.get(d, 'get') ?? d.value);
  for (const h of process.getActiveResourcesInfo()) if (HANDLES.test(h)) state.set(`open ${h}`, Number(state.get(`open ${h}`) ?? 0) + 1);
  return state;
}
/** Names only: an environment value may be a secret. A handle that closed is no leak. */
const changed = (was: State, now: State): string[] => [...new Set([...was.keys(), ...now.keys()])]
  .filter((k) => (k.startsWith('open ') ? Number(now.get(k) ?? 0) > Number(was.get(k) ?? 0)
    : was.has(k) !== now.has(k) || !Object.is(was.get(k), now.get(k)))).toSorted();

/** Runs inside the test process, before any test file loads (runIsolated's --import). */
function installIsolator(root: string): void {
  const ours = pathToFileURL(join(root, '/')).href;
  let state = look(), loading = 'a preload', running: string | null = null, copies = 0, leaked = false;
  const leaks: string[] = [];
  /** Blames `who` once for what changed since the last look. */
  const check = (who: string): void => {
    const now = look(), what = changed(state, now);
    state = now;
    if (what.length === 0) return;
    leaked = true;
    leaks.push(`module-isolator: ${who} leaked ${what.join(', ')} into shared process`);
  };
  const tell = (): void => { if (leaks.length > 0) throw new Error(leaks.splice(0).join('; ')); };
  registerHooks({
    resolve(name, context, next) {
      const found = next(name, context);
      if (!found.url.startsWith(ours) || found.url.includes('/node_modules/') || COPY.test(found.url)) return found;
      let copy = COPY.exec(context.parentURL ?? '')?.[1];
      if (copy !== undefined && context.conditions.includes('require')) {
        const who = fileURLToPath(context.parentURL ?? '');
        throw new Error(`module-isolator: ${who} requires ${name}: CommonJS modules have one copy per process, so run this file alone`);
      }
      if (copy === undefined) { // only node itself asks without a copy, once for each test file, after the one before has loaded
        check(loading);
        loading = fileURLToPath(found.url);
        copy = String(++copies);
      }
      return { ...found, url: `${found.url}${found.url.includes('?') ? '&' : '?'}siso_iso=${copy}` };
    },
    // Every copy is the same text: later loaders (strip-cache.ts) know it by its plain address.
    load: (url, context, next) => next(url.startsWith(ours) ? url.replace(COPY, '') : url, context),
  });
  // Asked for only here: by an import, everything that reads this package's door would load the test runner.
  const { after, beforeEach } = process.getBuiltinModule('node:test');
  beforeEach((t) => {
    const file = (t as { readonly filePath?: string }).filePath ?? null;
    if (file === running && running !== null) return;
    check(running ?? loading);
    running = file;
    tell();
  });
  after(() => {
    check(running ?? loading);
    if (!leaked) return;
    process.exitCode = 1;
    // A leaked timer or server would hold the process open. Unreferenced, this fires only then.
    setTimeout(() => process.exit(1), 500).unref();
    tell();
  });
}
/** Loaded by this address, the module installs itself for the repo it names. An installed kit strips types by the .ts ending. */
const isolatorFor = (root: string): string => `${import.meta.url}?isolate=${encodeURIComponent(root)}&.ts`;
const isolate = new URL(import.meta.url).searchParams.get('isolate');
if (isolate !== null) installIsolator(isolate);

const LEAK = /(?:module-isolator|pure-sentinel): (\S.*?) leaked (.+?) into shared process/g;
/** Turns a leak told anywhere in the run into a failure of the file that leaked, named by its repo path. */
function blameLeaks(root: string, results: readonly FileResult[]): FileResult[] {
  const by = new Map<string, Set<string>>();
  for (const [, who = '', what = ''] of results.flatMap((r) => r.errors).join('\n').matchAll(LEAK)) by.set(who, (by.get(who) ?? new Set()).add(what));
  return results.map((r) => {
    const what = by.get(join(root, r.file));
    return what ? { ...r, ok: false, errors: [`${r.file} leaked ${[...what].join(', ')}`, ...r.errors] } : r;
  });
}
/** One shared process over `files`; `guards` watch it. */
export async function runShared(o: SharedOptions, guards: readonly string[]): Promise<FileResult[]> {
  if (o.files.length === 0) return [];
  const root = resolve(o.root), scratch = mkdtempSync(join(tmpdir(), 'siso-shared-'));
  try {
    const run = await invoke({ files: o.files, isolation: 'none' }, {
      root, scratch, guards, reporter: REPORTER, timeoutMs: o.timeoutMs ?? 30_000, tracer: null,
    });
    return blameLeaks(root, run.results);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
/** Runs repo-relative test files in one process, each with fresh module state. A leak past the module fails its file by name. */
export const runIsolated = (o: SharedOptions): Promise<FileResult[]> => runShared(o, [isolatorFor(resolve(o.root))]);
