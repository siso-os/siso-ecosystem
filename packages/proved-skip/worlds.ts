// Runs a command in the four worlds of worlds.core.ts, each in a cage of its own, and admits its pass only when all four say so. What the runs say
// is read from the store, where each wrote one line; a world that wrote none, or another command's, was not run. This too only looks: nothing skips.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { sha256 } from './inputs.ts';
import { admit, keptIn, sawOf, takeBack } from './kept.ts';
import type { Kept } from './kept.ts';
import { recorderIn } from './shadow.ts';
import type { Shadow } from './shadow.ts';
import { refusals, WORLDS } from './worlds.core.ts';
import type { World, WorldRun } from './worlds.core.ts';

/** What one run said of itself; null when it said nothing. */
export type Said = Pick<Shadow, 'exit' | 'apart' | 'lost' | 'key'> | null;
export interface Certified {
  /** The pass of the first world may stand for a later run. */
  readonly cacheable: boolean;
  readonly why: readonly string[];
  /** The exit code of the first world. */
  readonly exit: number;
}

/** Runs it in each world, one after the other, and admits the first pass or says why not. An admission of before is gone as soon as this begins. */
export function certify(store: string, runIn: (world: World) => Said): Certified {
  const runs = WORLDS.map((world, i) => {
    const said = runIn(world);
    if (i === 0 && said !== null) takeBack(store, said.key);
    const kept = said === null || said.lost.length > 0 || said.exit !== 0 ? null : keptIn(store, said.key);
    const run: WorldRun = { ...world, exit: said?.exit ?? 1, apart: said?.apart ?? false, lost: said === null ? ['the run said nothing'] : said.lost,
      saw: kept === null ? null : sawOf(kept) };
    return { said, kept, run };
  });
  const [first, ...others] = runs;
  if (first === undefined) throw new Error('there is no world to run in');
  const why = refusals(first.run, others.map((o) => o.run)), passes = others.flatMap((o): Kept[] => o.kept === null ? [] : [o.kept]);
  if (why.length > 0 || first.said === null || first.kept === null) return { cacheable: false, why, exit: first.run.exit };
  admit(store, first.said.key, first.kept, passes);
  return { cacheable: true, why, exit: 0 };
}

const HERE = import.meta.dirname, LONGEST_MS = 600_000;
/** The library a cage loads into each program (cage/libdw.c), built once for its source; null where it cannot be. */
function libraryIn(store: string): string | null {
  const source = join(HERE, 'cage', 'libdw.c'), dir = join(store, sha256(readFileSync(source)).slice(0, 16)), lib = join(dir, 'libdw.so');
  if (existsSync(lib)) return lib;
  mkdirSync(dir, { recursive: true });
  const made = `${lib}.${String(process.pid)}`;
  if (spawnSync('gcc', ['-O2', '-shared', '-fPIC', '-o', made, source]).status !== 0) return null;
  renameSync(made, lib);
  return lib;
}
/** The lines of the store that tell of this command in this world. */
function linesOf(store: string, command: readonly string[], { world, cage }: World): Record<string, unknown>[] {
  const file = join(store, 'said.jsonl'), asked = JSON.stringify([command, world, cage]);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter((l) => l !== '').map((l) => parseJson(l)).filter(isRecord)
    .filter((l) => JSON.stringify([l['command'], l['world'], l['cage']]) === asked);
}
const texts = (x: unknown): string[] | null => Array.isArray(x) && x.every((w) => typeof w === 'string') ? x : null;
/** The one line a run added, as what it said; null when it added none, or more than one was added meanwhile. */
export function saidSince(store: string, command: readonly string[], world: World, before: number): Said {
  const lines = linesOf(store, command, world).slice(before), [line] = lines;
  if (line === undefined || lines.length !== 1) return null;
  const { exit, apart, key } = line, lost = texts(line['lost']);
  return typeof exit === 'number' && typeof apart === 'boolean' && typeof key === 'string' && lost !== null ? { exit, apart, lost, key } : null;
}
/** Runs `command` in a cage around `tree` for one world. Null where no cage can be made here (Linux, gcc, bwrap and user namespaces). Some programs
 *  never end on a sped-up clock (they wait for a moment on it, or run after their own timers): a world that takes 30 s and ten times as long as the
 *  first did is stopped, and so says nothing. */
export function cageOf(store: string, tree: string, command: readonly string[], longest = LONGEST_MS): ((world: World) => Said) | null {
  // A Linux host can have bwrap installed but forbid the uid mapping cage.sh needs.
  if (process.platform !== 'linux' || spawnSync('unshare',
    ['--user', '--map-root-user', '--mount', '--propagation', 'private', '--', 'bwrap', '--version']).status !== 0) return null;
  const lib = recorderIn(store) === null ? null : libraryIn(store);
  if (lib === null) return null;
  let most: number | null = null;
  return (world) => {
    const before = linesOf(store, command, world).length, start = performance.now();
    spawnSync('bash', [join(HERE, 'cage', 'cage.sh'), tree, store, process.execPath, join(HERE, 'bin', 'siso-proved-skip.ts'), store,
      `--world=${world.world}`, `--cage=${world.cage}`, '--', ...command],
    { env: { ...process.env, DW_LIB: lib }, stdio: ['ignore', 'inherit', 'inherit'], timeout: most ?? longest, killSignal: 'SIGKILL' });
    most ??= Math.min(longest, Math.round(30_000 + 10 * (performance.now() - start)));
    return saidSince(store, command, world, before);
  };
}
