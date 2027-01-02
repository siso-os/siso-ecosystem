// The Rust scanners when they are here and proved, and the TypeScript ones when they are not, with the reason said out loud.
// A tool that is missing is no fault: the fallback answers. A tool that is there and wrong (damaged, another program, another version, older
// than its source, a failed run) throws: a check that quietly used it, or quietly went round it, would be green for no reason.
// The digest list is the one bin/siso-hydrate-native.ts writes and packages/host/native-bin.api.ts reads. That module stands a layer above
// this one, so it is not imported here; native-accel.test.ts holds the two to the same tools, variables and answers.
import { execFile, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { sha256 } from '../contract/contract.api.ts';
import { nativeBinDirs } from './native-dirs.api.ts';

/** Each crate, and the variable that names its binary. */
export const NATIVE_ACCEL_TOOLS = Object.freeze({
  'siso-fast-gates': 'SISO_FAST_GATES_BIN',
  'siso-fast-cas': 'SISO_FAST_CAS_BIN',
  'siso-sqlcheck': 'SISO_SQLCHECK',
  'siso-seam-xray': 'SISO_SEAM_XRAY_BIN',
  'siso-leak-scan': 'SISO_LEAK_SCAN_BIN',
});
export type NativeAccelTool = keyof typeof NATIVE_ACCEL_TOOLS;
const TOOLS = Object.keys(NATIVE_ACCEL_TOOLS) as readonly NativeAccelTool[];

export interface NativeAccelOptions {
  /** This binary and no other; before the tool's variable. */
  readonly binary?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly repoRoot?: string;
  readonly home?: string;
  /** The digest the binary must have, whatever a list beside it says. */
  readonly expectedSha256?: string;
}
/** What the trust rests on. `named`: the caller or a variable chose it. `pinned`: its digest is listed. `version`: it says the crate's version.
 *  `built`: cargo made it here after the last change of its source. */
export type NativeTrust = 'named' | 'pinned' | 'version' | 'built';
export interface NativeFound {
  readonly found: true; readonly tool: NativeAccelTool; readonly path: string; readonly sha256: string; readonly trust: NativeTrust;
  /** null: the crate has no --version (today only siso-seam-xray has); it answered with its own name. */
  readonly version: string | null;
}
export interface NativeMissing { readonly found: false; readonly tool: NativeAccelTool; readonly reason: string }
export type NativeResolution = NativeFound | NativeMissing;

/** A binary that is there and must not be used, or a run of it that broke. */
export class NativeToolError extends Error {
  override readonly name = 'NativeToolError';
  readonly tool: NativeAccelTool;
  constructor(tool: NativeAccelTool, what: string) { super(`${tool}: ${what}`); this.tool = tool; }
}
const saying = (e: unknown): string => e instanceof Error ? e.message : String(e);

/** The digest a list beside the binary has for it; undefined without a list. A list that does not name it exactly once is a fault. */
function pinBeside(tool: NativeAccelTool, path: string): string | undefined {
  const list = join(dirname(path), 'checksums.sha256');
  if (!existsSync(list)) return undefined;
  const pins: string[] = [];
  for (const line of readFileSync(list, 'utf8').split(/\r?\n/)) {
    if (/^\s*(?:#|$)/.test(line)) continue;
    const row = /^([\da-f]{64})\s+\*?(?:\.\/)?(.+)$/i.exec(line);
    if (row === null) throw new NativeToolError(tool, `${list} has a line that is no digest`);
    if (row[2] === basename(path)) pins.push((row[1] ?? '').toLowerCase());
  }
  if (pins.length !== 1) throw new NativeToolError(tool, `${list} names ${basename(path)} ${String(pins.length)} times, not once`);
  return pins[0];
}

/** What a binary said to --version, kept while its bytes are the same. */
const said = new Map<string, string | null>();
/** Its version, or null when it answers in its own name that it knows no such option. Any other answer is another program, or a broken one. */
function askVersion(tool: NativeAccelTool, path: string, digest: string, env: NodeJS.ProcessEnv): string | null {
  const key = `${tool}\0${path}\0${digest}`, known = said.get(key);
  if (known !== undefined) return known;
  const r = spawnSync(path, ['--version'],
    { encoding: 'utf8', env: { ...env, TZ: 'UTC' }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, maxBuffer: 1 << 20 });
  if (r.error) throw new NativeToolError(tool, `${path} does not start: ${r.error.message}`);
  const version = r.status === 0 ? new RegExp(`^${tool} (\\d+\\.\\d+\\.\\d+\\S*)\\s*$`).exec(r.stdout)?.[1] : undefined;
  if (version === undefined && !(r.status === 2 && r.stderr.startsWith(`${tool}: `))) {
    throw new NativeToolError(tool, `${path} does not answer --version as ${tool} does (exit ${String(r.status ?? r.signal)})`);
  }
  said.set(key, version ?? null);
  return version ?? null;
}

/** The version in the crate's Cargo.toml; undefined where the source is not here, as in an installed package. */
function crateVersion(crate: string): string | undefined {
  const toml = join(crate, 'Cargo.toml');
  return existsSync(toml) ? /^version\s*=\s*"([^"]+)"/m.exec(readFileSync(toml, 'utf8'))?.[1] : undefined;
}
/** The newest change of what the crate is built from. */
function lastChange(crate: string): number {
  const src = join(crate, 'src');
  const files = [join(crate, 'Cargo.toml'), join(crate, 'Cargo.lock'), join(crate, 'build.rs'),
    ...(existsSync(src) ? readdirSync(src, { recursive: true, encoding: 'utf8' }).map((f) => join(src, f)) : [])];
  return Math.max(0, ...files.map((f) => statSync(f, { throwIfNoEntry: false })?.mtimeMs ?? 0));
}

type Place = 'named' | 'cargo' | 'elsewhere';
function verified(tool: NativeAccelTool, path: string, place: Place, crate: string, o: NativeAccelOptions): NativeFound {
  const fail = (what: string): never => { throw new NativeToolError(tool, what); };
  if (statSync(path, { throwIfNoEntry: false })?.isFile() !== true) fail(`${path} is not a file`);
  try { accessSync(path, constants.X_OK); } catch { fail(`${path} is not executable`); }
  const digest = sha256(readFileSync(path)), beside = pinBeside(tool, path);
  for (const pin of [o.expectedSha256?.toLowerCase(), beside]) if (pin !== undefined && pin !== digest) fail(`SHA-256 mismatch for ${path}`);
  if (place === 'cargo' && lastChange(crate) > statSync(path).mtimeMs) fail(`${path} is older than its source: build it again with cargo build --release`);
  const version = askVersion(tool, path, digest, o.env ?? process.env), want = crateVersion(crate);
  if (version !== null && want !== undefined && version !== want) fail(`${path} is version ${version}, the crate is ${want}: build it again`);
  const pinned = o.expectedSha256 !== undefined || beside !== undefined;
  const trust: NativeTrust | undefined = pinned ? 'pinned' : place === 'named' ? 'named' : place === 'cargo' ? 'built'
    : version !== null && want !== undefined ? 'version' : undefined;
  if (trust === undefined) {
    return fail(`nothing vouches for ${path}: list its digest in checksums.sha256 beside it (bin/siso-hydrate-native.ts does), `
      + `or name it in ${NATIVE_ACCEL_TOOLS[tool]}`);
  }
  return { found: true, tool, path, sha256: digest, trust, version };
}

/**
 * The binary to use, or why there is none. Looks at: `binary`; the tool's variable; then, unless SISO_NATIVE_OFF is 1, SISO_ECOSYSTEM_NATIVE_DIR;
 * SISO_NATIVE_BIN_DIR or without it the two caches of this machine; crates/<tool>/target/release; PATH. The first that is there must be right: one that is not throws,
 * and no later place is tried. A digest shows that a cached binary is whole, not that its source is still the one here.
 */
export function resolveNativeTool(tool: NativeAccelTool, o: NativeAccelOptions = {}): NativeResolution {
  const env = o.env ?? process.env, named = o.binary ?? env[NATIVE_ACCEL_TOOLS[tool]];
  const crate = join(o.repoRoot ?? resolve(import.meta.dirname, '../..'), 'crates', tool);
  if (named !== undefined && named !== '') return verified(tool, resolve(named), 'named', crate, o);
  if (env['SISO_NATIVE_OFF'] === '1') return { found: false, tool, reason: 'SISO_NATIVE_OFF is 1' };
  const cache = join(o.home ?? homedir(), '.cache'), caches = nativeBinDirs(env, [join(cache, 'siso/native'), join(cache, 'siso-ecosystem/bin')]);
  const here = `${tool}-${process.platform}-${process.arch}`;
  const paths = (env['PATH'] ?? '').split(delimiter).filter((d) => d !== '').map((d) => resolve(d, tool));
  const places: readonly (readonly [string, Place])[] = [
    ...caches.flatMap((d) => [join(d, here), join(d, tool)]).map((p) => [p, 'elsewhere'] as const),
    [join(crate, 'target/release', tool), 'cargo'],
    ...paths.map((p) => [p, 'elsewhere'] as const),
  ];
  for (const [path, place] of places) if (existsSync(path)) return verified(tool, path, place, crate, o);
  return { found: false, tool, reason: `no binary in ${caches.join(', ')}, crates/${tool}/target/release or PATH` };
}

export type NativeCapability =
  | { readonly state: 'ready'; readonly tool: NativeAccelTool; readonly at: NativeFound }
  | { readonly state: 'missing' | 'broken'; readonly tool: NativeAccelTool; readonly reason: string };
/** Every tool as it is on this machine. The one place where a broken one is told and not thrown: this is for looking. */
export function probeNativeCapabilities(o: Omit<NativeAccelOptions, 'binary' | 'expectedSha256'> = {}): readonly NativeCapability[] {
  return TOOLS.map((tool) => {
    try {
      const at = resolveNativeTool(tool, o);
      return at.found ? { state: 'ready', tool, at } : { state: 'missing', tool, reason: at.reason };
    } catch (e) {
      return { state: 'broken', tool, reason: saying(e) };
    }
  });
}

export interface NativeTelemetry {
  readonly engine: 'rust' | 'js-fallback'; readonly tool: NativeAccelTool; readonly durationMs: number;
  /** Why Rust did not answer; null when it did. */
  readonly fallbackReason: string | null;
}
export interface NativeRun<T> extends NativeAccelOptions {
  readonly tool: NativeAccelTool; readonly args: readonly string[]; readonly cwd?: string; readonly timeoutMs?: number;
  /** Exit 1 means "I found something" for all five tools and is refused unless this is true. `parse` then gets it, and must not lose it. */
  readonly findings?: boolean;
  /** Turns what the tool printed into the answer, and throws on what it does not know. */
  readonly parse: (stdout: string, exit: 0 | 1) => T;
  /** The TypeScript engine. Asked only when there is no binary, never after one that failed. */
  readonly fallback: () => T | Promise<T>;
  readonly onTelemetry?: (t: NativeTelemetry) => void;
}
export interface NativeAnswer<T> { readonly value: T; readonly telemetry: NativeTelemetry }

function runBinary<T>(at: NativeFound, r: NativeRun<T>): Promise<T> {
  return new Promise((done, no) => {
    const env = { ...(r.env ?? process.env), TZ: 'UTC' }, timeout = r.timeoutMs ?? 60_000;
    execFile(at.path, [...r.args], { cwd: r.cwd, env, encoding: 'utf8', maxBuffer: 128 << 20, timeout }, (error, stdout, stderr) => {
      const exit = error === null ? 0 : error.code;
      if (exit !== 0 && !(exit === 1 && r.findings === true)) {
        const why = String(exit ?? error?.signal), how = typeof exit === 'number' ? `exit ${why}` : error?.killed === true ? `stopped (${why})` : why;
        no(new NativeToolError(r.tool, `${at.path} failed, ${how}: ${stderr.trim().slice(0, 2000) || 'it said nothing'}`));
        return;
      }
      try { done(r.parse(stdout, exit)); } catch (e) { no(new NativeToolError(r.tool, `its answer cannot be read: ${saying(e)}`)); }
    });
  });
}

/** Rust's answer, or the fallback's when there is no binary, and which it was. Rejects when a binary is there and wrong, or its run breaks. */
export async function runNativeOrFallback<T>(r: NativeRun<T>): Promise<NativeAnswer<T>> {
  const began = performance.now(), at = resolveNativeTool(r.tool, r);
  const value = at.found ? await runBinary(at, r) : await r.fallback();
  const telemetry: NativeTelemetry = {
    engine: at.found ? 'rust' : 'js-fallback', tool: r.tool, durationMs: performance.now() - began, fallbackReason: at.found ? null : at.reason,
  };
  r.onTelemetry?.(telemetry);
  return { value, telemetry };
}

export type NativeParity =
  | { readonly state: 'not-measured'; readonly tool: NativeAccelTool; readonly reason: string }
  | {
    readonly state: 'same' | 'different'; readonly tool: NativeAccelTool; readonly rounds: number;
    /** The middle time of the rounds, start of the process included. */
    readonly rustMs: number; readonly jsMs: number; readonly speedup: number;
    /** Both answers of the first round in which they differ. */
    readonly difference?: { readonly round: number; readonly rust: unknown; readonly js: unknown };
  };
const middle = (ms: readonly number[]): number => ms.toSorted((a, b) => a - b)[Math.floor(ms.length / 2)] ?? 0;
async function timed<T>(what: () => T | Promise<T>): Promise<{ readonly value: T; readonly ms: number }> {
  const began = performance.now(), value = await what();
  return { value, ms: performance.now() - began };
}

/** Both engines on the same work, in turn, the first one changing each round. `compare` makes of an answer what must be equal (no times, one order). */
export async function benchmarkNativeParity<T>(r: Omit<NativeRun<T>, 'onTelemetry'> & {
  readonly rounds?: number; readonly compare?: (value: T) => unknown;
}): Promise<NativeParity> {
  const at = resolveNativeTool(r.tool, r), rounds = Math.max(1, Math.floor(r.rounds ?? 3) || 1), compare = r.compare ?? ((v: T): unknown => v);
  if (!at.found) return { state: 'not-measured', tool: r.tool, reason: at.reason };
  const rustMs: number[] = [], jsMs: number[] = [], rustRun = () => timed(() => runBinary(at, r)), jsRun = () => timed(r.fallback);
  let difference: { round: number; rust: unknown; js: unknown } | undefined;
  for (let round = 1; round <= rounds; round++) {
    const early = round % 2 === 1 ? await rustRun() : undefined, js = await jsRun(), rust = early ?? await rustRun();
    rustMs.push(rust.ms);
    jsMs.push(js.ms);
    const a = compare(rust.value), b = compare(js.value);
    if (difference === undefined && !isDeepStrictEqual(a, b)) difference = { round, rust: a, js: b };
  }
  const times = { tool: r.tool, rounds, rustMs: middle(rustMs), jsMs: middle(jsMs), speedup: middle(jsMs) / Math.max(middle(rustMs), 0.001) };
  return difference === undefined ? { state: 'same', ...times } : { state: 'different', ...times, difference };
}
