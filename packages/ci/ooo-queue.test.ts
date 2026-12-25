// Catches: main moved to files nobody checked, two changes that are each green and red together, a good change turned away for another's fault,
// a change whose check is stopped because someone else was red, and a queue that never comes to rest.
// A check here is a set of changes that is good or bad, on a clock that jumps from one end to the next; the last tests use real git.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { bisectBatch } from './bisect.ts';
import type { LaneChange } from './lanes.ts';
import { gitDriver, mayLand, planWaves, runTomasuloQueue, WaveQueue, type Landing, type QueueJob, type QueueOptions, type Settled } from './ooo-queue.ts';

const change = (id: string, ...files: string[]): LaneChange => ({ id, files });
const own = (id: string): LaneChange => change(id, `packages/${id}/a.ts`);
type Bad = (on: ReadonlySet<string>) => boolean;
const parts = (files: string): string[] => files.split('+');
/** The name of the files that `on` and these changes make: the same whatever the order. */
const files = (on: string, changes: readonly string[]): string => [...new Set([...parts(on), ...changes])].toSorted().join('+');
const both = (a: string, b: string): Bad => (on) => on.has(a) && on.has(b);

/** Seeded and even enough for a replay: the same seed is the same burst (mulberry32). */
function dice(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
interface Replay {
  readonly landed: ReadonlyMap<string, number>; readonly settled: readonly Settled[]; readonly runs: number;
  /** Stopped before their end. They count as runs. */
  readonly stopped: number; readonly falseGreens: number; readonly end: number;
}
interface World {
  readonly changes: readonly LaneChange[]; readonly bad: Bad; readonly slots: number; readonly seconds: () => number; readonly badShare?: number;
}
interface Burst extends World { readonly red: readonly string[]; readonly pair: readonly [string, string] }

/** Our queue. Every promise is asked of the world, not of the queue. */
function replayWaves({ changes, bad, slots, seconds, badShare = 0.18 }: World, start: Bad = bad): Replay {
  const queue = new WaveQueue('m', changes, { slots, badShare }), landed = new Map<string, number>(), checked = new Set(['m']);
  const open: { readonly at: number; readonly job: QueueJob }[] = [];
  let now = 0, falseGreens = 0;
  for (let turn = 0; turn < 10_000; turn++) {
    for (let next = queue.landing(); next !== null; next = queue.landing()) {
      assert.ok(checked.has(next.makes), 'it lands files that no green check stood on');
      assert.ok(mayLand(queue.main, next), 'the proved rule does not let it land');
      queue.landed();
      for (const id of next.changes) landed.set(id, now);
      if (bad(new Set(parts(queue.main)))) falseGreens++;
    }
    for (const job of queue.start()) open.push({ at: now + seconds(), job });
    assert.ok(open.length <= slots, 'more checks than places');
    const first = open.reduce<(typeof open)[number] | null>((a, b) => a === null || b.at < a.at ? b : a, null);
    if (first === null) break;
    open.splice(open.indexOf(first), 1);
    now = first.at;
    const makes = files(first.job.on, first.job.changes), ok = !start(new Set(parts(makes)));
    if (ok) checked.add(makes);
    queue.done(first.job.id, { ok, makes });
  }
  assert.deepEqual(queue.waiting, [], 'someone waits for ever');
  return { landed, settled: queue.settled, runs: queue.started.length, stopped: 0, falseGreens, end: now };
}

/** The queue most hosts have: a chain, each check with all before it on it. Red at the head takes it out, and every check behind it starts again. */
function replayChain({ changes, bad, slots, seconds }: World): Replay {
  let line = changes.map((c) => c.id), now = 0, runs = 0, stopped = 0, falseGreens = 0;
  const landed = new Map<string, number>(), open = new Map<string, { at: number; ok: boolean }>(), said = new Map<string, boolean>();
  for (let turn = 0; turn < 10_000 && line.length > 0; turn++) {
    for (const [i, id] of line.slice(0, slots).entries()) {
      if (open.has(id) || said.has(id) || open.size >= slots) continue;
      runs++;
      open.set(id, { at: now + seconds(), ok: !bad(new Set([...landed.keys(), ...line.slice(0, i + 1)])) });
    }
    const [id, run] = [...open].reduce((a, b) => b[1].at < a[1].at ? b : a);
    now = run.at;
    open.delete(id);
    said.set(id, run.ok);
    for (let head = line[0]; head !== undefined && said.has(head); head = line[0]) {
      line = line.slice(1);
      if (said.get(head) === true) {
        landed.set(head, now);
        if (bad(new Set(landed.keys()))) falseGreens++;
        continue;
      }
      stopped += open.size;
      open.clear();
      said.clear();
    }
  }
  return { landed, settled: [], runs, stopped, falseGreens, end: now };
}

interface Mood { readonly reds: number; readonly paired: boolean; readonly badShare?: number }
/** 20 at once: 13 in packages of their own, 7 in three shared ones, some red by themselves, and perhaps 2 that are each good and red together. */
function burst(seed: number, slots: number, { reds, paired, badShare }: Mood): Burst {
  const roll = dice(seed);
  const pick = <T>(from: T[]): T => {
    const [one] = from.splice(Math.floor(roll() * from.length), 1);
    if (one === undefined) throw new Error('nothing left to pick');
    return one;
  };
  const own13 = Array.from({ length: 13 }, (_, i) => `own${String(i)}`), left = [...own13, 'x', 'x', 'x', 'y', 'y', 'z', 'z'].map((p) => `packages/${p}/a.ts`);
  const line = Array.from({ length: 20 }, (_, i) => change(`pr${String(i + 1)}`, pick(left)));
  const alone = line.filter((c) => c.files[0]?.startsWith('packages/own')).map((c) => c.id), red = Array.from({ length: reds }, () => pick(alone));
  const pair = [pick(alone), pick(alone)] as const, together = both(...pair);
  // 476 to 582 seconds: what the whole check of this repo took.
  const bad: Bad = (on) => red.some((id) => on.has(id)) || (paired && together(on));
  return { changes: line, slots, seconds: () => 476 + 106 * roll(), bad, red, pair, ...(badShare === undefined ? {} : { badShare }) };
}
const middle = (all: Iterable<number>): number => {
  const sorted = [...all].toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

test('two changes in different packages, each green, red together: caught by the check of the set, and the third lands untouched', () => {
  const changes = [own('A'), own('B'), own('C')], bad = both('A', 'B');
  assert.deepEqual(planWaves(changes).waves, [['A', 'B', 'C']], 'by files alone all three look safe together');
  assert.deepEqual([['A'], ['B'], ['C'], ['A', 'B']].map((s) => bad(new Set(s))), [false, false, false, true]);
  // Every check takes a second, except that A's own is the first to end or the last: the pair meets in one wave or in two.
  for (const lengths of [[1, 1, 1], [3, 1, 1], [1, 3, 3]]) {
    let n = 0;
    const said = replayWaves({ changes, bad, slots: 3, seconds: () => lengths[n++] ?? 1 });
    assert.equal(said.falseGreens, 0);
    assert.equal(said.landed.size, 2);
    assert.ok(said.landed.has('C'));
    const out = said.settled.find((s) => s.fate !== 'landed');
    assert.ok(out?.beside.includes(out.id === 'A' ? 'B' : 'A'), 'it names who it broke on');
  }
});

test('who waits for whom: shared files, packages and manifests; nobody waits for a stranger', () => {
  const { after } = planWaves([
    change('1', 'packages/a/x.ts'), change('2', 'packages/b/x.ts'), change('3', 'packages/a/y.ts'), change('4', 'package.json'), own('5'),
  ]);
  assert.deepEqual(Object.fromEntries(after), { 1: [], 2: [], 3: ['1'], 4: ['1', '2', '3'], 5: ['4'] });
  const graph = { files: ['a.ts', 'b.ts', 'both.test.ts'], tests: ['both.test.ts'], edges: [['both.test.ts', 'a.ts'], ['both.test.ts', 'b.ts']] as const };
  assert.deepEqual([...planWaves([change('1', 'a.ts'), change('2', 'b.ts'), change('3', 'new.ts')], graph).after.values()], [[], ['1'], []]);
  // The queue holds to it: the second is checked without the first only where no test joins them.
  const two = [change('1', 'a.ts'), change('2', 'b.ts')];
  const withoutFirst = (options: Pick<QueueOptions, 'graph'>): boolean => new WaveQueue('m', two, { slots: 3, ...options })
    .start().some(({ changes }) => !changes.includes('1'));
  assert.deepEqual([withoutFirst({}), withoutFirst({ graph })], [true, false]);
});

test('a check that takes for ever holds nobody up', () => {
  let n = 0;
  const said = replayWaves({ changes: ['a', 'b', 'c'].map(own), bad: () => false, slots: 3, seconds: () => n++ === 0 ? 100 : 1 });
  assert.equal(said.landed.size, 3);
  assert.ok([...said.landed.values()].every((at) => at <= 3));
});

test('a change that needs one before it is asked again once that one is in, and is not called red', () => {
  const needs: Bad = (on) => on.has('b') && !on.has('a');
  const said = replayWaves({ changes: [own('a'), own('b')], bad: needs, slots: 2, seconds: () => 1 });
  assert.deepEqual([...said.landed.keys()], ['a', 'b']);
  assert.equal(said.falseGreens, 0);
});

test('one of 16 is red: how many checks it takes to find it and land the other 15', (t) => {
  for (const slots of [1, 4, 16]) {
    const said = Array.from({ length: 16 }, (_, k) =>
      replayWaves({ changes: Array.from({ length: 16 }, (_x, i) => own(`c${String(i)}`)), bad: (on) => on.has(`c${String(k)}`), slots, seconds: () => 1 }));
    assert.ok(said.every((r) => r.landed.size === 15 && r.falseGreens === 0));
    t.diagnostic(`ONE-OF-16 slots=${String(slots)} rounds=${said.map((r) => r.end).join(' ')} checks=${said.map((r) => r.runs).join(' ')}`);
  }
});

test('the same files red and then green: held for a person, not landed and not blamed', () => {
  let lies = 0;
  const said = replayWaves({ changes: ['a', 'b'].map(own), bad: () => false, slots: 2, seconds: () => 1 }, (on) => on.has('b') && on.has('a') && lies++ === 0);
  assert.deepEqual(said.settled.map((s) => [s.id, s.fate]), [['a', 'landed'], ['b', 'held']]);
});

test('main moves by another door between the check and the landing: nothing lands on it unchecked', async () => {
  let main = 'm', asked = 0;
  const checked = new Set<string>();
  const report = await runTomasuloQueue([own('a'), own('b')], {
    main: () => {
      if (++asked === 2) main = 'x';
      return main;
    },
    check: ({ on, changes }) => {
      const makes = files(on, changes);
      checked.add(makes);
      return Promise.resolve({ ok: true, makes });
    },
    land: ({ on, makes }) => {
      assert.equal(on, main);
      assert.ok(checked.has(makes));
      main = makes;
      return true;
    },
  }, { slots: 2 });
  assert.deepEqual([main, report.main, report.settled.map((s) => s.fate)], ['a+b+x', 'a+b+x', ['landed', 'landed']]);
  assert.equal(mayLand('x', { on: 'm', makes: 'm+a', changes: ['a'] }), false);
});

test('main moves while a check runs: what that check says of the old main lands nothing', () => {
  const queue = new WaveQueue('m', [own('a')], { slots: 1 }), [old] = queue.start();
  assert.deepEqual(old, { id: 0, on: 'm', changes: ['a'] });
  queue.moved('x');
  queue.done(0, { ok: true, makes: 'a+m' });
  assert.equal(queue.landing(), null, 'a+m has nothing of x');
  // Main itself first, then the change on it.
  assert.deepEqual(queue.start(), [{ id: 1, on: 'x', changes: [] }]);
  queue.done(1, { ok: true, makes: 'x' });
  assert.deepEqual(queue.start(), [{ id: 2, on: 'x', changes: ['a'] }]);
  queue.done(2, { ok: true, makes: 'a+x' });
  assert.deepEqual(queue.landing(), { on: 'x', makes: 'a+x', changes: ['a'] });
});

test('what cannot be is an error: no places, main itself red, a check nobody began, a landing without a green, a main that never stands still', async () => {
  for (const slots of [0, 1.5]) assert.throws(() => new WaveQueue('m', [], { slots }), /slots must be a whole number above 0/);
  const queue = new WaveQueue('m', [own('a')], { slots: 1 });
  assert.throws(() => { queue.done(7, { ok: true, makes: 'm' }); }, /check 7 is not running/);
  assert.throws(() => { queue.landed(); }, /nothing was to land/);
  queue.moved('x');
  const [main] = queue.start();
  assert.throws(() => { queue.done(main?.id ?? -1, { ok: false, makes: 'x' }); }, /main is red/);
  let n = 0;
  const green = ({ on, changes }: QueueJob) => Promise.resolve({ ok: true, makes: files(on, changes) });
  const restless = { main: () => `m${String(n++)}`, check: green, land: () => true };
  await assert.rejects(runTomasuloQueue([own('a'), own('b')], restless, { slots: 2 }), /a, b never settled/);
});

test('a machine that dies is not a red change', async () => {
  const died = runTomasuloQueue([own('a')], { main: () => 'm', check: () => Promise.reject(new Error('the machine died')), land: () => true }, { slots: 1 });
  await assert.rejects(died, /the machine died/);
});

test('2,000 random queues: main is never red, no good change is lost, no one is blamed for another', () => {
  for (let seed = 1; seed <= 2000; seed++) {
    const roll = dice(seed), n = 1 + Math.floor(roll() * 9), any = (): string => `c${String(Math.floor(roll() * n))}`;
    const changes = Array.from({ length: n }, (_, i) => change(`c${String(i)}`, `packages/p${String(Math.floor(roll() * 12))}/a.ts`));
    const red = new Set(changes.map((c) => c.id).filter(() => roll() < 0.15)), pairs = Array.from({ length: 2 }, () => [any(), any()] as const);
    const bad: Bad = (on) => [...red].some((id) => on.has(id)) || pairs.some(([a, b]) => a !== b && on.has(a) && on.has(b));
    const said = replayWaves({ changes, bad, slots: 1 + Math.floor(roll() * 6), seconds: () => 1 + Math.floor(roll() * 5) });
    assert.equal(said.falseGreens, 0, `seed ${String(seed)}`);
    const main = new Set(said.landed.keys());
    for (const { id, fate, beside } of said.settled) {
      if (fate === 'landed') continue;
      assert.ok(bad(new Set([...main, id])), `seed ${String(seed)}: ${id} was turned away and would have been fine`);
      if (red.has(id)) assert.equal(fate, 'red', `seed ${String(seed)}: ${id}`);
      else {
        const told = pairs.some(([a, b]) => (a === id && beside.includes(b)) || (b === id && beside.includes(a)));
        assert.ok(told, `seed ${String(seed)}: ${id} is not told whom it broke on`);
      }
    }
  }
});

const sum = (all: readonly Replay[], of: (r: Replay) => number): number => all.reduce((n, r) => n + of(r), 0);
function told(all: readonly Replay[]): Readonly<Record<string, number>> {
  const runs = sum(all, (r) => r.runs), waits = all.flatMap((r) => [...r.landed.values()]);
  return {
    falseGreens: sum(all, (r) => r.falseGreens), checksPerBurst: runs / all.length, stoppedShare: sum(all, (r) => r.stopped) / runs,
    middleWait: Math.round(middle(waits)), meanWait: Math.round(waits.reduce((n, w) => n + w, 0) / waits.length),
  };
}
const BURSTS = 200;
/** Middle wait in seconds and checks for each burst, at 2, 5 and 20 places. The bursts are the same every time, so whoever makes the queue slower or
 *  hungrier hears of it here. Better numbers go into the table. */
const AT_MOST: Readonly<Record<string, readonly (readonly [number, number])[]>> = {
  'two red and a pair': [[1651, 20.35], [1538, 31.64], [1015, 69.87]], 'nothing wrong': [[1084, 8.54], [1015, 17.64], [501, 32.02]],
  'six red and a pair': [[3852, 32.44], [2715, 49.08], [2032, 96.26]],
  'six red and a pair, and the queue was told so': [[3625, 29.87], [2237, 43.91], [1570, 88.6]],
};
const MOODS: Readonly<Record<string, Mood>> = {
  'two red and a pair': { reds: 2, paired: true }, 'nothing wrong': { reds: 0, paired: false },
  'six red and a pair': { reds: 6, paired: true }, 'six red and a pair, and the queue was told so': { reds: 6, paired: true, badShare: 0.3 },
};
for (const [name, mood] of Object.entries(MOODS)) {
  for (const [row, slots] of [2, 5, 20].entries()) {
    test(`a burst of 20, ${name}, ${String(slots)} places, ${String(BURSTS)} times: against the chain that hosts use`, (t) => {
      const ours: Replay[] = [], theirs: Replay[] = [];
      for (let seed = 1; seed <= BURSTS; seed++) {
        const world = burst(seed, slots, mood), said = replayWaves(world), [first, second] = world.pair;
        ours.push(said);
        theirs.push(replayChain(burst(seed, slots, mood)));
        const out = said.settled.filter((s) => s.fate !== 'landed'), [other, ...more] = out.filter((s) => !world.red.includes(s.id));
        assert.equal(out.length, mood.reds + (mood.paired ? 1 : 0), 'exactly the red ones and one of the pair stay out');
        assert.equal(more.length, 0);
        if (other !== undefined) assert.ok(world.pair.includes(other.id) && other.beside.includes(other.id === first ? second : first));
      }
      const [we, they] = [told(ours), told(theirs)];
      t.diagnostic(`REPLAY ${JSON.stringify({ name, slots, we, they })}`);
      assert.deepEqual([we['falseGreens'], they['falseGreens']], [0, 0]);
      const [wait, checks] = AT_MOST[name]?.[row] ?? [0, 0];
      const { middleWait = Infinity, checksPerBurst = Infinity } = we;
      assert.ok(middleWait <= wait && checksPerBurst <= checks, `at most ${String(wait)} s and ${String(checks)} checks`);
      if (name === 'two red and a pair') assert.ok((we['meanWait'] ?? 0) < (they['meanWait'] ?? 0) && (we['middleWait'] ?? 0) < (they['middleWait'] ?? 0));
    });
  }
}

interface Repo { readonly repo: string; readonly start: string; readonly heads: ReadonlyMap<string, string>; readonly git: (...args: string[]) => string }
type Files = Readonly<Record<string, readonly [file: string, text: string]>>;
/** A real repository with one branch for each change: its file with this text. */
async function withRepo(first: readonly [string, string], changes: Files, work: (repo: Repo) => Promise<void>): Promise<void> {
  const repo = mkdtempSync(join(tmpdir(), 'siso-ooo-queue-')), heads = new Map<string, string>();
  const who = ['-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid'];
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...who, ...args], { encoding: 'utf8' }).trim();
  const commit = ([file, text]: readonly [string, string], message: string): void => {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
    git('add', '.');
    git('commit', '--quiet', '-m', message);
  };
  try {
    git('init', '--quiet', '-b', 'main');
    commit(first, 'start');
    const start = git('rev-parse', 'HEAD');
    for (const [id, file] of Object.entries(changes)) {
      git('checkout', '--quiet', '-b', id, start);
      commit(file, id);
      heads.set(id, `refs/heads/${id}`);
    }
    git('checkout', '--quiet', '--detach', start);
    await work({ repo, start, heads, git });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

test('real git: the pair is caught, the third lands, the red one stays out, and bisect.ts names the same change', async () => {
  // A lowers the limit, B counts to four, C is a stranger, D is broken by itself.
  const changes = {
    A: ['packages/a/limit', '3'], B: ['packages/b/count', '4'], C: ['packages/c/x', 'x'], D: ['packages/d/broken', ''],
  } as const;
  await withRepo(['packages/a/limit', '5'], changes, async ({ repo, start, heads, git }) => {
    const number = (dir: string, file: string): number => existsSync(join(dir, file)) ? Number(readFileSync(join(dir, file), 'utf8')) : 0;
    const good = (dir: string): boolean => number(dir, 'packages/b/count') <= number(dir, 'packages/a/limit') && !existsSync(join(dir, 'packages/d/broken'));
    const line = Object.entries(changes).map(([id, [file]]) => change(id, file)), verified: QueueJob[] = [];
    const verify = (dir: string, job: QueueJob): boolean => {
      verified.push(job);
      return good(dir);
    };
    const report = await runTomasuloQueue(line, gitDriver({ repo, heads, verify }), { slots: 4 });
    const fates = new Map(report.settled.map((s) => [s.id, s.fate]));
    assert.deepEqual(['A', 'B', 'C', 'D'].map((id) => fates.get(id)), ['landed', 'conflict', 'landed', 'red']);
    assert.deepEqual(verified.toSorted((a, b) => a.id - b.id), report.jobs, 'who verifies is told which check it is');
    assert.equal(git('rev-parse', 'main^{tree}'), report.main);
    assert.deepEqual(git('ls-tree', '-r', '--name-only', 'main').split('\n'), ['packages/a/limit', 'packages/c/x']);
    assert.equal(git('for-each-ref', 'refs/ooo-queue'), '', 'it leaves no marks');
    git('checkout', '--quiet', '-b', 'all-at-once', start);
    for (const id of ['A', 'B', 'C']) git('merge', '--quiet', '--no-ff', '-m', id, id);
    const found = await bisectBatch(repo, start, 'all-at-once', ({ worktreeDir }) => ({ ok: good(worktreeDir) }));
    assert.equal(git('log', '-1', '--format=%s', found.culpritSha ?? ''), 'B');
  });
});

test('real git: main gets the files that were checked, on the main they were checked on, or nothing at all', async () => {
  await withRepo(['limit', '5'], { A: ['limit', '3'], B: ['limit', '4'], C: ['c', 'x'], DOOR: ['door', 'y'] }, async ({ repo, heads, git }) => {
    const driver = gitDriver({ repo, heads, verify: () => true }), on = await driver.main(), { makes } = await driver.check({ id: 0, on, changes: ['C'] });
    const land = async (landing: Landing): Promise<boolean> => driver.land(landing), C = { on, makes, changes: ['C'] };
    const main = (): string => git('log', '-1', '--format=%s', 'main');
    const { ok, makes: nothing } = await driver.check({ id: 1, on, changes: ['A', 'B'] });
    assert.deepEqual([ok, nothing], [false, `${on} does not merge with A B`]);
    await assert.rejects(driver.check({ id: 2, on, changes: ['nobody'] }), /no ref for nobody/);
    assert.equal(await land({ ...C, makes: 'other files' }), false);
    // Git itself cannot move main: that is no answer about the change.
    const lock = join(repo, '.git/refs/heads/main.lock');
    writeFileSync(lock, '');
    await assert.rejects(land(C), /main\.lock/);
    rmSync(lock);
    assert.equal(main(), 'start');
    // Another door is faster by a moment: it moves main after the queue has read it.
    const door = join(repo, '.git/door'), hook = join(repo, '.git/hooks/reference-transaction');
    mkdirSync(dirname(hook), { recursive: true });
    const slip = `[ "$1" = committed ] && rm '${door}' && git update-ref refs/heads/main DOOR`;
    writeFileSync(hook, `#!/bin/sh\ngrep -q refs/ooo-queue/ && ${slip}\nexit 0\n`, { mode: 0o755 });
    writeFileSync(door, '');
    assert.equal(await land(C), false);
    assert.equal(main(), 'DOOR');
    // From here on it is too late from the start.
    assert.equal(await land(C), false);
    await assert.rejects(driver.check({ id: 3, on, changes: ['C'] }), /main moved before the check began/);
    const now = await driver.main(), again = await driver.check({ id: 4, on: now, changes: ['C'] });
    assert.equal(await land({ on: now, makes: again.makes, changes: ['C'] }), true);
    assert.deepEqual(git('ls-tree', '-r', '--name-only', 'main').split('\n'), ['c', 'door', 'limit']);
  });
});
