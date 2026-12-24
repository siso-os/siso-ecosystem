// one-guard: one run of one guard, in the thread guards-in-one.ts starts for it. It loads nothing of a repo by itself before its hooks
// stand: a file read before that would be there without the bug.
import { readFileSync, realpathSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { run } from 'node:test';
import type { TestEvent } from 'node:test/reporters';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import type { Answer, Ask } from '../in-one.ts';

type Kept = ReadonlyMap<string, string>;
/** `kept`: the repo's files as an earlier run read them, their types taken off. */
export interface Start { readonly root: string; readonly ask: Ask; readonly timeoutMs: number; readonly kept: Kept }
/** `read`: the files this run was the first to read. */
export interface Said { readonly answer: Answer; readonly read: Kept }

/** What a guard would see of this module had it been started by itself: it is no thread of anybody's. */
const ALONE = `data:text/javascript,${encodeURIComponent("export * from 'node:worker_threads';"
  + 'export const isMainThread = true, parentPort = null, workerData = null;')}`;

/** The repo's files as text without types: read once for all runs, but for the one that holds this run's bug. */
function loadFrom({ root, ask, kept }: Start, read: Map<string, string>): void {
  const home = pathToFileURL(`${root}/`).href;
  const ours = (url: string | undefined): boolean => url?.startsWith(home) === true && !url.includes('/node_modules/');
  const threads = /^(?:node:)?worker_threads$/;
  const bug = ask.plant === undefined ? undefined : pathToFileURL(realpathSync(join(root, ask.plant.file))).href;
  registerHooks({
    resolve: (name, context, next) => (threads.test(name) && ours(context.parentURL) ? { url: ALONE, shortCircuit: true } : next(name, context)),
    load(url, context, next) {
      const typed = context.format === 'module-typescript' && ours(url);
      if (url !== bug && !typed) return next(url, context);
      const text = kept.get(url) ?? readFileSync(fileURLToPath(url), 'utf8');
      if (url === bug) return typed ? { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(edited(text, ask)) }
        : { ...next(url, context), source: edited(text, ask) };
      const source = kept.has(url) ? text : stripTypeScriptTypes(text);
      read.set(url, source);
      return { format: 'module', shortCircuit: true, source };
    },
  });
}
const edited = (source: string, { plant }: Ask): string => (plant === undefined ? source : source.replace(plant.search, () => plant.replace));

/** The first test that failed because it noticed something, and not because it could not run. */
function noticed(e: TestEvent): string | null {
  if (e.type !== 'test:fail' || e.data.details.type === 'suite') return null;
  const { error } = e.data.details, { cause } = error;
  const asserted = Reflect.get(error, 'failureType') === 'testCodeFailure' && cause instanceof Error && Reflect.get(cause, 'code') === 'ERR_ASSERTION';
  return asserted ? e.data.name : null;
}

async function thread(start: Start): Promise<void> {
  const read = new Map<string, string>();
  loadFrom(start, read);
  const guard = join(start.root, start.ask.guard), events = run({ files: [guard], isolation: 'none', concurrency: 1, timeout: start.timeoutMs });
  const say = (counts: Answer['counts'], red: string | null): void => {
    parentPort?.postMessage({ answer: { id: start.ask.id, counts, red }, read } satisfies Said, []);
  };
  if (start.ask.plant === undefined) {
    const { guardCounts } = await import('./scar-guard-harness.ts');
    say(await guardCounts(events, guard), null);
    return;
  }
  for await (const e of events) {
    const red = noticed(e);
    if (red !== null) { say(null, red); return; } // what the other tests think of the bug changes nothing
  }
  say(null, null);
}

if (parentPort !== null) await thread(workerData as Start);
