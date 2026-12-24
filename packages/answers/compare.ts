// compare: the old and the new version of one function, each given its own fresh copy of the same input, until the time is
// up. It says how many answers changed and makes the inputs that show it as small as it can. Runs in a worker of its own,
// so a version that never answers is ended from outside, and the input it hung on is in the shared list of choices.
import { inspect } from 'node:util';
import { Script } from 'node:vm';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { type Heard, type Making, maker, type Words } from './make.ts';
import type { Shape } from './shape.ts';

export interface Job {
  readonly was: string;
  readonly now: string;
  readonly wasTold: string;
  readonly nowTold: string;
  readonly placed: boolean;
  readonly inputs: readonly Shape[];
  readonly words: Words;
  readonly writes: boolean;
  readonly clock: boolean;
  readonly ms: number;
  readonly seed: number;
  readonly hangMs: number;
  readonly stopAtFirst?: boolean;
  readonly tame?: boolean;
}
export interface Example {
  readonly input: string;
  readonly was: string;
  readonly now: string;
  readonly odd: boolean;
  readonly after: number;
}
export interface Said {
  readonly tried: number;
  readonly changed: number;
  readonly plain: number;
  readonly zero: number;
  readonly threw: number;
  readonly level: number;
  readonly unsure: number;
  /** How many inputs came to the changed part of the code; undefined when that is no code of a function. */ readonly reached?: number | undefined;
  readonly first: number;
  readonly firstMs: number;
  readonly ms: number;
  readonly examples: readonly Example[];
  readonly hung?: string;
  readonly broken?: string;
  /** An input on which neither version answers: only small numbers were tried then. */ readonly tame?: string;
}
type Fn = (...a: unknown[]) => unknown;
interface Answer {
  readonly threw: boolean;
  readonly value: unknown;
  readonly args: readonly unknown[] | undefined;
}

/** The time both versions are told: an input like any other, never the machine's. */
const clock = { now: 0 },
  RealDate = Date;
const TOLD = {
  Date: class extends RealDate {
    constructor(...a: [] | [number]) {
      if (a.length) super(...a);
      else super(clock.now);
    }
    static override now(): number {
      return clock.now;
    }
    static override [Symbol.hasInstance](x: unknown): boolean {
      return x instanceof RealDate;
    }
  },
};
/** The code of the repo under test, as text of two versions: running it is what this tool is for. Never text from elsewhere. */
const load = (js: string, $$?: Ear): Fn => {
  const made = new Script(`(function ($$, Date) { "use strict";\n${js}\n})`).runInThisContext() as (ear: Ear | undefined, date: unknown) => Fn;
  return made($$, TOLD.Date);
};
/** What a version tells while it runs. `fresh` is set when a choice went a way, or as many times, as none before it. */
interface Ear {
  b(n: number, x: unknown): unknown;
  e(n: number, a: unknown, b: unknown): boolean;
  w(x: unknown): unknown;
  c(x?: unknown): unknown;
}
interface Listening {
  readonly ear: Ear;
  settle(): { fresh: boolean; came: boolean };
}
const HEARD = 400;
/** Never empty: a choice out of nothing would mean something else once there is something. */
const nothingHeard = (): Heard => ({ nums: [1], strs: ['b'] });
function listen(heard: Heard, tell: (x: string | number) => void): Listening {
  let came = false;
  const seen: number[] = [],
    now = new Map<number, number>(),
    strs = new Set<string>(),
    nums = new Set<number>();
  const word = (x: unknown): void => {
    if (typeof x === 'string') {
      if (x.length > 0 && x.length < 100 && strs.size < HEARD && !strs.has(x)) {
        strs.add(x);
        heard.strs.push(x);
        tell(x);
      }
    } else if (typeof x === 'number' && nums.size < HEARD && Number.isFinite(x) && !nums.has(x)) {
      nums.add(x);
      heard.nums.push(x);
      tell(x);
    }
  };
  const went = (at: number): void => {
    now.set(at, (now.get(at) ?? 0) + 1);
  };
  return {
    ear: {
      b: (n, x) => {
        went(n * 2 + (x ? 1 : 0));
        return x;
      },
      e: (n, a, b) => {
        const r = a === b;
        went(n * 2 + (r ? 1 : 0));
        if (!r && typeof a === typeof b) {
          word(a);
          word(b);
        }
        return r;
      },
      w: (x) => {
        word(x);
        return x;
      },
      c: (x) => {
        came = true;
        return x;
      },
    },
    settle: () => {
      let fresh = false;
      for (const [at, times] of now) {
        const bit = times < 4 ? times : times < 8 ? 4 : times < 32 ? 5 : 6;
        if (((seen[at] ?? 0) & (1 << bit)) === 0) {
          seen[at] = (seen[at] ?? 0) | (1 << bit);
          fresh = true;
        }
      }
      now.clear();
      const r = { fresh, came };
      came = false;
      return r;
    },
  };
}

const NO_ANSWER = new Error('its answer holds a function, and two functions cannot be compared');
export function same(a: unknown, b: unknown, zero = false, depth = 0): boolean {
  if (a === b) return a !== 0 || zero || Object.is(a, b);
  if (typeof a === 'function' && typeof b === 'function') throw NO_ANSWER;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return a !== a && b !== b;
  if (depth > 60) return inspect(a, { depth: 200 }) === inspect(b, { depth: 200 });
  const kind = Object.prototype.toString.call(a);
  if (kind !== Object.prototype.toString.call(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!same(a[i], b[i], zero, depth + 1)) return false;
    return true;
  }
  if (a instanceof Date && b instanceof Date) return Object.is(a.getTime(), b.getTime());
  if (a instanceof Map || a instanceof Set) return same([...(a as Iterable<unknown>)], [...(b as Iterable<unknown>)], zero, depth + 1);
  if (a instanceof Error && b instanceof Error) return a.name === b.name && a.message === b.message;
  if (kind !== '[object Object]') return inspect(a, { depth: 200 }) === inspect(b, { depth: 200 });
  const x = a as Record<string, unknown>,
    y = b as Record<string, unknown>,
    keys = Object.keys(x);
  if (keys.length !== Object.keys(y).length) return false;
  for (const k of keys) if (!Object.hasOwn(y, k) || !same(x[k], y[k], zero, depth + 1)) return false;
  return true;
}
const show = (v: unknown): string =>
  inspect(v, { depth: 8, breakLength: Number.POSITIVE_INFINITY, maxStringLength: 200, maxArrayLength: 40, sorted: false }).slice(0, 700);
/** Where two long answers part: the places that differ, each with what stands there. */
export function parts(a: unknown, b: unknown, at = ''): (readonly [at: string, was: string, now: string])[] {
  if (same(a, b, true)) return [];
  const list = Array.isArray(a) && Array.isArray(b) && a.length === b.length,
    plain = (x: unknown): x is Record<string, unknown> => Object.prototype.toString.call(x) === '[object Object]';
  if (!list && !(plain(a) && plain(b))) return [[at, show(a), show(b)]];
  const x = a as Record<string, unknown>,
    y = b as Record<string, unknown>;
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].flatMap((k) => {
    const on = list ? `${at}[${k}]` : `${at}.${k}`;
    return Object.hasOwn(x, k) && Object.hasOwn(y, k)
      ? parts(x[k], y[k], on)
      : [[on, Object.hasOwn(x, k) ? show(x[k]) : 'not there', Object.hasOwn(y, k) ? show(y[k]) : 'not there'] as const];
  });
}
/** The two answers in words: whole when they are short, else only where they part. */
function both(p: Answer, q: Answer, whole: (r: Answer) => string): [string, string] {
  const w: [string, string] = [whole(p), whole(q)];
  if (p.threw || q.threw || w[0].length + w[1].length < 160) return w;
  const left = same(p.value, q.value, true),
    at = left ? parts(p.args, q.args) : parts(p.value, q.value),
    more = at.length > 3 ? `, and ${at.length - 3} more` : '';
  return at[0]?.[0] === ''
    ? w
    : ([1, 2].map(
        (i) =>
          at
            .slice(0, 3)
            .map((x) => `${left ? 'left its input' : ''}${x[0]}: ${x[i]}`)
            .join(', ') + more,
      ) as [string, string]);
}

const CHOICES = 6000,
  TOO_BIG = new Error('an input that is too big');
const moment = (m: Making): number => [1_772_323_200_000, 0, 1_767_225_599_999, 1_774_746_000_000][m.pick(5)] ?? 1_600_000_000_000 + m.pick(2 ** 31 - 1) * 200;
/** One input, made from the choices in `list` from 2 on; `list[0]` is how many there are, `list[1]` which version is at work. */
function replay(
  make: readonly ((m: Making) => unknown)[],
  list: Int32Array,
  n: number,
  level: number,
  heard: Heard,
  timed: boolean,
): { args: unknown[]; odd: boolean } {
  let i = 0;
  const m: Making = {
    pick: (k) => {
      const c = i < n ? (list[2 + i] ?? 0) : 0;
      i++;
      return c < k ? c : c % k;
    },
    level,
    odd: false,
    depth: 0,
    nums: [],
    strs: [],
    heard,
  };
  if (timed) clock.now = moment(m);
  return { args: make.map((f) => f(m)), odd: m.odd };
}

function compare(job: Job, list: Int32Array = new Int32Array(CHOICES + 2), tell: (x: string | number) => void = () => undefined): Said {
  const heard = nothingHeard();
  const make = job.inputs.map((s) => maker(s, job.words, job.tame));
  const l = listen(heard, tell);
  let was = load(job.wasTold, l.ear),
    now = load(job.nowTold, l.ear),
    reached = 0;
  l.settle(); // what it did while it was loaded
  let at = 0; // the level at work, for whoever watches from outside
  const ask = (f: Fn, args: unknown[], version: number): Answer => {
    list[1] = version + 10 * at;
    try {
      const value = f(...args);
      list[1] = 0;
      return { threw: false, value, args: job.writes ? args : undefined };
    } catch (e) {
      list[1] = 0;
      return { threw: true, value: e instanceof Error ? `${e.name}: ${e.message}` : e, args: undefined };
    }
  };
  // Running out of stack is not an answer: how deep is too deep depends on the machine.
  const deep = (a: Answer): boolean => a.threw && typeof a.value === 'string' && a.value.startsWith('RangeError: Maximum call stack');
  const agree = (a: Answer, b: Answer, zero = false): boolean =>
    a.threw === b.threw && same(a.value, b.value, zero) && (a.args === b.args || same(a.args, b.args, zero));
  const t0 = performance.now();
  let big = 0,
    tried = 0,
    changed = 0,
    plain = 0,
    zero = 0,
    threw = 0,
    unsure = 0,
    first = 0,
    firstMs = 0,
    level = 0;
  const kept: { choices: number[]; level: number; odd: boolean; after: number }[] = [];
  const one = (pick: Making['pick'], lv: number): void => {
    let n = 0;
    at = lv;
    const m: Making = {
      pick: (k) => {
        if (n >= CHOICES) throw TOO_BIG;
        const c = pick(k);
        list[2 + n++] = c;
        return c;
      },
      level: lv,
      odd: false,
      depth: 0,
      nums: [],
      strs: [],
      heard,
    };
    let args: unknown[];
    try {
      if (job.clock) clock.now = moment(m);
      args = make.map((f) => f(m));
    } catch (e) {
      if (e !== TOO_BIG) throw e;
      big++;
      return;
    } // a type that holds itself can grow without end
    list[0] = n;
    const a = ask(was, args, 1),
      b = ask(now, replay(make, list, n, lv, heard, job.clock).args, 2);
    tried++;
    if (a.threw && b.threw) threw++;
    if (agree(a, b)) return;
    if (deep(a) || deep(b)) {
      unsure++;
      return;
    }
    if (agree(a, b, true)) {
      zero++;
      return;
    }
    changed++;
    if (!m.odd) plain++;
    if (!first) {
      first = tried;
      firstMs = Math.round(performance.now() - t0);
    }
    if (kept.length < 40 || (!m.odd && kept.filter((k) => !k.odd).length < 40))
      kept.push({ choices: [...list.subarray(2, 2 + n)], level: lv, odd: m.odd, after: tried });
  };
  // Small inputs to the end: every list of choices in turn, with more plain values at each level.
  const smallEnd = t0 + job.ms * 0.3;
  const found = (): boolean => job.stopAtFirst === true && plain > 0;
  small: for (let lv = 1; lv <= 8; lv++) {
    const chosen: number[] = [],
      of: number[] = [];
    let count = 0,
      left = true;
    while (left) {
      let i = 0;
      one((k) => {
        if (i === chosen.length) {
          chosen.push(0);
          of.push(k);
        }
        return chosen[i++] ?? 0;
      }, lv);
      if (l.settle().came) reached++;
      chosen.length = of.length = i;
      while (chosen.length && (chosen.at(-1) ?? 0) + 1 >= (of.at(-1) ?? 0)) {
        chosen.pop();
        of.pop();
      }
      left = chosen.length > 0;
      if (!left) continue;
      if (found()) break small;
      chosen[chosen.length - 1] = (chosen.at(-1) ?? 0) + 1;
      if ((++count & 63) === 0 && performance.now() > (lv === 1 ? smallEnd : Math.min(smallEnd, t0 + (job.ms * 0.3 * (lv + 1)) / 9 + job.ms * 0.1)))
        break small;
    }
    level = lv;
  }
  let a = job.seed | 0,
    b = 0x9e3779b9 | 0,
    c = 0x243f6a88 | 0,
    d = 1;
  const rand = (): number => {
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
  for (let i = 0; i < 20; i++) rand();
  // Random ones, and in turn an input that went a new way with a few of its choices made again.
  const corpus: number[][] = [],
    near: number[][] = [],
    any = (k: number): number => Math.floor(rand() * k);
  while (performance.now() - t0 < job.ms && !found())
    for (let i = 0; i < 32; i++) {
      const pool = near.length && any(2) ? near : corpus,
        from = pool.length && any(3) ? pool[any(2) ? any(pool.length) : pool.length - 1 - any(Math.min(8, pool.length))] : undefined;
      if (!from) one(any, 0);
      else {
        const ch = [...from];
        for (let e = 1 + any(4); e > 0; e--) {
          const spot = any(ch.length + 1),
            how = any(6);
          if (how < 3) ch[spot] = any(2) ? any(12) : any(2 ** 31 - 1);
          else if (how === 3) ch.splice(spot, 1 + any(4));
          else if (how === 4) ch.splice(spot, 0, ...Array.from({ length: 1 + any(4) }, () => any(12)));
          else {
            const other = corpus[any(corpus.length)] ?? ch,
              o = any(other.length + 1);
            ch.splice(spot, any(8), ...other.slice(o, o + any(24)));
          }
        }
        let j = 0;
        one((k) => {
          const had = ch[j++];
          return had === undefined ? any(k) : had < k ? had : had % k;
        }, 0);
      }
      const { fresh, came } = l.settle();
      if (came) reached++;
      if (fresh || (came && near.length < 64)) {
        const ch = [...list.subarray(2, 2 + (list[0] ?? 0))];
        if (fresh && corpus.length < 4000) corpus.push(ch);
        if (came && near.length < 4000) near.push(ch);
      }
    }
  if (tried === 0) throw new Error(`no input could be made (${big} grew too big)`);
  const ms = Math.round(performance.now() - t0);
  // The plainest first, each made smaller for a moment, and then asked again of two versions loaded afresh.
  was = load(job.was);
  now = load(job.now);
  const differs = (ch: readonly number[], lv: number, plainOnly: boolean): boolean => {
    for (let i = 0; i < ch.length; i++) list[2 + i] = ch[i] ?? 0;
    at = lv;
    list[0] = ch.length;
    let x: { args: unknown[]; odd: boolean };
    try {
      x = replay(make, list, ch.length, lv, heard, job.clock);
    } catch {
      return false;
    }
    if (plainOnly && x.odd) return false;
    const p = ask(was, x.args, 1),
      q = ask(now, replay(make, list, ch.length, lv, heard, job.clock).args, 2);
    return !deep(p) && !deep(q) && !agree(p, q, true);
  };
  const examples: (Example & { size: number })[] = [],
    shrinkEnd = performance.now() + Math.min(1500, job.ms / 2);
  const order = [...kept].toSorted((x, y) => Number(x.odd) - Number(y.odd) || x.choices.length - y.choices.length).slice(0, 12);
  for (const k of order) {
    let ch = k.choices;
    if (!differs(ch, k.level, !k.odd)) {
      unsure++;
      continue;
    }
    const end = Math.min(shrinkEnd, performance.now() + 250);
    for (let better = true; better && performance.now() < end;) {
      better = false;
      const left = (): boolean => performance.now() < end;
      const attempt = (next: number[]): boolean => {
        if (differs(next, k.level, !k.odd)) {
          ch = next;
          better = true;
          return true;
        }
        return false;
      };
      for (let size = Math.max(16, ch.length >> 1); size >= 1; size >>= 1)
        for (let i = 0; left() && i + size <= ch.length;) if (!attempt([...ch.slice(0, i), ...ch.slice(i + size)])) i += Math.max(1, size >> 1);
      for (let i = 0; left() && i < ch.length; i++) {
        const v = ch[i] ?? 0;
        if (v === 0) continue;
        if (attempt(ch.with(i, 0))) continue;
        for (let lo = 0, hi = v; left() && hi - lo > 1;) {
          const mid = (lo + hi) >> 1;
          if (attempt(ch.with(i, mid))) hi = mid;
          else lo = mid;
        }
      }
    }
    differs(ch, k.level, false);
    was = load(job.was);
    now = load(job.now);
    const x = replay(make, list, ch.length, k.level, heard, job.clock),
      p = ask(was, x.args, 1),
      q = ask(now, replay(make, list, ch.length, k.level, heard, job.clock).args, 2);
    if (agree(p, q, true)) {
      unsure++;
      continue;
    } // only after other calls: the function keeps something between them
    const input =
      make.length === 0
        ? '(nothing)'
        : replay(make, list, ch.length, k.level, heard, job.clock).args.map(show).join(', ') +
          (job.clock ? ` at ${new RealDate(clock.now).toISOString()}` : '');
    const said = (r: Answer): string =>
      (r.threw ? `threw ${show(r.value)}` : show(r.value)) +
      (job.writes && !same(r.args, replay(make, list, ch.length, k.level, heard, job.clock).args, true)
        ? ` and left its input as ${(r.args ?? []).map(show).join(', ')}`
        : '');
    const [before, after] = both(p, q, said);
    if (!examples.some((e) => e.input === input)) examples.push({ input, was: before, now: after, odd: k.odd, after: k.after, size: input.length });
  }
  const out: Example[] = [],
    seen = new Set<string>();
  for (const e of examples.toSorted((x, y) => Number(x.odd) - Number(y.odd) || x.size - y.size)) {
    const kind = `${e.was} ${e.now}`;
    if (!seen.has(kind)) {
      seen.add(kind);
      out.push({ input: e.input, was: e.was, now: e.now, odd: e.odd, after: e.after });
    }
  }
  // A difference that no input shows again, asked of both versions afresh, is not claimed.
  if (changed && !out.length)
    return {
      tried,
      changed: 0,
      plain: 0,
      zero,
      threw,
      level,
      unsure: unsure + changed,
      reached: job.placed ? reached : undefined,
      first: 0,
      firstMs: 0,
      ms,
      examples: [],
    };
  return { tried, changed, plain, zero, threw, level, unsure, reached: job.placed ? reached : undefined, first, firstMs, ms, examples: out.slice(0, 3) };
}

const NONE: Said = { tried: 0, changed: 0, plain: 0, zero: 0, threw: 0, level: 0, unsure: 0, first: 0, firstMs: 0, ms: 0, examples: [] };
/** One input on which one version gave no answer, asked again of a single version, alone and without the counting. */
interface Probe {
  readonly job: Job;
  readonly version: number;
  readonly list: Int32Array;
  readonly level: number;
  readonly heard: Heard;
}
const makers = (job: Job): ((m: Making) => unknown)[] => job.inputs.map((s) => maker(s, job.words, job.tame));
function answered(probe: Probe): Promise<boolean> {
  return new Promise((done) => {
    const w = new Worker(new URL(import.meta.url), { workerData: { probe }, resourceLimits: { maxOldGenerationSizeMb: 700 } });
    let timer: NodeJS.Timeout | undefined;
    const end = (yes: boolean): void => {
      clearTimeout(timer);
      void w.terminate();
      done(yes);
    };
    w.on('message', (x: string) => {
      if (x === 'asking')
        timer = setTimeout(() => {
          end(false);
        }, probe.job.hangMs);
      else end(true);
    });
    w.on('error', () => {
      end(true);
    });
  });
}

/** `compare` in a worker, ended when one call takes longer than `hangMs`. That is a change only when the other version does
 *  answer there; when neither does, both are tried once more with small numbers only. */
export async function compareApart(job: Job): Promise<Said> {
  const r = await watched(job);
  if (!('stuck' in r)) return r;
  const { stuck, list, level, heard } = r,
    [was, now] = await Promise.all([1, 2].map((version) => answered({ job, version, list, level, heard })));
  const input = replay(makers(job), list, list[0] ?? 0, level, heard, job.clock)
    .args.map(show)
    .join(', ');
  if (was !== now) return { ...NONE, hung: `the ${was ? 'new' : 'old'} version gave no answer within ${job.hangMs} ms on ${input}` };
  if (was) return { ...NONE, broken: `the ${stuck === 1 ? 'old' : 'new'} version was too slow on ${input}` };
  if (job.tame) return { ...NONE, broken: `neither version gives an answer within ${job.hangMs} ms on ${input}` };
  const again = await compareApart({ ...job, tame: true });
  return again.broken ? again : { ...again, tame: input };
}

function watched(job: Job): Promise<Said | { stuck: number; list: Int32Array; level: number; heard: Heard }> {
  const shared = new Int32Array(new SharedArrayBuffer((CHOICES + 2) * 4));
  return new Promise((done) => {
    const w = new Worker(new URL(import.meta.url), { workerData: { job, shared }, resourceLimits: { maxOldGenerationSizeMb: 700 } });
    let last = '',
      stuck = 0;
    const heard = nothingHeard();
    const late = performance.now() + job.ms * 2 + job.hangMs + 10_000;
    const end = (s: Parameters<typeof done>[0]): void => {
      clearInterval(timer);
      void w.terminate();
      done(s);
    };
    const timer = setInterval(() => {
      if (performance.now() > late) {
        end({ ...NONE, broken: 'no answer in time from the run itself' });
        return;
      }
      const who = shared[1] ?? 0,
        key = who ? `${who}:${shared[0]}:${shared.slice(2, 2 + Math.min(shared[0] ?? 0, CHOICES)).join()}` : '';
      if (!who || key !== last) {
        last = key;
        stuck = 0;
        return;
      }
      stuck += 250;
      if (stuck >= job.hangMs) end({ stuck: who % 10, list: shared.slice(), level: Math.floor(who / 10), heard });
    }, 250);
    w.on('message', (s: Said | string | number) => {
      if (typeof s === 'string') heard.strs.push(s);
      else if (typeof s === 'number') heard.nums.push(s);
      else end(s);
    });
    w.on('error', (e) => {
      end({ ...NONE, broken: e instanceof Error ? e.message : String(e) });
    });
  });
}

const given = workerData as { job?: Job; shared?: Int32Array; probe?: Probe } | null,
  port = isMainThread ? null : parentPort;
if (port && given?.job && given.shared)
  port.postMessage(
    compare(given.job, given.shared, (x) => {
      port.postMessage(x);
    }),
  );
else if (port && given?.probe) {
  const { job, version, list, level, heard } = given.probe,
    f = load(version === 1 ? job.was : job.now),
    { args } = replay(makers(job), list, list[0] ?? 0, level, heard, job.clock);
  port.postMessage('asking');
  // An exception is an answer too.
  let how = 'answered';
  try {
    f(...args);
  } catch {
    how = 'threw';
  }
  port.postMessage(how);
}
