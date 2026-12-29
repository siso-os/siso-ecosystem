// Runtime isolation sentinel for shared --test-isolation=none runs (loaded via --import).
// Snapshots process.env keys+hashes (never printing env values), process.cwd(), and what every file shares: each property of
// globalThis, of the builtins on it (Date.now, Math.random) and of their prototypes, by name or symbol. At load it does so,
// then verifies at file boundaries (beforeEach) and run end (after), failing closed with the leaked key name only.
import { createHash } from 'node:crypto';
import { after, beforeEach } from 'node:test';

export interface ProcessSnapshot {
  readonly envHashes: ReadonlyMap<string, string>;
  readonly cwd: string;
  readonly shared: readonly SharedObject[];
}
type Holder = Parameters<typeof Reflect.ownKeys>[0];
/** One object that all files see, and its properties as they were. */
interface SharedObject { readonly of: Holder; readonly name: string; readonly props: ReadonlyMap<PropertyKey, PropertyDescriptor> }

const hashValue = (value: string): string => createHash('sha256').update(value).digest('hex');
// Capture the underlying env object at preload time (before env-trace-hook wraps process.env in a Proxy)
// so sentinel snapshots never trigger false env-enumeration marks while still observing every mutation.
const rawEnv = process.env;

const safeCwd = (): string => {
  try {
    return process.cwd();
  } catch {
    return '<deleted-cwd>';
  }
};

const isHolder = (x: unknown): x is Holder => (typeof x === 'object' && x !== null) || typeof x === 'function';
/** globalThis and the language's own builtins with their prototypes, found once at load, before any test file can replace one. */
const SHARED: readonly (readonly [name: string, of: Holder])[] = (() => {
  const out: [string, Holder][] = [['', globalThis]];
  const add = (name: string, of: unknown): void => { if (isHolder(of) && !out.some(([, known]) => known === of)) out.push([name, of]); };
  const named = `AbortController AbortSignal AggregateError Array ArrayBuffer Atomics BigInt Boolean Buffer DataView Date Error EvalError Event EventTarget
    FinalizationRegistry Function Intl Iterator JSON Map Math Number Object Promise Proxy RangeError ReferenceError Reflect RegExp Set SharedArrayBuffer
    String Symbol SyntaxError TextDecoder TextEncoder TypeError URIError URL URLSearchParams Uint8Array WeakMap WeakRef WeakSet console performance`;
  for (const name of named.split(/\s+/)) {
    const of: unknown = Reflect.get(globalThis, name);
    add(name, of);
    if (typeof of === 'function') add(`${name}.prototype`, Reflect.get(of, 'prototype'));
  }
  add('TypedArray', Object.getPrototypeOf(Uint8Array));
  add('TypedArray.prototype', Object.getPrototypeOf(Uint8Array.prototype));
  for (const name of ['DateTimeFormat', 'NumberFormat', 'Collator'] as const) add(`Intl.${name}.prototype`, Intl[name].prototype);
  return out;
})();
const propsOf = (of: Holder): Map<PropertyKey, PropertyDescriptor> => {
  const props = new Map<PropertyKey, PropertyDescriptor>();
  for (const key of Reflect.ownKeys(of)) {
    const prop = Reflect.getOwnPropertyDescriptor(of, key);
    if (prop !== undefined) props.set(key, prop);
  }
  return props;
};
/** Node puts these on globalThis itself at the first look at fetch: `.1` up to Node 22, `.2` too since 24. Only their arrival is no leak:
 *  one that is there and then replaced is told, and so is any other symbol. */
const fromNode = (key: PropertyKey): boolean => typeof key === 'symbol' && /^undici\.globalDispatcher\.\d+$/.test(Symbol.keyFor(key) ?? '');

/** Is this still what it was? Node replaces some getters by their value at the first look, and that is no change: the getter still gives it. */
function sameProp(of: Holder, was: PropertyDescriptor, now: PropertyDescriptor): boolean {
  const wasGet: unknown = Reflect.get(was, 'get'), nowGet: unknown = Reflect.get(now, 'get');
  if (typeof wasGet === 'function' && nowGet === undefined && 'value' in now) return Object.is(Reflect.apply(wasGet, of, []), now.value);
  return wasGet === nowGet && Reflect.get(was, 'set') === Reflect.get(now, 'set') && Object.is(was.value, now.value);
}
/** The properties of this object that were added, replaced or taken away. */
const changedKeys = ({ of, props }: SharedObject, now: ReadonlyMap<PropertyKey, PropertyDescriptor>): PropertyKey[] => [
  ...[...now.keys()].filter((key) => !props.has(key) && !(of === globalThis && fromNode(key))),
  ...[...props].filter(([key, was]) => {
    const is = now.get(key);
    return is === undefined || !sameProp(of, was, is);
  }).map(([key]) => key),
];

/** Capture process.env (keys + SHA-256 value hashes only), cwd, and the properties of every shared object. */
export function snapshotState(): ProcessSnapshot {
  const envHashes = new Map<string, string>();
  for (const [key, value] of Object.entries(rawEnv)) {
    if (value !== undefined) envHashes.set(key, hashValue(value));
  }
  return { envHashes, cwd: safeCwd(), shared: SHARED.map(([name, of]) => ({ of, name, props: propsOf(of) })) };
}

/** Return sorted names of leaked env keys, cwd drift, or changed globals and builtins (never values). */
export function diffSnapshots(before: ProcessSnapshot, now: ProcessSnapshot): string[] {
  const out: string[] = [];
  for (const key of new Set([...before.envHashes.keys(), ...now.envHashes.keys()])) {
    if (before.envHashes.get(key) !== now.envHashes.get(key)) out.push(`env ${key}`);
  }
  if (before.cwd !== now.cwd) out.push('cwd');
  for (const [i, was] of before.shared.entries()) {
    const is = now.shared[i];
    const holder = was.name === '' ? 'global ' : `builtin ${was.name}.`;
    if (is !== undefined) for (const key of changedKeys(was, is.props)) out.push(`${holder}${String(key)}`);
  }
  return out.toSorted();
}

function captureRestoreValues(): ReadonlyMap<string, string> {
  const raw = new Map<string, string>();
  for (const [k, v] of Object.entries(rawEnv)) if (v !== undefined) raw.set(k, v);
  return raw;
}

function restoreState(values: ReadonlyMap<string, string>, to: ProcessSnapshot): void {
  for (const k of Object.keys(rawEnv)) if (!values.has(k)) Reflect.deleteProperty(rawEnv, k);
  for (const [k, v] of values) if (rawEnv[k] !== v) Reflect.set(rawEnv, k, v);
  if (safeCwd() !== to.cwd) process.chdir(to.cwd);
  for (const one of to.shared) {
    for (const key of changedKeys(one, propsOf(one.of))) {
      const was = one.props.get(key);
      if (was === undefined) Reflect.deleteProperty(one.of, key);
      else Reflect.defineProperty(one.of, key, was);
    }
  }
}

/** Timers a file left running: they fire into the files after it. One without a claim on the process (unref) is not told. */
const timers = (): number => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
const later = setTimeout; // a test may replace the global one
let running = timers();
let held = false; // a leaked timer keeps the process from ending
/** The names of what changed since `was`, each running timer told once. */
function leaksSince(was: ProcessSnapshot): string[] {
  const before = running;
  running = timers();
  held ||= running > before;
  return [...diffSnapshots(was, snapshotState()), ...(running > before ? ['a running timer'] : [])];
}

const pristine = snapshotState();
const pristineValues = captureRestoreValues();
let base: ProcessSnapshot | null = null;
let currentFile: string | null = null;

/** Check current process state against the pristine snapshot; restore and throw on any leak. */
export function checkBoundary(nextFile: string | null, culprit: string | null = currentFile): void {
  if (base === null) {
    base = pristine;
    currentFile = nextFile;
    const loaded = leaksSince(pristine);
    if (loaded.length > 0) {
      restoreState(pristineValues, pristine);
      throw new Error(`pure-sentinel: module load leaked ${loaded.join(', ')} into shared process`);
    }
    return;
  }
  const leaked = leaksSince(base);
  currentFile = nextFile;
  if (leaked.length > 0) {
    restoreState(pristineValues, base);
    throw new Error(`pure-sentinel: ${culprit ?? 'previous test file'} leaked ${leaked.join(', ')} into shared process`);
  }
}

beforeEach((t) => {
  const f = (t as { readonly filePath?: string }).filePath ?? null;
  if (base !== null && f === currentFile) return;
  checkBoundary(f);
});

after(() => {
  if (base === null) return;
  const leaked = leaksSince(base);
  if (held) later(() => process.exit(1), 500).unref(); // fires only while something holds the process open
  if (leaked.length === 0) return;
  restoreState(pristineValues, base);
  process.exitCode = 1;
  throw new Error(`pure-sentinel: ${currentFile ?? 'last test file'} leaked ${leaked.join(', ')} into shared process`);
});
