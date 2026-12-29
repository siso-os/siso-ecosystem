// Runtime isolation sentinel for shared --test-isolation=none runs (loaded via --import).
// Snapshots process.env keys+hashes (never printing env values), process.cwd(), and globalThis keys at load,
// then verifies at file boundaries (beforeEach) and run end (after), failing closed with the leaked key name only.
import { createHash } from 'node:crypto';
import { after, beforeEach } from 'node:test';

export interface ProcessSnapshot {
  readonly envHashes: ReadonlyMap<string, string>;
  readonly cwd: string;
  readonly globals: ReadonlySet<string>;
}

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

/** Capture process.env (keys + SHA-256 value hashes only), cwd, and globalThis own property names. */
export function snapshotState(): ProcessSnapshot {
  const envHashes = new Map<string, string>();
  for (const [key, value] of Object.entries(rawEnv)) {
    if (value !== undefined) envHashes.set(key, hashValue(value));
  }
  return { envHashes, cwd: safeCwd(), globals: new Set(Object.getOwnPropertyNames(globalThis)) };
}

/** Return sorted names of leaked env keys, cwd drift, or globalThis mutations (never env values). */
export function diffSnapshots(before: ProcessSnapshot, now: ProcessSnapshot): string[] {
  const out: string[] = [];
  for (const key of new Set([...before.envHashes.keys(), ...now.envHashes.keys()])) {
    if (before.envHashes.get(key) !== now.envHashes.get(key)) out.push(`env ${key}`);
  }
  if (before.cwd !== now.cwd) out.push('cwd');
  for (const g of now.globals) if (!before.globals.has(g)) out.push(`global ${g}`);
  for (const g of before.globals) if (!now.globals.has(g)) out.push(`global ${g}`);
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
  for (const g of Object.getOwnPropertyNames(globalThis)) if (!to.globals.has(g)) Reflect.deleteProperty(globalThis, g);
}

/** Loaded with this query, the sentinel also tells timers a file left running. The suite's own shards do not ask. */
const watchTimers = import.meta.url.includes('?timers');
const timers = (): number => (watchTimers ? process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length : 0);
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
  if (held) setTimeout(() => process.exit(1), 500).unref(); // fires only while something holds the process open
  if (leaked.length === 0) return;
  restoreState(pristineValues, base);
  process.exitCode = 1;
  throw new Error(`pure-sentinel: ${currentFile ?? 'last test file'} leaked ${leaked.join(', ')} into shared process`);
});
