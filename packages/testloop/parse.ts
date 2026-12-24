// The test loop's JSON boundary: package.json, cache entries, the hash store, the run memory and reporter events enter
// here and leave as typed values. Nothing else in the package calls JSON.parse; a malformed file reads as "absent".
import { existsSync, readFileSync } from 'node:fs';

export type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Parsed JSON, or null when the text is not JSON. */
function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export const readJson = (file: string): unknown => (existsSync(file) ? parseJsonText(readFileSync(file, 'utf8')) : null);

/** The package.json fields that change what resolves or runs. A version or script edit alone reaches no test: a test that
 *  reads package.json has it among its own inputs (import closure, trace, or the whole tree). */
const RESOLVING = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'overrides',
  'resolutions', 'engines', 'type', 'imports', 'exports', 'main', 'workspaces', 'packageManager'];
/** A manifest as every test sees it: a lockfile whole, package.json only its resolving fields; null text is absent. */
export function manifestCore(name: string, text: string | null): string {
  const pkg = text !== null && name === 'package.json' ? parseJsonText(text) : null;
  return isObj(pkg) ? JSON.stringify(RESOLVING.map((k) => [k, pkg[k] ?? null])) : text ?? 'absent';
}

const TEST_ARG = /\.test\.[cm]?[jt]sx?$/;
/** The globs node --test is handed: every test-file argument of scripts.test, or of scripts["test:node"] when
 *  scripts.test is siso-test itself (it names no globs; test:node keeps the plain node --test line). */
export function testGlobs(pkg: unknown): string[] {
  if (!isObj(pkg)) return [];
  const scripts = pkg['scripts'];
  if (!isObj(scripts)) return [];
  const globsOf = (line: string): string[] => (line.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((t) => t.replace(/^["']|["']$/g, '')).filter((t) => TEST_ARG.test(t));
  const own = globsOf(str(scripts['test']));
  return own.length ? own : globsOf(str(scripts['test:node']));
}

export type Kind = 'O' | 'D' | 'S' | 'X' | 'T';
const KINDS: ReadonlySet<string> = new Set(['O', 'D', 'S', 'X', 'T']);
/** O opened, D directory listed, S stat'ed, X exec'd (ftrace's vocabulary); T the whole tree (a graph-mode test that does I/O). */
export interface Input { readonly path: string; readonly kind: Kind }
export interface Entry {
  readonly file: string; readonly salt: string; readonly key: string; readonly mode: 'trace' | 'graph';
  readonly inputs: readonly Input[]; readonly states: readonly string[]; readonly ms: number; readonly tests: number;
}
export const ENTRY_SCHEMA = 'siso.test-cache/1';

export function parseEntry(v: unknown): Entry | null {
  if (!isObj(v) || v['schema'] !== ENTRY_SCHEMA) return null;
  const rawInputs = v['inputs'];
  const rawStates = v['states'];
  if (!Array.isArray(rawInputs) || !Array.isArray(rawStates) || rawInputs.length !== rawStates.length) return null;
  const inputs: Input[] = [];
  for (const i of rawInputs) {
    if (!isObj(i) || typeof i['path'] !== 'string' || !KINDS.has(str(i['kind']))) return null;
    inputs.push({ path: i['path'], kind: str(i['kind']) as Kind });
  }
  const mode = v['mode'] === 'trace' ? 'trace' : 'graph';
  return { file: str(v['file']), salt: str(v['salt']), key: str(v['key']), mode, inputs, states: rawStates.map(str), ms: num(v['ms']), tests: num(v['tests']) };
}

/** path -> [size, mtimeMs, ctimeMs, ino, sha256]: a file's hash, reused while its stat is unchanged. */
export type Stamp = readonly [number, number, number, number, string];
export function parseStamps(v: unknown): Map<string, Stamp> {
  const out = new Map<string, Stamp>();
  if (!isObj(v) || !isObj(v['files'])) return out;
  for (const [path, s] of Object.entries(v['files'])) {
    if (Array.isArray(s) && s.length === 5 && typeof s[4] === 'string') out.set(path, [num(s[0]), num(s[1]), num(s[2]), num(s[3]), s[4]]);
  }
  return out;
}

/** What earlier runs taught the runner, never a verdict: each file's last wall ms (the LPT schedule) and the files that
 *  cannot run under ftrace, with the tracer they exec themselves (it does not nest). */
export interface Memory { readonly timings: Map<string, number>; readonly untraced: Map<string, string> }
export const MEMORY_SCHEMA = 'siso.test-memory/1';
export function parseMemory(v: unknown): Memory {
  const timings = new Map<string, number>();
  const untraced = new Map<string, string>();
  if (isObj(v) && v['schema'] === MEMORY_SCHEMA) {
    if (isObj(v['timings'])) for (const [file, ms] of Object.entries(v['timings'])) if (typeof ms === 'number' && ms >= 0) timings.set(file, ms);
    if (isObj(v['untraced'])) for (const [file, tool] of Object.entries(v['untraced'])) if (typeof tool === 'string') untraced.set(file, tool);
  }
  return { timings, untraced };
}

/** One line of the reporter's NDJSON (reporter.ts). `file` is absolute, or '' when node did not attach one. */
export interface TestEvent {
  readonly t: 'pass' | 'fail' | 'out' | 'end'; readonly file: string; readonly name: string; readonly nesting: number;
  readonly suite: boolean; readonly ms: number; readonly skip: boolean; readonly todo: boolean; readonly msg: string;
}
export function parseEvents(ndjson: string): TestEvent[] {
  const out: TestEvent[] = [];
  for (const line of ndjson.split('\n')) {
    const v = line ? parseJsonText(line) : null;
    if (!isObj(v)) continue;
    const t = v['t'];
    if (t !== 'pass' && t !== 'fail' && t !== 'out' && t !== 'end') continue;
    out.push({ t, file: str(v['file']), name: str(v['name']), nesting: num(v['nesting']), suite: v['suite'] === true, ms: num(v['ms']), skip: v['skip'] === true, todo: v['todo'] === true, msg: str(v['msg']) });
  }
  return out;
}
