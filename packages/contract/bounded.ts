import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { invariant } from './assert.ts';

/**
 * How many workers a limit means: a whole number from 1 to 256, never above what was asked. A limit that is no number is 1.
 * NaN once meant no worker at all, so nothing ran and the map resolved to an empty, green list.
 *
 * @ensures Number.isInteger(result) && result >= 1 && result <= 256
 * @ensures !(limit >= 1) || result <= limit
 */
function workersFor(limit: number): number {
  return Math.max(1, Math.min(Math.floor(limit) || 1, 256));
}

// mapBounded: Promise.all with a ceiling. At most `limit` calls of fn run at once; results keep the input order; the
// first rejection rejects the whole map (the other workers stop taking new items). This is the one sanctioned way to
// fan out over a computed list (gates v2 async/unbounded-promise, ast-grep ban-unbounded-promise-all).
export async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const width = workersFor(limit);
  const out: R[] = [];
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    const i = next;
    next += 1;
    if (failed || i >= items.length) return;
    try {
      out[i] = await fn(items[i] as T, i);
    } catch (error) {
      failed = true;
      throw error;
    }
    return worker();
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, () => worker()));
  return out;
}

interface Core { readonly memory: { readonly buffer: ArrayBuffer }; room(n: number): number; ask(at: number, n: number): bigint }
/** What we use of the global `WebAssembly`: Node's types leave it out. */
interface Wasm {
  readonly Module: new (bytes: Uint8Array) => unknown;
  readonly Instance: new (module: unknown, imports: Readonly<Record<string, never>>) => { readonly exports: unknown };
}
const isWasm = (x: unknown): x is Wasm => typeof x === 'object' && x !== null && 'Module' in x && 'Instance' in x;
const isCore = (x: unknown): x is Core => typeof x === 'object' && x !== null && 'room' in x && 'ask' in x && 'memory' in x;
/** Nobody frees an answer inside WebAssembly, and its memory never shrinks. So a core that grew past this is let go with all it holds. */
const ROOM = 4 * 1024 * 1024;
/** A rule that is proved in Rattle, asked where it stands: `file` reads what formal/wasm-core.sh made of its source, once, at the first question.
 *  A core keeps nothing from one question to the next, so a new one of the same module answers the same. */
export function provedCore(file: () => Uint8Array): (question: ArrayLike<number>) => Uint8Array {
  let start: (() => Core) | undefined, core: Core | undefined;
  const load = (): (() => Core) => {
    const wasm: unknown = Reflect.get(globalThis, 'WebAssembly');
    invariant(isWasm(wasm), 'this Node has no WebAssembly');
    const module = new wasm.Module(file());
    return () => {
      const { exports } = new wasm.Instance(module, {});
      invariant(isCore(exports), 'this file is not a proved core');
      return exports;
    };
  };
  return (question) => {
    const now = core ??= (start ??= load())();
    const at = now.room(question.length);
    new Uint8Array(now.memory.buffer, at, question.length).set(question);
    const said = now.ask(at, question.length);
    const answer = new Uint8Array(now.memory.buffer, Number(said >> 32n), Number(said & 0xffffffffn)).slice();
    if (now.memory.buffer.byteLength > ROOM) core = undefined;
    return answer;
  };
}
/** `n` in so many bytes, the low one first: how a core is asked, and how it answers. */
export const lowFirst = (n: number, bytes: number): number[] => Array.from({ length: bytes }, (_, k) => Math.floor(n / 256 ** k) % 256);

/** One of `count` CI shards, `index` 1-based: the `i/n` a matrix job passes as --shard. */
export interface Shard { readonly index: number; readonly count: number }
/** formal/shard-core's own answer, 1 or 0, for every index and count up to 65; above that nothing changes any more. */
let there: Uint8Array | undefined;
function isShard({ index, count }: Shard): boolean {
  there ??= readFileSync(join(import.meta.dirname, '../formal/shard-core/there.bin'));
  return Number.isInteger(index) && Number.isInteger(count) && there[Math.min(index, 65) * 66 + Math.min(count, 65)] === 1;
}
/** `i/n` with 1 <= i <= n <= 64 as a Shard, else null (`0/2`, `3/2`, `1/0` and anything not `i/n`). */
export function parseShard(s: string): Shard | null {
  const m = /^([1-9]\d*)\/([1-9]\d*)$/.exec(s), shard = { index: Number(m?.[1]), count: Number(m?.[2]) };
  return isShard(shard) ? shard : null;
}
const askShards = provedCore(() => readFileSync(join(import.meta.dirname, '../formal/shard-core/shard.wasm')));
/** The items shard `index` of `count` owns: heaviest first, each to the lightest shard (ties: the earlier item, the lower
 *  shard), so the n shards split the list with no item in two, none left out, and loads close. Unweighted: every nth. */
export function inShard<T>(items: readonly T[], shard: Shard, weight: (t: T) => number = () => 1): T[] {
  invariant(isShard(shard) && items.length < 65_536, `no shard ${shard.index}/${shard.count} of ${items.length} items`);
  const most = Math.floor(1e12 / items.length); // the core shares out no more than 10^12 together
  const weights = items.flatMap((t) => lowFirst(Math.min(most, Math.max(0, Math.round(weight(t))) || 0), 5));
  const on = askShards([1, shard.count, ...lowFirst(items.length, 2), ...weights]);
  invariant(on.length === items.length, 'shard-core did not take the question');
  return items.filter((_, k) => on[k] === shard.index);
}
