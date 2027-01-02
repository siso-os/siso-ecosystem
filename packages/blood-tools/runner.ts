// Asks one of three small tools, by the fastest build this machine has: the native program, a wasm, or the rule in TypeScript.
//   diet_fast       long command output cut to a cap, with one line that says how to get the rest
//   oss_gate_fast   a first look for private terms, private keys and tokens in text that is about to be published
//   edg_prove_fast  does a data graph keep its names, its tenants, its secrets and its references
// All three builds come from the Blood source beside this file and say the same, byte for byte: runner.test.ts compares them in CI, on every
// machine there is a build for. SHA256SUMS names the builds that were compared. A build that is not there is no problem, the next way
// answers; a build that is there with other bytes, or that says something no such tool says, is an error and never an answer.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { nativeBinDirs } from '../scan/native-dirs.api.ts';
import { UNREAD, type Answer } from './answer.core.ts';
import { diet } from './diet.core.ts';
import { edgProve } from '../edg/edg-prove.api.ts';
import { ossGate } from './oss-gate.core.ts';

export const TOOLS = { diet_fast: diet, oss_gate_fast: ossGate, edg_prove_fast: edgProve } as const;
export type Tool = keyof typeof TOOLS;
export interface Ran extends Answer {
  readonly by: 'native' | 'wasm' | 'ts';
  readonly fallbackReason?: string | undefined;
}
/** `builds`: the folder with native builds, named <tool>-<platform>-<arch>; without it SISO_BLOOD_TOOLS, and without that the folders every
 *  native binary is looked for in. `home`: the one with SHA256SUMS and the wasm. */
export interface Ways {
  readonly builds?: string | undefined;
  readonly home?: string | undefined;
  /** 'throw' (default for run): refuse untrusted builds loudly. 'ts': fail closed to the verified TypeScript reference. */
  readonly onUntrusted?: 'throw' | 'ts' | undefined;
}
export type IntegrityCheck =
  | { readonly ok: true; readonly sha256: string; readonly bytes: number }
  | { readonly ok: false; readonly reason: string };
export interface WasmCacheStats { readonly entries: number; readonly hits: number; readonly misses: number }
/** The most any of the tools reads, in bytes. */
export const MOST = 1 << 26;
const IN_SCRATCH = 16384;
const OUT_SCRATCH = 16384;

function readSums(home: string): readonly string[] {
  return readFileSync(join(home, 'SHA256SUMS'), 'utf8').split(/\r?\n/);
}

/** The bytes of a build, when it is there and it is the one that was compared. */
function pinned(dir: string, name: string, home: string): Uint8Array | null {
  const file = join(dir, name);
  if (!existsSync(file)) return null;
  const bytes = readFileSync(file), sum = createHash('sha256').update(bytes).digest('hex');
  if (!readSums(home).includes(`${sum}  ${name}`)) {
    throw new Error(`${file} is not the build that SHA256SUMS names (it is ${sum}): it is not used`);
  }
  return bytes;
}

/** Verify a tool's pre-compiled WASM binary against SHA256SUMS without executing it. */
export function verifyWasmIntegrity(tool: Tool, home: string = import.meta.dirname): IntegrityCheck {
  const name = `${tool}.wasm`, file = join(home, name), sumsFile = join(home, 'SHA256SUMS');
  if (!existsSync(file)) return { ok: false, reason: `${file} does not exist` };
  if (!existsSync(sumsFile)) return { ok: false, reason: `${sumsFile} does not exist` };
  const bytes = readFileSync(file), sha256 = createHash('sha256').update(bytes).digest('hex');
  if (!readSums(home).includes(`${sha256}  ${name}`)) {
    return { ok: false, reason: `${file} is not the build that SHA256SUMS names (it is ${sha256}): it is not used` };
  }
  return { ok: true, sha256, bytes: bytes.byteLength };
}

/** Only what these tools can say: a killed program, a trap or a half answer must not look like "nothing found". */
function sane(tool: Tool, exit: number | null, out: string): Answer {
  const said = exit === 0 ? tool === 'diet_fast' || out.endsWith('}\n') : exit === 1 ? tool !== 'diet_fast' && out.endsWith('}\n') : exit === 2 && out === '';
  if (exit === null || !said) throw new Error(`${tool} ended with ${String(exit)} and ${out.length} bytes, which is no answer`);
  return { exit, out };
}

interface Wasm {
  readonly Module: new (bytes: Uint8Array) => unknown;
  readonly Instance: new (module: unknown, imports: Readonly<Record<string, never>>) => { readonly exports: unknown };
}
interface Prover {
  readonly memory: { readonly buffer: ArrayBuffer };
  blood_alloc(bytes: number, align: number): number;
  readonly blood_free?: ((ptr: number, bytes: number) => void) | undefined;
  edg_prove(at: number, bytes: number, out: number, room: number): bigint;
}
interface WarmProver extends Prover {
  blood_free(ptr: number, bytes: number): void;
}
interface WarmSlot {
  readonly prover: WarmProver;
  readonly inPtr: number;
  readonly inRoom: number;
  readonly outPtr: number;
  readonly outRoom: number;
}
interface CachedWasm {
  readonly key: string;
  readonly stamp: string;
  readonly wasm: Wasm;
  readonly mod: unknown;
  readonly warm: WarmSlot | null;
}
const isWasm = (x: unknown): x is Wasm => typeof x === 'object' && x !== null && 'Module' in x && 'Instance' in x;
const isProver = (x: unknown): x is Prover => typeof x === 'object' && x !== null && 'edg_prove' in x && 'blood_alloc' in x && 'memory' in x;
const hasFree = (p: Prover): p is WarmProver => typeof p.blood_free === 'function';

const wasmCache = new Map<string, CachedWasm>();
let cacheHits = 0;
let cacheMisses = 0;

export function clearWasmCache(): void {
  wasmCache.clear();
  cacheHits = 0;
  cacheMisses = 0;
}

export function wasmCacheStats(): WasmCacheStats {
  return { entries: wasmCache.size, hits: cacheHits, misses: cacheMisses };
}

function fileStamp(file: string, sumsFile: string): string {
  const w = statSync(file, { bigint: true }), s = statSync(sumsFile, { bigint: true });
  return `${w.ino}:${w.size}:${w.mtimeNs}:${w.ctimeNs}|${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
}

function makeWarmSlot(prover: Prover): WarmSlot | null {
  if (!hasFree(prover)) return null;
  const inPtr = prover.blood_alloc(IN_SCRATCH, 16) >>> 0;
  const outPtr = prover.blood_alloc(OUT_SCRATCH, 16) >>> 0;
  return { prover, inPtr, inRoom: IN_SCRATCH, outPtr, outRoom: OUT_SCRATCH };
}

/** Verify against SHA256SUMS and cache the compiled WebAssembly.Module + warm reusable instance per (home, file stamp). */
function loadWasm(home: string, name: string): CachedWasm | null {
  const file = join(home, name), key = `${resolve(home)}\0${name}`;
  if (!existsSync(file)) {
    wasmCache.delete(key);
    return null;
  }
  const sumsFile = join(home, 'SHA256SUMS');
  let stamp: string;
  try {
    stamp = fileStamp(file, sumsFile);
  } catch (err: unknown) {
    wasmCache.delete(key);
    throw err;
  }
  const cached = wasmCache.get(key);
  if (cached !== undefined && cached.stamp === stamp) {
    cacheHits++;
    return cached;
  }
  wasmCache.delete(key);
  cacheMisses++;
  const bytes = readFileSync(file), sha256 = createHash('sha256').update(bytes).digest('hex');
  if (!readSums(home).includes(`${sha256}  ${name}`)) {
    throw new Error(`${file} is not the build that SHA256SUMS names (it is ${sha256}): it is not used`);
  }
  const wasm: unknown = Reflect.get(globalThis, 'WebAssembly');
  if (!isWasm(wasm)) throw new Error('this Node has no WebAssembly');
  const mod = new wasm.Module(bytes);
  // With no imports it can reach nothing but its own memory: a wasm that wants any does not start.
  const { exports: e } = new wasm.Instance(mod, {});
  if (!isProver(e)) throw new Error('this wasm is not edg_prove_fast');
  const entry: CachedWasm = { key, stamp, wasm, mod, warm: makeWarmSlot(e) };
  wasmCache.set(key, entry);
  return entry;
}

function askWarm(slot: WarmSlot, input: string): readonly [exit: number, out: string] {
  const { prover, outPtr, outRoom } = slot;
  const inSize = input.length + 1, reuseIn = inSize <= slot.inRoom;
  const at = reuseIn ? slot.inPtr : prover.blood_alloc(inSize, 16) >>> 0;
  try {
    Buffer.from(prover.memory.buffer).write(input, at, 'latin1');
    // Fast single-call path: pre-allocated output scratch buffer avoids running the prover twice on normal graphs.
    const packed = prover.edg_prove(at, input.length, outPtr, outRoom);
    const size = Number(packed & 0xffffffffn), exit = Number(packed >> 32n);
    if (size <= outRoom) return [exit, Buffer.from(prover.memory.buffer).toString('latin1', outPtr, outPtr + size)];
    const bigSize = size + 1, big = prover.blood_alloc(bigSize, 16) >>> 0;
    try {
      const exit2 = Number(prover.edg_prove(at, input.length, big, size) >> 32n);
      return [exit2, Buffer.from(prover.memory.buffer).toString('latin1', big, big + size)];
    } finally {
      prover.blood_free(big, bigSize);
    }
  } finally {
    if (!reuseIn) prover.blood_free(at, inSize);
  }
}

function askFresh(entry: CachedWasm, input: string): readonly [exit: number, out: string] {
  const { exports: e } = new entry.wasm.Instance(entry.mod, {});
  if (!isProver(e)) throw new Error('this wasm is not edg_prove_fast');
  const at = e.blood_alloc(input.length + 1, 16) >>> 0;
  const outPtr = e.blood_alloc(OUT_SCRATCH, 16) >>> 0;
  Buffer.from(e.memory.buffer).write(input, at, 'latin1');
  const packed = e.edg_prove(at, input.length, outPtr, OUT_SCRATCH);
  const size = Number(packed & 0xffffffffn), exit = Number(packed >> 32n);
  if (size <= OUT_SCRATCH) return [exit, Buffer.from(e.memory.buffer).toString('latin1', outPtr, outPtr + size)];
  const big = e.blood_alloc(size + 1, 16) >>> 0;
  const exit2 = Number(e.edg_prove(at, input.length, big, size) >> 32n);
  return [exit2, Buffer.from(e.memory.buffer).toString('latin1', big, big + size)];
}

function askCachedWasm(entry: CachedWasm, input: string): readonly [exit: number, out: string] {
  if (entry.warm !== null) {
    try {
      return askWarm(entry.warm, input);
    } catch (err: unknown) {
      // Never reuse a warm instance after a trap or unexpected error.
      wasmCache.delete(entry.key);
      throw err;
    }
  }
  return askFresh(entry, input);
}

function buildDirs(env: NodeJS.ProcessEnv): readonly string[] {
  const named = env['SISO_BLOOD_TOOLS'];
  return named !== undefined ? [named] : env['SISO_NATIVE_OFF'] === '1' ? [] : nativeBinDirs(env);
}

/** The input and the answer hold one character per byte. */
export function run(tool: Tool, input: string, ways: Ways = {}): Ran {
  if (input.length > MOST) return { ...UNREAD, by: 'ts' };
  const home = ways.home ?? import.meta.dirname, dirs = ways.builds === undefined ? buildDirs(process.env) : [ways.builds];
  const onUntrusted = ways.onUntrusted ?? 'throw';
  try {
    const name = `${tool}-${process.platform}-${process.arch}`;
    const builds = dirs.find((dir) => dir !== '' && pinned(dir, name, home) !== null);
    if (builds !== undefined) {
      const ran = spawnSync(join(builds, name), { input: Buffer.from(input, 'latin1'), encoding: 'latin1', maxBuffer: 2 * MOST });
      return { ...sane(tool, ran.status, ran.stdout), by: 'native' };
    }
    const cached = loadWasm(home, `${tool}.wasm`);
    if (cached !== null) return { ...sane(tool, ...askCachedWasm(cached, input)), by: 'wasm' };
  } catch (err: unknown) {
    if (onUntrusted !== 'ts') throw err;
    const fallbackReason = err instanceof Error ? err.message : String(err);
    return { ...TOOLS[tool](input), by: 'ts', fallbackReason };
  }
  return { ...TOOLS[tool](input), by: 'ts' };
}

/** Fast-path EDG prover: uses verified cached Blood WASM (or native) and fails closed to the TS reference on tamper/error. */
export function proveEdgFast(input: string, ways: Ways = {}): Ran {
  return run('edg_prove_fast', input, { ...ways, onUntrusted: ways.onUntrusted ?? 'ts' });
}

/** Fast-path output diet: uses verified native Blood (if present) and fails closed to the TS reference on tamper/error. */
export function runDietFast(input: string, ways: Ways = {}): Ran {
  return run('diet_fast', input, { ...ways, onUntrusted: ways.onUntrusted ?? 'ts' });
}

/** Fast-path OSS pre-publish scanner: uses verified native Blood (if present) and fails closed to the TS reference on tamper/error. */
export function runOssGateFast(input: string, ways: Ways = {}): Ran {
  return run('oss_gate_fast', input, { ...ways, onUntrusted: ways.onUntrusted ?? 'ts' });
}

const isTool = (name: string | undefined): name is Tool => name !== undefined && Object.hasOwn(TOOLS, name);
/** `node packages/blood-tools/runner.ts <tool> < input`: prints what the tool prints and exits as it does. */
if (import.meta.main) {
  const [name] = process.argv.slice(2);
  if (isTool(name)) {
    process.stdin.setEncoding('latin1');
    const { exit, out } = run(name, await text(process.stdin));
    process.stdout.write(out, 'latin1');
    process.exitCode = exit;
  } else {
    process.stderr.write(`usage: runner.ts ${Object.keys(TOOLS).join('|')} < input\n`);
    process.exitCode = 2;
  }
}
