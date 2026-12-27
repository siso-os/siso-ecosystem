// SPDX-License-Identifier: MIT
// An out-of-order merge queue. Changes that do not touch each other's packages stand in lanes of their own and nobody waits for a stranger. Every
// free place checks a set of changes together on main, each place another set, so one round of checks says much about each change: who was in a green
// set is fine, and who is in every red one is suspected and checked alone. A green set lands at once. No check is ever stopped.
//
// Why sets that overlap, and not one check per change and then all together: that way a red set must be halved, one whole check after another.
// In the replay (ooo-queue.test.ts) it made the middle change wait three times as long as the usual chain of checks. The sets make it wait less.
//
// What may be believed:
//   planWaves     a guess about who disturbs whom. It saves time and proves nothing: changes in different packages can still break each other.
//   a green set   T(main + set): exactly the files that main gets. Nothing else ever lands.
//   a red set     one of them is bad, or two are bad together. It turns nobody away.
//   red alone     on main, with all that came before it settled. Was it green before, then these files must be red twice. Red and green: held.
// Landing is not decided here: landing-line.ts asks the proved core, with main read again, and the driver swaps main only for the files checked.
// The caller promises that main is green at the start. Has another door moved it, main is checked first, before anyone is called red.
import { execFileSync } from 'node:child_process';
import { withDetachedWorktree } from './bisect.ts';
import type { CiGraph } from './engine.api.ts';
import { landingLine } from './landing-line.ts';
import { planLanes, type LaneChange, type LanePlan } from './lanes.ts';
import { mergeTree } from './merge-tree.ts';

export interface WavePlan {
  /** What could be checked side by side if every check took as long as every other. */
  readonly waves: readonly (readonly string[])[];
  /** For each change the earlier ones it must wait for. Nobody waits for anyone else. */
  readonly after: ReadonlyMap<string, readonly string[]>;
  readonly plan: LanePlan;
}
const packageOf = (file: string): string => /^(?:\.\/)?(packages\/[^/]+|[^/]+)\//.exec(file)?.[1] ?? file;

/** Who must wait for whom. With a graph: shared files, importers and tests (lanes.ts). Without one: shared files and packages. */
export function planWaves(changes: readonly LaneChange[], graph?: CiGraph): WavePlan {
  const touched = changes.flatMap((c) => c.files);
  // A new file is in no graph yet. That makes the guess a little worse and nothing less safe, so it does not stop the whole queue.
  const plan = graph === undefined
    ? planLanes({ files: touched, tests: [], edges: [] },
      changes.map((c) => ({ ...c, registries: [...(c.registries ?? []), ...c.files.map((f) => `package ${packageOf(f)}`)] })))
    : planLanes({ ...graph, files: [...graph.files, ...touched] }, changes);
  const after = new Map(changes.map((c) => [c.id, new Set<string>()]));
  for (const { a, b } of plan.conflicts) after.get(b)?.add(a);
  return { waves: plan.lanes, after: new Map([...after].map(([id, before]) => [id, [...before]])), plan };
}

export interface QueueOptions {
  /** How many checks may run at once. */
  readonly slots: number;
  readonly graph?: CiGraph;
  /** The share of changes that turn out bad, from your own history. The higher, the smaller the sets. */
  readonly badShare?: number;
}
/** A whole check of `on`, which is main, with these changes. No change at all: main itself. */
export interface QueueJob { readonly id: number; readonly on: string; readonly changes: readonly string[] }
/** `makes` names the files that were checked: the same files, the same name (a git tree id). */
export interface Verdict { readonly ok: boolean; readonly makes: string }
export interface Landing { readonly on: string; readonly makes: string; readonly changes: readonly string[] }
export interface Settled {
  readonly id: string;
  /** `red`: alone on main. `conflict`: the same, and it was green before `beside` landed. `held`: the same files were red and green; a person looks. */
  readonly fate: 'landed' | 'red' | 'conflict' | 'held';
  /** What landed since it was last green, or since the queue began: whom it may have broken on. */
  readonly beside: readonly string[];
}

/** `seen`: how many had landed when the check began. `moves`: how often another door had moved main. */
interface Begun { readonly job: QueueJob; readonly seen: number; readonly moves: number; readonly first: boolean }
interface Entry {
  readonly id: string;
  after: readonly string[];
  /** The last green check it was in. */
  green: { readonly seen: number; readonly beside: readonly string[] } | null;
  /** The main it was red on, all alone. */
  redOn: string | null;
}
const BAD_SHARE = 0.18, CLEARED = 0.02, SUSPECT = 0.5, SURE = 0.95, SPREAD = 0.1;

/** The queue without clock, git or runner: it says what to start and what may land, and is told how that ended. The same questions, the same answers. */
export class WaveQueue {
  readonly settled: Settled[] = [];
  readonly started: QueueJob[] = [];
  readonly #slots: number;
  readonly #badShare: number;
  /** Everyone not settled, in the order they came. */
  readonly #line = new Map<string, Entry>();
  readonly #running = new Map<number, Begun>();
  readonly #landed: string[] = [];
  readonly #turnedAway = new Set<string>();
  readonly #verdicts = new Map<string, boolean>();
  #reds: (readonly string[])[] = [];
  #greens: (Begun & { readonly makes: string })[] = [];
  #main: string;
  #moves = 0;
  #mainKnown = true;
  #dice = 1;

  constructor(main: string, changes: readonly LaneChange[], { slots, graph, badShare = BAD_SHARE }: QueueOptions) {
    if (!Number.isInteger(slots) || slots < 1) throw new Error('ooo-queue: slots must be a whole number above 0');
    const { after } = planWaves(changes, graph);
    this.#main = main;
    this.#slots = slots;
    this.#badShare = badShare;
    for (const { id } of changes) this.#line.set(id, { id, after: after.get(id) ?? [], green: null, redOn: null });
  }
  get main(): string { return this.#main; }
  get waiting(): readonly string[] { return [...this.#line.keys()]; }

  /** The checks to start now. None while something may land: that moves main. */
  start(): QueueJob[] {
    const out: QueueJob[] = [];
    while (this.#running.size < this.#slots && this.landing() === null) {
      const changes = this.#mainKnown ? this.#pick() : [];
      if (changes === null || (changes.length === 0 && this.#runs([]))) break;
      const job = { id: this.started.length, on: this.#main, changes }, [one] = changes;
      this.started.push(job);
      this.#running.set(job.id, { job, seen: this.#landed.length, moves: this.#moves, first: one !== undefined && this.#before(one).length === 0 });
      out.push(job);
    }
    return out;
  }
  #before(id: string): string[] {
    const ids = [...this.#line.keys()];
    return ids.slice(0, ids.indexOf(id));
  }
  /** Is this very set being checked on this very main? */
  #runs(set: readonly string[]): boolean {
    return [...this.#running.values()].some(({ job: { on, changes } }) => on === this.#main && changes.length === set.length
      && set.every((id) => changes.includes(id)));
  }
  /** How likely each is bad: a red set puts the blame on those in it that no green set has cleared. */
  #suspicion(): Map<string, number> {
    const likely = new Map([...this.#line.values()].map((e) => [e.id, e.redOn !== null ? SURE : e.green === null ? this.#badShare : CLEARED]));
    for (const red of this.#reds) {
      const open = red.filter((id) => this.#line.has(id)), unclear = open.filter((id) => this.#entry(id).green === null);
      const blamed = unclear.length > 0 ? unclear : open;
      for (const id of blamed) likely.set(id, Math.max(likely.get(id) ?? 0, Math.min(SURE, 1 / blamed.length + this.#badShare)));
    }
    return likely;
  }
  #pick(): readonly string[] | null {
    for (const e of this.#line.values()) { // red on this very main, and by now all before it are settled
      if (e.redOn === this.#main && e.green === null && this.#before(e.id).length === 0) this.#out(e);
    }
    const likely = this.#suspicion(), free = this.#slots - this.#running.size;
    const settled = (id: string): boolean => !this.#line.has(id);
    const alone = [...this.#line.values()].filter((e) => e.after.every(settled) && !this.#runs([e.id])).map((e) => e.id);
    const suspect = alone.find((id) => (likely.get(id) ?? 0) >= SUSPECT);
    const set = this.#set(likely, free), grouped = [...this.#running.values()].some(({ job }) => job.on === this.#main && job.changes.length > 1);
    if (suspect !== undefined && (grouped || set.length === 0)) return [suspect];
    if (set.length > 0 && !this.#runs(set)) return set;
    const unclear = suspect ?? alone.find((id) => this.#entry(id).green === null);
    return unclear === undefined ? null : [unclear];
  }
  /** The set worth most now: its size times the chance that one of `free` such sets is green. A little chance makes each place take another. */
  #set(likely: ReadonlyMap<string, number>, free: number): string[] {
    const order = [...likely].map(([id, p]) => ({ id, p, at: p + this.#roll() * SPREAD })).toSorted((a, b) => a.at - b.at), set: string[] = [];
    let best = 0, worth = 0, fine = 1;
    for (const { id, p } of order) {
      const there = (x: string): boolean => !this.#line.has(x) || set.includes(x);
      if (this.#entry(id).redOn !== null || !this.#entry(id).after.every(there) || this.#reds.some((red) => red.every((x) => x === id || there(x)))) continue;
      set.push(id);
      fine *= 1 - p;
      const now = set.length * (1 - (1 - fine) ** free);
      if (now > worth) [worth, best] = [now, set.length];
    }
    return set.slice(0, best);
  }
  #roll(): number { // Lehmer's: 0 to 1, the same each time
    this.#dice = (this.#dice * 48_271) % 2_147_483_647;
    return this.#dice / 2_147_483_647;
  }

  /** What may go on main now, if main is still `on`: the most that one green check stood on. Say `landed` or `moved` before you ask for more checks. */
  landing(): Landing | null {
    let most: Landing | null = null;
    for (const { job, seen, makes } of this.#greens) {
      if (!this.#landed.slice(seen).every((id) => job.changes.includes(id))) continue; // main has something this check never saw
      const changes = job.changes.filter((id) => this.#line.has(id));
      if (job.changes.some((id) => this.#turnedAway.has(id))) continue;
      if (changes.length > (most?.changes.length ?? 0)) most = { on: this.#main, makes, changes };
    }
    return most;
  }
  landed(): void {
    const landing = this.landing();
    if (landing === null) throw new Error('ooo-queue: nothing was to land');
    for (const id of landing.changes) this.#settle(id, 'landed', []);
    this.#landed.push(...landing.changes);
    this.#main = landing.makes;
  }
  /** Main has other files, by another door. No green check stands for them, so nothing lands until main itself and then a set on it are green. */
  moved(main: string): void {
    this.#main = main;
    this.#moves++;
    this.#mainKnown = false;
    this.#greens = [];
  }

  done(id: number, { ok, makes }: Verdict): void {
    const begun = this.#running.get(id);
    if (begun === undefined) throw new Error(`ooo-queue: check ${String(id)} is not running`);
    this.#running.delete(id);
    const { job, seen, moves, first } = begun, entries = job.changes.flatMap((x) => this.#line.get(x) ?? []), [only] = entries;
    if (job.changes.length === 0) {
      if (!ok) throw new Error('ooo-queue: main is red, so nobody can be judged on it');
      this.#mainKnown ||= job.on === this.#main;
      return;
    }
    const before = this.#verdicts.get(makes), alone = job.changes.length === 1 && only !== undefined;
    this.#verdicts.set(makes, ok);
    if (before === !ok) { // the same files both ways: neither is believed
      if (alone) this.#settle(only.id, 'held', this.#beside(only));
    } else if (ok) {
      for (const e of entries) Object.assign(e, { green: { seen, beside: job.changes }, redOn: null });
      if (moves === this.#moves) this.#greens.push({ ...begun, makes });
    } else if (!job.changes.some((x) => this.#turnedAway.has(x))) { // with one of those in it, a red says nothing about the others
      if (!alone) this.#reds.push(job.changes);
      else if (first && (only.green === null || before === false)) this.#out(only);
      else { // it may need one that stands before it: again after them, and alone
        Object.assign(only, { after: this.#before(only.id), redOn: job.on });
        this.#explain(only.id);
      }
    }
  }
  #beside({ green }: Entry): string[] {
    return this.#landed.slice(green?.seen ?? 0).filter((id) => green?.beside.includes(id) !== true);
  }
  #out(entry: Entry): void {
    this.#settle(entry.id, entry.green === null ? 'red' : 'conflict', this.#beside(entry));
  }
  #entry(id: string): Entry {
    const entry = this.#line.get(id);
    if (entry === undefined) throw new Error(`ooo-queue: ${id} is not in the line`);
    return entry;
  }
  #settle(id: string, fate: Settled['fate'], beside: readonly string[]): void {
    this.settled.push({ id, fate, beside });
    this.#line.delete(id);
    if (fate === 'landed') return;
    this.#turnedAway.add(id);
    this.#explain(id);
  }
  /** This one is what was wrong with every red set it was in: they say nothing about the others. */
  #explain(id: string): void {
    this.#reds = this.#reds.filter((red) => !red.includes(id));
  }
}

export interface QueueDriver {
  main(): Promise<string> | string;
  /** The whole check. Red also when they do not merge. A machine that died is an exception, not a red. */
  check(job: QueueJob): Promise<Verdict>;
  /** Give main these changes, if it is still `on` and then has exactly the files `makes`. Otherwise do nothing and say false. */
  land(landing: Landing): Promise<boolean> | boolean;
}
export interface QueueReport { readonly main: string; readonly settled: readonly Settled[]; readonly jobs: readonly QueueJob[] }

/** The proved rule has the last word: a set lands only on the main that its green check stood on. */
export function mayLand(main: string, { on, makes, changes }: Landing): boolean {
  const commit = changes.join('+');
  const [said] = landingLine({
    main, red: false, held: true, room: 0, waiting: 0,
    line: [{ pr: 0, commit, repair: false, overtaken: 0 }], checks: [{ commit, first: true, on, makes, state: 'green' }],
  }).line;
  return said?.word === 'land' && said.files === makes;
}

const MAX_TURNS = 10_000;
/** Run the queue until everyone is settled. Call it under the one lock of all doors. */
export async function runTomasuloQueue(changes: readonly LaneChange[], driver: QueueDriver, options: QueueOptions): Promise<QueueReport> {
  const queue = new WaveQueue(await driver.main(), changes, options);
  const ended: { readonly id: number; readonly verdict: Verdict }[] = [], broken: unknown[] = [];
  let running = 0, wake = (): void => undefined;
  const follow = async (job: QueueJob): Promise<void> => {
    try {
      ended.push({ id: job.id, verdict: await driver.check(job) });
    } catch (error) {
      broken.push(error);
    }
    wake();
  };
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    for (let landing = queue.landing(); landing !== null; landing = queue.landing()) {
      const main = await driver.main();
      if (mayLand(main, landing) && await driver.land(landing)) queue.landed();
      else queue.moved(await driver.main());
    }
    for (const job of queue.start()) {
      running++;
      void follow(job);
    }
    if (running === 0) break;
    if (ended.length + broken.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
    if (broken.length > 0) throw broken[0];
    for (const { id, verdict } of ended.splice(0)) {
      running--;
      queue.done(id, verdict);
    }
  }
  if (queue.waiting.length > 0) throw new Error(`ooo-queue: ${queue.waiting.join(', ')} never settled`);
  return { main: queue.main, settled: queue.settled, jobs: queue.started };
}

export interface GitQueue {
  readonly repo: string;
  readonly branch?: string;
  /** The full ref of each change. */
  readonly heads: ReadonlyMap<string, string>;
  readonly verify: (dir: string, job: QueueJob) => Promise<boolean> | boolean;
}
/** The queue on a real repository. Files are named by their git tree, and every check runs in a worktree of its own. */
export function gitDriver({ repo, branch = 'main', heads, verify }: GitQueue): QueueDriver {
  const main = `refs/heads/${branch}`;
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  }).trim();
  const tree = (commit: string): string => git('rev-parse', '--verify', `${commit}^{tree}`);
  /** Main with these changes, as a commit nobody points to yet; null when they do not merge. */
  const stack = (from: string, changes: readonly string[]): string | null => {
    const mark = `refs/ooo-queue/${from}`;
    let at = from;
    try {
      for (const id of changes) {
        const headRef = heads.get(id);
        if (headRef === undefined) throw new Error(`ooo-queue: no ref for ${id}`);
        git('update-ref', mark, at);
        const headSha = git('rev-parse', '--verify', `${headRef}^{commit}`), merged = mergeTree({ repo, baseSha: at, headSha, baseRef: mark, headRef });
        if (!merged.clean) return null;
        at = git('-c', 'user.name=siso-queue', '-c', 'user.email=queue@localhost.invalid',
          'commit-tree', merged.tree, '-p', at, '-p', headSha, '-m', `queue: ${id}`);
      }
      return at;
    } finally {
      git('update-ref', '-d', mark);
    }
  };
  return {
    main: () => tree(main),
    check: async (job) => {
      const from = git('rev-parse', '--verify', main);
      if (tree(from) !== job.on) throw new Error('ooo-queue: main moved before the check began');
      const commit = stack(from, job.changes);
      if (commit === null) return { ok: false, makes: `${job.on} does not merge with ${job.changes.join(' ')}` };
      return { ok: await withDetachedWorktree(repo, commit, (dir) => verify(dir, job)), makes: tree(commit) };
    },
    land: ({ on, makes, changes }) => {
      const from = git('rev-parse', '--verify', main);
      const commit = tree(from) === on ? stack(from, changes) : null;
      if (commit === null || tree(commit) !== makes) return false; // not the files that were checked
      try {
        git('update-ref', main, commit, from);
        return true;
      } catch (error) {
        if (git('rev-parse', '--verify', main) === from) throw error;
        return false; // someone was faster
      }
    },
  };
}
