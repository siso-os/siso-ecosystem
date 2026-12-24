// The rehearsal: the same move, on a copy, broken at every step. Each step is made to fail and the mover is killed there, once
// before the step has done anything and once after, and each time the site has to end up whole.
import type { Moves, Outcome, Version } from './cutover.core.ts';
import { back, forward } from './cutover.core.ts';

/** How the copy stands now, and the worst it has been since it was made. */
export interface Standing {
  /** Who answers a visitor. */
  readonly serving: Version | null;
  readonly working: readonly Version[];
  readonly mostWorking: number;
  readonly longestGapMs: number;
  /** Things a visitor saved that are not there now. */
  readonly lost: number;
}
/** A copy of your site with the old version serving: staging machines, containers, or a pretend one. */
export interface World {
  readonly moves: Moves;
  /** Let the time you set with `arm` pass. Nothing happens when it was never set, or was taken off. */
  undoComes(): Promise<void>;
  standing(): Promise<Standing>;
  close(): Promise<void>;
}
export interface RehearsalRow { readonly run: string; readonly ok: boolean; readonly wrong: readonly string[]; readonly longestGapMs: number }
export interface Rehearsal { readonly ok: boolean; readonly rows: readonly RehearsalRow[]; readonly longestGapMs: number }
export interface RehearsalOptions {
  readonly world: () => Promise<World>;
  /** The longest a visitor may go without an answer. Measure it; a move with no gap at all is a claim, not a plan. */
  readonly gapMs: number;
  /** Break only these steps, counted from 0. Left out: every one. For copies that are slow to make. */
  readonly steps?: readonly number[];
}

type Way = 'fails before' | 'fails after' | 'killed before' | 'killed after';
const WAYS: readonly Way[] = ['fails before', 'fails after', 'killed before', 'killed after'];

/** `moves`, with the `at`th call broken. `killed` resolves when a kill has come: from then on the mover does nothing more. */
function broken(moves: Moves, at: number, way: Way): { readonly moves: Moves; readonly killed: Promise<'killed'>; readonly name: () => string } {
  let calls = 0, name = '', kill: (v: 'killed') => void = () => undefined;
  const killed = new Promise<'killed'>((resolve) => { kill = resolve; });
  const wrap = <A extends readonly unknown[], R>(label: string, run: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    if (calls++ !== at) return run(...a);
    name = [label, ...a].join(' ');
    if (way.endsWith('after')) await run(...a);
    if (way.startsWith('fails')) throw new Error(`${name} failed, on purpose`);
    kill('killed');
    return new Promise<never>(() => {});
  };
  return {
    killed, name: () => name,
    moves: {
      check: wrap('check', () => moves.check()), save: wrap('save', () => moves.save()), arm: wrap('arm', () => moves.arm()),
      disarm: wrap('disarm', () => moves.disarm()),
      start: wrap('start', (v: Version) => moves.start(v)), stop: wrap('stop', (v: Version) => moves.stop(v)),
      startWork: wrap('start work', (v: Version) => moves.startWork(v)), stopWork: wrap('stop work', (v: Version) => moves.stopWork(v)),
      point: wrap('point', (v: Version) => moves.point(v)), ask: wrap('ask', (v: Version, where: 'beside' | 'public' | 'work') => moves.ask(v, where)),
    },
  };
}

/** What is wrong with where it ended. `want`: the version that has to serve, or either when it does not matter which. */
function faults(s: Standing, want: Version | null, gapMs: number): string[] {
  const out: string[] = [];
  if (s.serving === null) out.push('nobody answers');
  else if (want !== null && s.serving !== want) out.push(`the ${s.serving} one serves, not the ${want} one`);
  if (s.working.join() !== (s.serving ?? '')) out.push(`background work is done by ${s.working.length === 0 ? 'nobody' : s.working.join(' and ')}`);
  if (s.mostWorking > 1) out.push('two versions did background work at the same time');
  if (s.lost > 0) out.push(`${s.lost} saved things are gone`);
  if (s.longestGapMs > gapMs) out.push(`a visitor went ${Math.round(s.longestGapMs)} ms without an answer; ${gapMs} is the most`);
  return out;
}

export async function rehearse(o: RehearsalOptions): Promise<Rehearsal> {
  const rows: RehearsalRow[] = [];
  const inWorld = async (run: string | (() => string), play: (w: World) => Promise<string[]>): Promise<void> => {
    const world = await o.world();
    try {
      const wrong = await play(world), { longestGapMs } = await world.standing();
      rows.push({ run: typeof run === 'string' ? run : run(), ok: wrong.length === 0, wrong, longestGapMs });
    } finally { await world.close(); }
  };
  const ends = async (w: World, want: Version | null): Promise<string[]> => faults(await w.standing(), want, o.gapMs);
  const told = (got: Outcome, at: Outcome['at']): string[] => (got.at === at ? [] : [`it said "${got.at}"${got.at === 'new' ? '' : `: ${got.why}`}`]);

  // As it should go: there, back, and back once more by mistake. The undo that was set must not come after a good move.
  await inWorld('there and back', async (w) => {
    const there = told(await forward(w.moves), 'new');
    await w.undoComes();
    const moved = await ends(w, 'new'), home = told(await back(w.moves), 'old'), again = told(await back(w.moves), 'old');
    return [...there, ...moved, ...home, ...again, ...await ends(w, 'old')];
  });
  const counted = async (play: (m: Moves) => Promise<Outcome>, prepare: (m: Moves) => Promise<unknown>): Promise<number> => {
    const w = await o.world();
    let calls = 0;
    const count = new Proxy(w.moves, { get: (moves, key: keyof Moves) => { calls++; return moves[key].bind(moves); } });
    try { await prepare(w.moves); await play(count); } finally { await w.close(); }
    return calls;
  };
  const trips = [
    { name: 'going', play: forward, prepare: () => Promise.resolve(undefined) },
    { name: 'going back', play: (m: Moves) => back(m), prepare: forward },
  ] as const;
  for (const { name, play, prepare } of trips) {
    const calls = await counted(play, prepare);
    for (let at = 0; at < calls; at++) {
      if (o.steps !== undefined && !o.steps.includes(at)) continue;
      for (const way of WAYS) {
        let label = (): string => '';
        await inWorld(() => `${name}, ${way} "${label()}"`, async (w) => {
          await prepare(w.moves);
          const b = broken(w.moves, at, way);
          label = b.name;
          const end = await Promise.race([play(b.moves), b.killed]);
          if (name === 'going back') {
            // Whatever stopped it, a visitor is served meanwhile, and asking once more finishes it.
            const meanwhile = (await w.standing()).serving === null ? ['nobody answers until someone tries again'] : [];
            return [...meanwhile, ...told(await back(w.moves), 'old'), ...await ends(w, 'old')];
          }
          if (end !== 'killed') return [...told(end, 'old'), ...await ends(w, 'old')];
          await w.undoComes();
          // Killed after the last step the move was over, and the new one stays.
          return ends(w, at === calls - 1 && way === 'killed after' ? 'new' : 'old');
        });
      }
    }
  }
  return { ok: rows.every((r) => r.ok), rows, longestGapMs: Math.max(...rows.map((r) => r.longestGapMs)) };
}
