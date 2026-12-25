// everyStop: a program is broken after each thing it did outside itself, started again, and the end state is looked at. The places
// are found by running it once unbroken and counting; then every one is tried, then every two in a row, for the second start can be
// stopped too. Four ways to break:
//   stop   the act happened and the program is gone: nothing after it runs, not its `finally` either
//   lost   the act happened and its answer never came: the program sees an error and goes on
//   fail   the act did not happen (a full disk, a line that dropped): the program sees an error and goes on
//   half   (files) the program is gone in the middle of a write: half of the text is there
// The author gives the world that outlives the program, one life of it, and what must hold at the end:
//   await everyStop({
//     world: () => ({ paid: 0, rows: new Map() }),
//     start: async (w, life) => { await pay(life.on(bank(w), 'bank'), life.on(table(w), 'db')); },
//     holds: (w) => { assert.equal(w.paid, 1); },
//   });
// `life.on(port, name)`: every call on it is an act. A database, a web call and a child program handed in as a port go this way.
// `life.node(args, options)`: a whole program in a process of its own, really killed. Its acts are what it writes, renames and
//   removes with node:fs, the programs it runs and its `fetch`: the program itself is not changed. A lock that names its
//   holder's pid can only be tried this way.
// Beside a reader, never in place of one: it is thorough in the situations its author thinks of and blind to the rest. On a release
// tool a strict reader and this one found ten faults between them, and hardly one twice. Write down which situations you left out.
// It accuses nobody by itself: an author calls it on their own program and says what must hold, and a limit the program states has its
// place there. It never becomes a check that goes over code by itself.
// `start` is called again after a break until a life ends well, so it says what happens at a restart: read what is owed, ask again.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mapBounded } from '../contract/contract.api.ts';

export type How = 'stop' | 'lost' | 'fail' | 'half';
/** Break number `at` of all acts since the world was new, and how. */
export interface Break { readonly at: number; readonly how: How; readonly verb: string | undefined }
export interface NodeOptions { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv; readonly input?: string; readonly timeoutMs?: number }
export interface Life {
  /** 0 for the first start. */
  readonly nth: number;
  readonly on: <T extends Readonly<Record<keyof T, unknown>>>(port: T, name: string) => T;
  /** Runs `node ...args`; a program that ends with another exit code than 0 ends this life with an error. Returns its output. */
  readonly node: (args: readonly string[], options?: NodeOptions) => Promise<string>;
}
export interface Program<W> {
  readonly world: () => W | Promise<W>;
  readonly start: (world: W, life: Life) => unknown;
  readonly holds: (world: W) => unknown;
  /** Optional deep copy of an in-memory world so `stop` breaks fork after act k instead of replaying acts 1..k. */
  readonly clone?: (world: W) => W;
}
export interface EveryStopOptions {
  /** How many breaks in one run (2). */
  readonly breaks?: number;
  /** The ways to break that are tried (all). */
  readonly ways?: readonly How[];
  /** Acts that are not broken, by their name: a private temporary folder nobody looks into later. Everything else is. */
  readonly skip?: (act: string) => boolean;
  /** Runs at once (1). Only when worlds share nothing, not a database either. */
  readonly atOnce?: number;
  /** More runs than this is an error (20,000). */
  readonly limit?: number;
}
export interface EveryStopResult { readonly runs: number; readonly acts: readonly string[] }

const SAID = { stop: 'stopped after', lost: 'answer lost of', fail: 'refused at', half: 'stopped half way in' } as const;
const HOOK = import.meta.resolve('./every-stop-child.ts');
const never = <T>(): Promise<T> => new Promise<T>(() => {});
/** What the program sees when an answer is lost. */
export class AnswerLost extends Error {
  constructor(act: string) { super(`every stop: ${act} happened and its answer never came`); this.name = 'AnswerLost'; }
}
/** What the program sees when an act is refused: it did not happen. */
export class ActFailed extends Error {
  constructor(act: string) { super(`every stop: ${act} did not happen`); this.name = 'ActFailed'; }
}

interface Act { readonly name: string; readonly ways: readonly How[] }
/** Names of temporary files differ from run to run; what was done to them does not. */
const verb = (a: Pick<Act, 'name'> | undefined): string | undefined => a?.name.split(' ')[0];
interface Snap<W> { readonly world: W; readonly nth: number }
interface Seed<W> { readonly fork: () => W; readonly acts: readonly Act[]; readonly nth: number; readonly tried: number }
interface Tried<W> { readonly acts: readonly Act[]; readonly red: string | null; readonly snaps: ReadonlyMap<number, Snap<W>> }

/** `later`: the acts that answered with a promise when nothing was broken, so a refusal comes the same way. */
async function lives<W>(
  p: Program<W>,
  plan: readonly Break[],
  later: Set<string>,
  capture: ((world: W) => W) | undefined,
  seed?: Seed<W>,
): Promise<Tried<W>> {
  const world = seed === undefined ? await p.world() : seed.fork();
  const acts: Act[] = seed === undefined ? [] : [...seed.acts];
  const snaps = new Map<number, Snap<W>>();
  let usedNode = false;
  const breakAt = (n: number): Break | undefined => plan.find((b) => b.at === n);
  let tried = seed?.tried ?? 0; // breaks that happened
  const words = (e: unknown): string => (e instanceof Error ? e.message : String(e));
  try {
    for (let nth = seed?.nth ?? 0; nth <= plan.length; nth++) { // every start but the last was broken
      const before = tried;
      let gone = false, leave = (): void => {};
      const left = new Promise<'gone'>((resolve) => { leave = () => { gone = true; resolve('gone'); }; });
      /** After an act: its number is taken, and the break planned for it happens. */
      const did = (name: string): How | undefined => {
        acts.push({ name, ways: ['stop', 'lost', 'fail'] });
        const how = breakAt(acts.length)?.how;
        if (how !== undefined) tried++;
        if (capture !== undefined && !usedNode) snaps.set(acts.length, { world: capture(world), nth });
        if (how === 'stop') leave();
        return how;
      };
      const on = <T extends Readonly<Record<keyof T, unknown>>>(port: T, called: string): T => new Proxy(port, {
        get: (target, key) => {
          const fn: unknown = Reflect.get(target, key);
          if (typeof fn !== 'function') return fn;
          const name = `${called}.${String(key)}`;
          return (...args: unknown[]): unknown => {
            if (gone) return never();
            const due = breakAt(acts.length + 1);
            if (due?.how === 'fail' && due.verb === verb({ name })) {
              did(name);
              if (later.has(name)) return Promise.reject(new ActFailed(name));
              throw new ActFailed(name);
            }
            const answer: unknown = Reflect.apply(fn, target, args);
            if (!(answer instanceof Promise)) {
              const how = did(name);
              if (how === 'stop') throw new Error('every stop: this program is gone'); // whatever catches it finds every port dead
              if (how === 'lost') throw new AnswerLost(name);
              return answer;
            }
            later.add(name);
            return answer.then((value: unknown) => {
              if (gone) return never();
              const how = did(name);
              if (how === 'stop') return never();
              if (how === 'lost') throw new AnswerLost(name);
              return value;
            }, (error: unknown) => { if (gone) return never(); throw error; });
          };
        },
      });
      const node: Life['node'] = async (args, options = {}) => {
        if (gone) return never();
        usedNode = true;
        const r = await child(args, options, acts.length, plan);
        for (const a of r.acts) { acts.push(a); if (breakAt(acts.length) !== undefined) tried++; }
        if (r.gone) { leave(); return never(); }
        if (r.status !== 0) throw new Error(`node ${args.join(' ')} ended with ${r.status}: ${/^\S*Error\b.*/m.exec(r.err)?.[0] ?? r.err.trim().slice(-600)}`);
        return r.out;
      };
      const life = Promise.resolve().then(() => p.start(world, { nth, on, node })).then(() => 'done' as const);
      try {
        if (await Promise.race([left, life]) === 'done') break;
      } catch (error) {
        if (gone) continue;
        if (tried === before) throw new Error(`start ${nth + 1} failed by itself: ${words(error)}`, { cause: error });
      }
    }
    await p.holds(world);
    return { acts, red: null, snaps };
  } catch (error) { return { acts, red: words(error), snaps }; }
}

interface ChildRun { readonly acts: readonly Act[]; readonly gone: boolean; readonly status: number | null; readonly out: string; readonly err: string }

async function child(args: readonly string[], o: NodeOptions, from: number, plan: readonly Break[]): Promise<ChildRun> {
  const dir = mkdtempSync(join(tmpdir(), 'every-stop-'));
  const log = join(dir, 'acts');
  try {
    const run = spawn(process.execPath, ['--import', HOOK, ...args], {
      ...(o.cwd === undefined ? {} : { cwd: o.cwd }),
      env: { ...process.env, ...o.env, EVERY_STOP: JSON.stringify({ log, from, plan }) },
      timeout: o.timeoutMs ?? 60_000, killSignal: 'SIGTERM',
    });
    let out = '', err = '';
    run.stdout.setEncoding('utf8').on('data', (s: string) => { out += s; });
    run.stderr.setEncoding('utf8').on('data', (s: string) => { err += s; });
    run.stdin.on('error', () => {}).end(o.input ?? ''); // a program stopped early does not read it
    const status = await new Promise<number | null>((resolve, reject) => { run.on('error', reject).on('close', resolve); });
    const lines = readFileSync(log, 'utf8').split('\n').filter(Boolean);
    const last = lines.at(-1) === 'gone';
    const acts = (last ? lines.slice(0, -1) : lines).map((line): Act => {
      const [ways = '', name = ''] = line.split('\t');
      return { name, ways: ways.split(',').filter((w): w is How => w === 'stop' || w === 'lost' || w === 'fail' || w === 'half') };
    });
    return { acts, gone: last, status, out, err };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Tries every place and every way to break; throws with each one that leaves the end state wrong. */
export async function everyStop<W>(p: Program<W>, o: EveryStopOptions = {}): Promise<EveryStopResult> {
  const { breaks = 2, ways = ['stop', 'lost', 'fail', 'half'], atOnce = 1, limit = 20_000, skip = () => false } = o;
  const later = new Set<string>();
  const clone = p.clone;
  const whole = await lives(p, [], later, breaks >= 1 ? clone : undefined);
  if (whole.red !== null) throw new Error(`every stop: wrong with nothing broken: ${whole.red}`);
  if (whole.acts.every((a) => skip(a.name))) {
    throw new Error('every stop: no act on the outside was seen, so nothing was tried: hand the ports through life.on, or run it with life.node');
  }
  let runs = 1;
  type Known = {
    readonly plan: readonly Break[];
    readonly acts: readonly Act[];
    readonly snaps: ReadonlyMap<number, Snap<W>>;
    readonly resume: Seed<W> | undefined;
  };
  let known: Known[] = [{ plan: [], acts: whole.acts, snaps: whole.snaps, resume: undefined }];
  for (let depth = 1; depth <= breaks; depth++) {
    const captureNext = depth < breaks ? clone : undefined;
    const next = known.flatMap(({ plan, acts, snaps, resume }) => acts.flatMap((act, i) => (
      i + 1 <= (plan.at(-1)?.at ?? 0) || skip(act.name) ? []
        : ways.filter((how) => act.ways.includes(how)).map((how) => ({
          plan: [...plan, { at: i + 1, how, verb: verb(act) }], before: acts, snaps, resume,
        }))
    )));
    if (runs + next.length > limit) throw new RangeError(`every stop: more than ${limit} runs; make the program smaller or set breaks: 1`);
    const red: string[] = [];
    known = [];
    await mapBounded(next, atOnce, async ({ plan, before, snaps, resume }) => {
      const top = plan.at(-1);
      const last = top?.at ?? 0;
      const snap = top?.how === 'stop' ? snaps.get(last) : undefined;
      const seed: Seed<W> | undefined = snap !== undefined && clone !== undefined
        ? { fork: () => clone(snap.world), acts: before.slice(0, last), nth: snap.nth + 1, tried: plan.length }
        : resume;
      const r = await lives(p, plan, later, captureNext, seed);
      runs++;
      const same = r.acts.length >= last && before.slice(0, last).every((a, i) => verb(a) === verb(r.acts[i]));
      if (!same) {
        const acts = `${before[last - 1]?.name} then, ${r.acts[last - 1]?.name} now`;
        throw new Error(`every stop: the program did other things before act ${last} than the run before (${acts});`
          + ' the world must be the same each run');
      }
      if (r.red === null) known.push({ plan, acts: r.acts, snaps: r.snaps, resume: seed });
      else {
        const broken = plan.map((b) => `${SAID[b.how]} act ${b.at}, ${r.acts[b.at - 1]?.name}`).join('; then ');
        red.push(`${broken}: ${r.red.replaceAll(/\s+/g, ' ').trim().slice(0, 240)}`);
      }
    });
    // One break already shows it: the pairs would only say it again, many times.
    if (red.length > 0) throw new Error(`every stop: wrong in ${red.length} of ${runs} runs\n  ${red.slice(0, 20).join('\n  ')}`);
  }
  return { runs, acts: whole.acts.map((a) => a.name) };
}
