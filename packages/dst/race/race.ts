// siso race: today's version against any rival, in any language. It says who is right, who does least work, and how far to
// believe that. The cases are kept ones, made ones, and hidden ones drawn as the race starts, which no author has seen;
// mistakes are planted in today's version to prove that the cases notice them; and a rival that runs our code (a faster `node`,
// a compiler) must follow every edit made after it was warmed up. A hidden case that catches somebody is kept for good.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { SeededRng } from '../index.ts';
import { field, mapBounded, parseJson } from '../../contract/contract.api.ts';
import { fastCloneSync, writeMutatedFile } from '../../truth/index.ts';
import { endGroup, groupLives, run, sawAll, work } from './count.ts';
import { leftBehind, look } from './left.ts';
import { decide, differs, ENOUGH, gain, leftDiffers, linesOf, maskOf, median, NO_MASK, plant, repeats } from './race.core.ts';
import type { Ran } from './count.ts';
import type { Answer, Edit, Judge, Left, Mask, Planted, Result, Verdict, Wrong } from './race.core.ts';

/** A TypeScript function: asked a line at a time through serve.ts, behind node's own fence, so it can read and nothing else. */
export interface TsFunction { readonly file: string; readonly fn: string }
/** A program in any language. In a race of functions: a line of JSON in (the arguments), a line of JSON out, for every case.
 *  In a race of programs: one run a case, the case as its arguments (`{ stdin }` among them is what it reads), in its own copy of
 *  the tree. `<folder>` is the race's own folder and `<race>` a new one that goes when the race is over. */
export interface Rival {
  readonly run: readonly string[];
  readonly build?: readonly (readonly string[])[];
  /** Kept running for the whole race; `ready` is what it prints when it may be used. Its work is judged by the clock. */
  readonly server?: { readonly run: readonly string[]; readonly ready: string };
}
export type Case = readonly unknown[];
export interface Race {
  readonly name: string;
  readonly today: TsFunction | Rival;
  readonly rivals: Readonly<Record<string, TsFunction | Rival>>;
  /** The code today's version is made of, from the race's folder. A copy of it is raced, never the folder itself. */
  readonly tree?: string;
  /** Files where mistakes are planted. For a function: its own lines, unless this says otherwise. */
  readonly edit?: readonly string[];
  /** The rivals run our code, so after an edit they must answer what today's version answers. */
  readonly follows?: boolean;
  readonly cases?: readonly Case[];
  readonly make?: (rng: SeededRng) => Case;
  /** What must hold for every answer, whoever gives it: the judge of today's version itself. */
  readonly laws?: Readonly<Record<string, (args: Case, answer: unknown) => boolean>>;
  /** Planted mistakes that change nothing anybody can see: `from -> to`, and why. The race fails when a case does see one. */
  readonly excused?: Readonly<Record<string, string>>;
  /** Why the wording of errors may differ (another runtime words them its own way). Whether there are any must still agree. */
  readonly freeErrors?: string;
  readonly made?: number;
  readonly hidden?: number;
  readonly edits?: number;
}
export interface Settings {
  readonly folder: string; readonly seed: number; readonly rounds?: number; readonly say?: (line: string) => void;
  /** What runs a program and says what it cost, and what copies the tree. A test may do both itself; a server is always started for real. */
  readonly run?: typeof run; readonly copy?: (from: string, to: string) => void;
}
export interface Report {
  readonly race: string;
  readonly at: string;
  readonly judge: Judge;
  readonly today: Result;
  readonly rivals: readonly Result[];
  readonly verdict: Verdict;
  readonly broken: readonly string[];
  readonly counted: boolean;
  readonly freeErrors?: string;
}

const SERVE = join(import.meta.dirname, 'serve.ts');
/** How many programs run at once while answers are compared. Costs are taken one at a time. */
const SIDE = 4;
const text = (args: Case): string => JSON.stringify(args);
const short = (args: Case): string => text(args).slice(0, 160);
const isFunction = (v: TsFunction | Rival): v is TsFunction => 'fn' in v;

/** One contender: its command, its own copy of the tree, and its server if it has one. */
interface Entrant {
  readonly name: string;
  readonly cmd: readonly string[];
  readonly tree: string;
  readonly serve: (() => Promise<void>) | null;
  readonly freeErrors: boolean;
  readonly run: typeof run;
}
interface Said { readonly answers: readonly Answer[]; readonly runs: readonly Ran[]; readonly left: Left }
interface Timed {
  readonly name: string; readonly begin: readonly Ran[]; readonly full: readonly Ran[]; readonly readyMs: number | null;
}
/** One turn of one entrant, in ms: by the clock, of processor time, and of that what it takes to start with nothing to do. */
interface Turn { readonly wall: number; readonly cpu: number; readonly idle: number }

/** Every case put to one entrant. A race of functions asks them all in one run; a race of programs runs it once a case, and
 *  looks at the files it left when all have run. */
async function ask(e: Entrant, cases: readonly Case[], pristine: string | null, limitMs = 120_000): Promise<Said> {
  if (pristine === null) {
    const r = await e.run(e.cmd, { cwd: e.tree, input: cases.map((c) => `${text(c)}\n`).join(''), limitMs }), lines = r.stdout.split('\n');
    const answers = cases.map((_, i) => ({ code: r.code, out: lines[i] ?? '(no answer)', err: r.code === 0 ? '' : r.stderr }));
    return { runs: [r], left: new Map(), answers };
  }
  const before = look(e.tree), runs: Ran[] = [], clean = (s: string): string => s.replaceAll(e.tree, '<tree>');
  for (const c of cases) {
    const fed = c.map((a) => field(a, 'stdin')).find((v) => typeof v === 'string') ?? '';
    runs.push(await e.run([...e.cmd, ...c.filter((a) => typeof a !== 'object').map(String)], { cwd: e.tree, input: fed, limitMs }));
  }
  const errors = (s: string): string => (e.freeErrors ? (s.trim() ? '(some errors)' : '') : clean(s));
  return { runs, answers: runs.map((r) => ({ code: r.code, out: clean(r.stdout), err: errors(r.stderr) })), left: leftBehind(e.tree, before, pristine) };
}

const at = <T>(xs: readonly T[], i: number): T => { const x = xs[i]; if (x === undefined) throw new Error(`race: nothing at ${i}`); return x; };
const pick = <T>(xs: readonly T[], list: readonly number[]): T[] => list.map((i) => at(xs, i));

export async function race(spec: Race, set: Settings): Promise<Report> {
  const folder = resolve(set.folder), here = realpathSync(mkdtempSync(join(tmpdir(), 'race-'))), stops = new Map<string, () => Promise<void>>();
  try { return await hold(spec, set, folder, here, stops); } finally {
    await mapBounded([...stops.values()], SIDE, (stop) => stop());
    rmSync(here, { recursive: true, force: true });
  }
}

async function hold(spec: Race, set: Settings, folder: string, here: string, stops: Map<string, () => Promise<void>>): Promise<Report> {
  const say = set.say ?? (() => undefined), lines = isFunction(spec.today), rng = new SeededRng(set.seed);
  // Without a round nobody is held against the clock, and one who is slower could win.
  if (set.rounds !== undefined && (!Number.isInteger(set.rounds) || set.rounds < 1)) throw new Error('race: rounds is a whole number, 1 or more');
  const clone = (name: string): string => {
    const dir = join(here, name);
    mkdirSync(dir); (set.copy ?? fastCloneSync)(resolve(folder, spec.tree ?? '.'), dir);
    return dir;
  };
  const words = (cmd: readonly string[]): string[] => cmd.map((w) => w.replaceAll('<race>', here).replaceAll('<folder>', folder));
  const enter = async (name: string, v: TsFunction | Rival, tree: string): Promise<Entrant> => {
    const freeErrors = spec.freeErrors !== undefined, go = set.run ?? run;
    if (isFunction(v)) return { name, tree, freeErrors, run: go, serve: null,
      cmd: [process.execPath, '--permission', '--allow-fs-read=*', SERVE, v.file, v.fn] };
    for (const b of v.build ?? []) {
      const made = await go(b, { cwd: folder });
      if (made.code !== 0) throw new Error(`race: ${name} did not build: ${made.stderr.slice(0, 600)}`);
    }
    const s = v.server, serve = s ? async (): Promise<void> => {
      await stops.get(name)?.();
      stops.set(name, await start(words(s.run), s.ready, tree, join(here, `${name}.log`)));
    } : null;
    await serve?.();
    return { name, tree, freeErrors, run: go, serve, cmd: words(v.run) };
  };
  const today = await enter('today', spec.today, clone('today')), pristine = lines ? null : clone('pristine');
  const rivals = await mapBounded(Object.entries(spec.rivals), SIDE, ([name, v]) => enter(name, v, lines ? folder : clone(name)));

  const { cases, hidden, kept } = questions(spec, folder, rng), every = cases.map((_, i) => i);
  say(`${cases.length} cases (${hidden.length} hidden, seed ${set.seed}), ${rivals.length} rivals`);
  const first = await ask(today, cases, pristine), again = await ask(today, cases, pristine);
  if (lines && first.runs[0]?.code !== 0) throw new Error(`race: today's version could not answer: ${first.runs[0]?.stderr.trim().slice(0, 600)}`);
  const masks = every.map((i): Mask => maskOf(at(first.answers, i), at(again.answers, i)));
  if (lines && masks.some((m) => m.out.size > 0)) throw new Error('race: today\'s version does not give the same answer twice; race the part of it that does');
  const compare = (list: readonly number[], truth: Said, got: Said, note = ''): Wrong[] => list.flatMap((c, i) => {
    const d = differs(`${short(at(cases, c))}${note}`, at(truth.answers, i), at(got.answers, i), masks[c] ?? NO_MASK);
    return d ? [d] : [];
  });
  const broken = Object.entries(spec.laws ?? {}).flatMap(([law, holds]) => {
    const bad = cases.find((c, i) => { const { out } = at(first.answers, i); return !out.startsWith('{"throws"') && !holds(c, parseJson(out)); });
    return bad ? [`${law}: today's version breaks it for ${short(bad)}`] : [];
  });

  const loose = every.filter((i) => (masks[i]?.out.size ?? 0) > 0), wrong = new Map<string, Wrong[]>(), asked = new Map<string, number>();
  await mapBounded(rivals, SIDE, async (r) => {
    // Where today's version never says the same twice, the rival is asked twice as well.
    const said = await ask(r, cases, pristine), twice = loose.length ? await ask(r, pick(cases, loose), pristine) : said;
    const same = loose.map((i, n) => repeats(short(at(cases, i)), [at(first.answers, i), at(again.answers, i)], [at(said.answers, i), at(twice.answers, n)]));
    wrong.set(r.name, [...compare(every, first, said), ...[...same, leftDiffers(first.left, again.left, said.left)].filter((w) => w !== null)]);
    asked.set(r.name, cases.length);
  });

  // Mistakes planted in today's version. The cases must notice them; a rival that runs our code must make every one of them too.
  const target = isFunction(spec.today) ? spec.today : null, read = (f: string): string => readFileSync(join(today.tree, f), 'utf8');
  const drawn = (spec.edit ?? (target ? [target.file] : [])).flatMap((f) => plant(f, read(f), linesOf(read(f), spec.edit ? undefined : target?.fn)));
  const plan = drawn.map((m) => ({ m, at: rng.nextU32() })).toSorted((a, b) => a.at - b.at).slice(0, spec.edits ?? 30).map(({ m }) => m);
  const missed: Edit[] = [], limitMs = 2000 + Math.ceil(10 * Math.max(...first.runs.map((r) => r.cost.wallMs)));
  let seen = 0, excused = 0;
  /** What today's version says with the mistake in it. A raced function's own file gets a twin to be asked; anything else is edited where it is. */
  const mistaken = async (m: Planted, n: number): Promise<Said> => {
    if (m.file !== target?.file) return ask(today, cases, pristine, limitMs);
    const twin = m.file.replace(/(?=\.\w+$)/, `.race-${n}`);
    writeFileSync(join(today.tree, twin), m.body);
    return ask({ ...today, cmd: [...today.cmd.slice(0, -2), twin, target.fn] }, cases, pristine, limitMs);
  };
  const judged = async (m: Planted, n: number): Promise<void> => {
    const { file, line, from, to } = m, original = read(file), excuse = spec.excused?.[`${from} -> ${to}`], inPlace = file !== target?.file;
    const put = (body: string): void => { if (inPlace) for (const t of [today, ...spec.follows ? rivals : []]) writeMutatedFile(join(t.tree, file), body); };
    put(m.body);
    const now = await mistaken(m, n), told = every.filter((i) => differs('', at(first.answers, i), at(now.answers, i), masks[i] ?? NO_MASK));
    const saw = told.length > 0 || leftDiffers(first.left, again.left, now.left) !== null;
    if (saw && excuse !== undefined) throw new Error(`race: ${file}:${line} is excused ("${excuse}"), and ${short(cases[told[0] ?? 0] ?? [])} does see it`);
    if (saw) seen++; else if (excuse !== undefined) excused++; else missed.push({ file, line, from, to });
    // The cases the edit changed, and one that it left alone.
    const list = [...told, ...every.filter((i) => !told.includes(i)).slice(0, 1)], truth = { ...now, answers: pick(now.answers, list) };
    if (spec.follows) await mapBounded(rivals, SIDE, async (r) => {
      wrong.get(r.name)?.push(...compare(list, truth, await ask(r, pick(cases, list), pristine, limitMs), ` after ${file}:${line} changed`));
      asked.set(r.name, (asked.get(r.name) ?? 0) + list.length);
    });
    put(original);
  };
  // Twins do not meet, so some are asked side by side; edits in place go one by one.
  await mapBounded(plan, plan.every((m) => m.file === target?.file) ? SIDE : 1, judged);
  say(`${seen} of ${plan.length} planted mistakes noticed, ${excused} excused`);

  // Work: one counted run each, nothing else of ours running. Time: today and the rival take turns, and turns at going first. Where work
  // is not counted it is processor time, and then it comes from the turns too: on 25 Dec 2026 one run each on a busy machine named the very
  // same program winner, 53 ms against 65.
  const bulk = lines ? Array.from({ length: Math.ceil(20_000 / cases.length) }, () => cases).flat() : cases.slice(0, 40);
  const turn = async (e: Entrant): Promise<Turn> => {
    const idle = lines ? (await ask(e, [], pristine)).runs : [], full = (await ask(e, bulk, pristine)).runs;
    const sum = (runs: readonly Ran[], of: 'wallMs' | 'cpuMs'): number => runs.reduce((n, r) => n + r.cost[of], 0);
    return { wall: sum(full, 'wallMs'), cpu: sum(full, 'cpuMs'), idle: sum(idle, 'cpuMs') };
  };
  const measure = async (e: Entrant): Promise<Timed> => {
    // A server that fell back after the edits gets its warm-up again, and that is what an edit costs it.
    const t0 = performance.now(); await e.serve?.(); const readyMs = e.serve ? performance.now() - t0 : null;
    const begin = lines ? (await ask(e, [], pristine)).runs : [], full = (await ask(e, bulk, pristine)).runs;
    return { name: e.name, begin, full, readyMs };
  };
  const judge: Judge = {
    planted: plan.length, seen, missed, excused, cases: cases.length, hidden: hidden.length, seed: set.seed, laws: Object.keys(spec.laws ?? {}).length,
  };
  const timed = [await measure(today)];
  for (const r of rivals) timed.push(await measure(r));
  // One contender whose work the counter cannot see, and everybody is judged on processor time.
  const counted = timed.every((t) => [...t.begin, ...t.full].every((r) => sawAll(r.cost)));
  const pairs = new Map<string, readonly (readonly [Turn, Turn])[]>();
  for (const r of rivals) {
    const list: (readonly [Turn, Turn])[] = [], lost = (wrong.get(r.name) ?? []).length > 0;
    // One that was wrong cannot win: a single round says about how fast it is.
    const rounds = set.rounds ?? (lost ? 1 : counted && !r.serve ? 3 : ENOUGH);
    for (let i = 0; i < rounds; i++) {
      const [x, y] = i % 2 ? [await turn(r), await turn(today)] : [await turn(today), await turn(r)];
      list.push(i % 2 ? [y, x] : [x, y]);
    }
    pairs.set(r.name, list);
  }
  const [mine, ...theirs] = timed.map((t): Result => {
    const sum = (runs: Said['runs']): number => runs.reduce((n, r) => n + work(r.cost, counted), 0), own = pairs.get(t.name);
    const turns = own?.map(([, r]) => r) ?? [...pairs.values()].flatMap((l) => l.map(([now]) => now)), byTurns = !counted && turns.length > 0;
    const idleOf = (l: readonly Turn[]): number => median(l.map((x) => x.idle)), idle = byTurns ? idleOf(turns) : sum(t.begin);
    // The start is taken off with its middle: one slow start would else be a round's whole gain. The stopwatch cannot tell less than 1 ms.
    const before = idleOf(own?.map(([now]) => now) ?? []), net = (cpu: number, off: number): number => Math.max(1, cpu - off);
    const bad = wrong.get(t.name) ?? [], n = asked.get(t.name) ?? cases.length, peaks = t.full.map((r) => r.cost.peakMb).filter((mb) => mb !== null);
    return {
      name: t.name, right: Math.max(0, n - bad.length), asked: n, wrong: bad.slice(0, 20), clock: own?.map(([now, r]) => now.wall / r.wall) ?? [],
      spent: counted ? null : own?.map(([now, r]) => net(now.cpu, before) / net(r.cpu, idle)) ?? [],
      each: Math.max(0, (byTurns ? median(turns.map((x) => x.cpu)) : sum(t.full)) - idle) / bulk.length,
      start: idle, readyMs: t.readyMs, peakMb: peaks.length ? Math.max(...peaks) : null,
    };
  });
  if (!mine) throw new Error('race: nobody was timed');
  const fooled = new Set(theirs.flatMap((r) => r.wrong.map((w) => w.at)));
  if (lines) for (const c of hidden.filter((h) => fooled.has(short(h))).slice(0, 5)) appendFileSync(kept, `${text(c)}\n`);
  return {
    race: spec.name, at: new Date().toISOString(), judge, today: mine, rivals: theirs, verdict: decide(judge, mine, theirs), broken, counted,
    ...spec.freeErrors ? { freeErrors: spec.freeErrors } : {},
  };
}

/** The kept cases first, then made ones that anybody can repeat, then the hidden ones of this race. */
function questions(spec: Race, folder: string, rng: SeededRng): { cases: readonly Case[]; hidden: readonly Case[]; kept: string } {
  const kept = join(folder, 'cases.jsonl'), make = spec.make, open = new SeededRng(1);
  const saved = (existsSync(kept) ? readFileSync(kept, 'utf8') : '').split('\n').filter(Boolean).map((l): Case => {
    const v = parseJson(l);
    if (!Array.isArray(v)) throw new Error(`race: not a case: ${l}`);
    return v;
  });
  const draw = (r: SeededRng, n: number): Case[] => (make ? Array.from({ length: n }, () => make(r)) : []);
  const made = draw(open, spec.made ?? 500), hidden = draw(rng, spec.hidden ?? 2000), cases = [...spec.cases ?? [], ...saved, ...made, ...hidden];
  if (cases.length === 0) throw new Error('race: no cases: give `cases`, `make` or a cases.jsonl');
  return { cases, hidden, kept };
}

/** Starts a server and waits until it says it is ready. What it returns ends it and all it started: asked first, then made to. */
async function start(cmd: readonly string[], ready: string, cwd: string, log: string): Promise<() => Promise<void>> {
  writeFileSync(log, '');
  const child = spawn('sh', ['-c', 'exec "$@" >"$0" 2>&1', log, ...cmd], { cwd, stdio: 'ignore', detached: true });
  let over = false;
  const ended = new Promise<void>((done) => { child.once('exit', () => { over = true; done(); }); });
  const stop = async (): Promise<void> => {
    endGroup(child.pid, 'SIGTERM');
    await Promise.race([ended, wait(1000, undefined, { ref: false })]);
    endGroup(child.pid, 'SIGKILL');
    // The signal is only sent here: on a busy machine the next server starts before this one is gone.
    for (const late = AbortSignal.timeout(10_000); groupLives(child.pid); await wait(5)) late.throwIfAborted();
  };
  const until = performance.now() + 30_000;
  for (let last = false; !last; await wait(10)) {
    last = over || performance.now() > until;
    if (readFileSync(log, 'utf8').includes(ready)) return stop;
  }
  await stop();
  throw new Error(`race: the server never said ${JSON.stringify(ready)}: ${readFileSync(log, 'utf8').slice(-400)}`);
}

const UNITS: readonly (readonly [number, string])[] = [[1e9, ' G'], [1e6, ' M'], [1e4, ' k']];
const many = (n: number): string => {
  const unit = UNITS.find(([from]) => n >= from);
  return unit ? `${(n / (unit[1] === ' k' ? 1e3 : unit[0])).toFixed(1)}${unit[1]}` : n.toFixed(n < 10 ? 1 : 0);
};

export function render(r: Report): string {
  const j = r.judge, row = (c: readonly string[]): string => c.map((x, i) => (i === 0 ? x.padEnd(16) : x.padStart(14))).join(' ').trimEnd();
  const out = [
    `race: ${r.race}`,
    `  ${j.cases} cases, ${j.hidden} of them hidden (seed ${j.seed}), ${j.laws} laws; ${j.seen} of ${j.planted} planted mistakes noticed, ${j.excused} excused`,
    ...j.missed.slice(0, 8).map((m) => `  missed ${m.file}:${m.line}: ${m.from} -> ${m.to}`),
    ...r.broken.map((b) => `  law broken, ${b}`), ...r.freeErrors ? [`  the wording of errors is not compared: ${r.freeErrors}`] : [], '',
    row(['', 'right', r.counted ? 'instructions' : 'ms processor', 'less work', 'by the clock', 'to start', 'memory']),
  ];
  for (const x of [r.today, ...r.rivals]) {
    const own = x === r.today, served = x.readyMs !== null, begin = x.start ? many(x.start) : '-';
    const ready = x.readyMs === null ? begin : `${(x.readyMs / 1000).toFixed(1)} s`, room = x.peakMb === null ? '-' : `${x.peakMb.toFixed(0)} MB`;
    out.push(row([
      x.name, own ? '-' : `${x.right}/${x.asked}`, served ? 'in its server' : many(x.each), own || served ? '-' : `${gain(x, r.today).toFixed(1)}x`,
      own ? '-' : `${median(x.clock).toFixed(1)}x`, ready, room,
    ]));
    for (const w of x.wrong.slice(0, 3)) out.push(`    wrong at ${w.at}`, `      today ${w.today}`, `      said  ${w.said}`);
  }
  const reasons = Object.entries(r.verdict.against).map(([name, why]) => `${name} cannot win: ${why}`);
  return [...out, '', ...reasons, r.verdict.winner ? `winner: ${r.verdict.winner}, ${r.verdict.why}` : `no winner: ${r.verdict.why}`].join('\n');
}
