// Moving people from a running old version to a new one, and back. The order is the whole point:
//   the new one is up and answering before anyone is sent to it; the old one stays up until the new one has served in public;
//   the two never do background work at the same time; and before the first change, something outside this program is set to
//   undo it all, so a mover that is killed half way leaves the old version serving again and not a half-moved site.
// It is pure order: every effect is one of your `Moves`.

export type Version = 'old' | 'new';

/**
 * What only you can do. Each must be safe to do twice, and is done when its promise resolves: `stopWork` after the last job
 * has ended, `point` when new visitors go there. One that cannot do it throws. `ask` waits as long as you find fair, then says
 * what is wrong, or null when all is well.
 */
export interface Moves {
  /** Reads, and changes nothing: disk, settings, that the old one is well. Null when the move may start. */
  check(): Promise<string | null>;
  /** Back up, then bring the data to a shape both versions can work with. It is not undone, so it only ever adds. */
  save(): Promise<void>;
  /** Have something that outlives this program run `back` after a while: a systemd timer, a cloud job, a detached process. */
  arm(): Promise<void>;
  disarm(): Promise<void>;
  start(v: Version): Promise<void>;
  stop(v: Version): Promise<void>;
  startWork(v: Version): Promise<void>;
  stopWork(v: Version): Promise<void>;
  /** Everyone who comes from now on is served by `v`. */
  point(v: Version): Promise<void>;
  /** beside: on its own address, before anyone is there. public: the way a visitor comes. work: its background jobs run. */
  ask(v: Version, where: 'beside' | 'public' | 'work'): Promise<string | null>;
}

/** unsure: neither move could be finished. When `arm` was done, the undo outside this program still comes. */
export type Outcome =
  | { readonly at: 'new' }
  | { readonly at: 'old'; readonly why: string }
  | { readonly at: 'unsure'; readonly why: string };

type Step = (m: Moves) => Promise<string | null>;
const act = (run: (m: Moves) => Promise<void>): Step => async (m) => { await run(m); return null; };

const FORWARD: readonly Step[] = [
  act((m) => m.arm()),
  act((m) => m.start('new')),
  (m) => m.ask('new', 'beside'),
  act((m) => m.stopWork('old')),
  act((m) => m.point('new')),
  (m) => m.ask('new', 'public'),
  act((m) => m.startWork('new')),
  (m) => m.ask('new', 'work'),
  act((m) => m.stop('old')),
  act((m) => m.disarm()),
];
/** It asks nothing about how far the move had come, so it is the same after a failure, after a kill, or a week later. */
const BACK: readonly Step[] = [
  act((m) => m.start('old')),
  // Until the old one answers nothing else is touched: a new version that limps is better than none.
  (m) => m.ask('old', 'beside'),
  act((m) => m.stopWork('new')),
  act((m) => m.point('old')),
  (m) => m.ask('old', 'public'),
  act((m) => m.startWork('old')),
  (m) => m.ask('old', 'work'),
  act((m) => m.stop('new')),
  act((m) => m.disarm()),
];

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** The first thing that went wrong, or null. */
async function walk(steps: readonly Step[], m: Moves): Promise<string | null> {
  for (const step of steps) {
    try {
      const wrong = await step(m);
      if (wrong !== null) return wrong;
    } catch (e) { return message(e); }
  }
  return null;
}

/** Back to the old version. Safe to run twice, and safe to run when nothing had moved. */
export async function back(m: Moves, why = 'it was asked for'): Promise<Outcome> {
  const wrong = await walk(BACK, m);
  return wrong === null ? { at: 'old', why } : { at: 'unsure', why: `${why}; and going back: ${wrong}` };
}

/** To the new version, or back to the old one by itself when any step fails. */
export async function forward(m: Moves): Promise<Outcome> {
  const early = await walk([(x) => x.check(), act((x) => x.save())], m);
  if (early !== null) return { at: 'old', why: early };
  const wrong = await walk(FORWARD, m);
  return wrong === null ? { at: 'new' } : back(m, wrong);
}
