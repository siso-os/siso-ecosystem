// Whether a green run in a cage may stand for later ones. One green run does not say what its verdict rests on: "this took under 50 ms" is
// green on a quiet machine and red on a busy one, with the same files. So the same command must be green in three more worlds: one where ten
// seconds go by each time it looks at the elapsed time, one where ten seconds of the date do, and one of another date, seed and process number.
// Everything that is not shown is a no: a world that was not run, was not as fast as it says, or lost sight of something.

/** `world` is <second>-<seed>; `cage` is <first process number>-<us>-<us>: how far the elapsed time and the date go on at each look (shadow.ts). */
export interface World { readonly world: string; readonly cage: string }
export interface WorldRun extends World {
  readonly exit: number;
  /** The proved program and the plain code said different things. */
  readonly apart: boolean;
  /** Why the run was not kept; empty when it was. */
  readonly lost: readonly string[];
  /** Each thing it took from outside, and the state that had then; null when no pass was kept. */
  readonly saw: ReadonlyMap<string, string> | null;
}

/** A look costs this much in a world that is not sped up, at most, and this much in one that is, at least. */
const STILL_US = 1, FAST_US = 10_000_000;
/** The first is the one whose pass is kept. */
export const WORLDS: readonly [World, World, World, World] = [
  { world: '1766534400-a', cage: `1000-${String(STILL_US)}-${String(STILL_US)}` }, { world: '1800000000-b', cage: `5000-${String(STILL_US)}-${String(STILL_US)}` },
  { world: '1766534400-a', cage: `1000-${String(FAST_US)}-${String(STILL_US)}` }, { world: '1766534400-a', cage: `1000-${String(STILL_US)}-${String(FAST_US)}` }];

interface Read { readonly second: number; readonly seed: string; readonly first: number; readonly elapsed: 'still' | 'fast' | 'neither'; readonly date: 'still' | 'fast' | 'neither' }
const speed = (us: string | undefined): 'still' | 'fast' | 'neither' => Number(us) <= STILL_US ? 'still' : Number(us) >= FAST_US ? 'fast' : 'neither';
function read({ world, cage }: World): Read | null {
  const w = /^(\d{1,10})-(.+)$/.exec(world), c = /^(\d{3,6})-(\d+)-(\d+)$/.exec(cage);
  return w === null || c === null ? null
    : { second: Number(w[1]), seed: w[2] ?? '', first: Number(c[1]), elapsed: speed(c[2]), date: speed(c[3]) };
}

/** Why the pass of `kept` may not stand for a later run; empty when it may. `others` are the same command in the other worlds, in any order. */
export function refusals(kept: WorldRun, others: readonly WorldRun[]): string[] {
  const out: string[] = [], own = read(kept);
  if (own === null || own.elapsed !== 'still' || own.date !== 'still') out.push(`the pass to keep is not of a cage with a still clock: ${kept.world} ${kept.cage}`);
  for (const run of [kept, ...others]) {
    const where = `in ${run.world} ${run.cage}`;
    if (run.exit !== 0) out.push(`red ${where} (it ended with ${String(run.exit)})`);
    if (run.apart) out.push(`the proved program and the plain code differ ${where}`);
    if (run.lost.length > 0 || run.saw === null) out.push(`not kept ${where}: ${run.lost[0] ?? 'no pass was written down'}`);
    for (const [name, state] of run.saw ?? []) {
      const then = kept.saw?.get(name);
      if (then !== undefined && then !== state) out.push(`changed between the worlds: ${name.replace('\t', ' ')}`);
    }
  }
  const seen = others.map(read), has = (what: string, is: (r: Read) => boolean): void => {
    if (!seen.some((r) => r !== null && is(r))) out.push(`not run ${what}`);
  };
  has('where elapsed time is sped up', (r) => r.elapsed === 'fast' && r.date === 'still');
  has('where the date is sped up', (r) => r.elapsed === 'still' && r.date === 'fast');
  has('on another date, with another seed and other process numbers', (r) => own !== null && r.elapsed === 'still' && r.date === 'still'
    && r.second !== own.second && r.seed !== own.seed && r.first !== own.first);
  return out;
}
