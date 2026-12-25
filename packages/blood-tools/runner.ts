// Asks one of three small tools, by the fastest build this machine has: the native program, a wasm, or the rule in TypeScript.
//   diet_fast       long command output cut to a cap, with one line that says how to get the rest
//   oss_gate_fast   a first look for private terms, private keys and tokens in text that is about to be published
//   edg_prove_fast  does a data graph keep its names, its tenants, its secrets and its references
// All three builds come from the Blood source beside this file and say the same, byte for byte: runner.test.ts compares them in CI, on every
// machine there is a build for. SHA256SUMS names the builds that were compared. A build that is not there is no problem, the next way
// answers; a build that is there with other bytes, or that says something no such tool says, is an error and never an answer.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { UNREAD, type Answer } from './answer.core.ts';
import { diet } from './diet.core.ts';
import { edgProve } from './edg-prove.core.ts';
import { ossGate } from './oss-gate.core.ts';

export const TOOLS = { diet_fast: diet, oss_gate_fast: ossGate, edg_prove_fast: edgProve } as const;
export type Tool = keyof typeof TOOLS;
export interface Ran extends Answer { readonly by: 'native' | 'wasm' | 'ts' }
/** `builds`: the folder with native builds, named <tool>-<platform>-<arch>. `home`: the one with SHA256SUMS and the wasm. */
export interface Ways { readonly builds?: string | undefined; readonly home?: string }
/** The most any of the tools reads, in bytes. */
export const MOST = 1 << 26;

/** The bytes of a build, when it is there and it is the one that was compared. */
function pinned(dir: string, name: string, home: string): Uint8Array | null {
  const file = join(dir, name);
  if (!existsSync(file)) return null;
  const bytes = readFileSync(file), sum = createHash('sha256').update(bytes).digest('hex');
  if (!readFileSync(join(home, 'SHA256SUMS'), 'utf8').split('\n').includes(`${sum}  ${name}`)) {
    throw new Error(`${file} is not the build that SHA256SUMS names (it is ${sum}): it is not used`);
  }
  return bytes;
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
  readonly memory: { readonly buffer: ArrayBuffer }; blood_alloc(bytes: number, align: number): number;
  edg_prove(at: number, bytes: number, out: number, room: number): bigint;
}
const isWasm = (x: unknown): x is Wasm => typeof x === 'object' && x !== null && 'Module' in x && 'Instance' in x;
const isProver = (x: unknown): x is Prover => typeof x === 'object' && x !== null && 'edg_prove' in x && 'blood_alloc' in x && 'memory' in x;

/** One instance for one question. With no imports it can reach nothing but its own memory: a wasm that wants any does not start. */
function askWasm(bytes: Uint8Array, input: string): readonly [exit: number, out: string] {
  const wasm: unknown = Reflect.get(globalThis, 'WebAssembly');
  if (!isWasm(wasm)) throw new Error('this Node has no WebAssembly');
  const { exports: e } = new wasm.Instance(new wasm.Module(bytes), {});
  if (!isProver(e)) throw new Error('this wasm is not edg_prove_fast');
  const at = e.blood_alloc(input.length + 1, 16) >>> 0;
  Buffer.from(e.memory.buffer).write(input, at, 'latin1');
  // Asked twice: once for how long the answer is, then for the answer.
  const size = Number(e.edg_prove(at, input.length, 0, 0) & 0xffffffffn), out = e.blood_alloc(size + 1, 16) >>> 0;
  const exit = Number(e.edg_prove(at, input.length, out, size) >> 32n);
  return [exit, Buffer.from(e.memory.buffer).toString('latin1', out, out + size)];
}

/** The input and the answer hold one character per byte. */
export function run(tool: Tool, input: string, ways: Ways = {}): Ran {
  if (input.length > MOST) return { ...UNREAD, by: 'ts' };
  const home = ways.home ?? import.meta.dirname, builds = ways.builds ?? process.env['SISO_BLOOD_TOOLS'] ?? '';
  const name = `${tool}-${process.platform}-${process.arch}`;
  if (builds !== '' && pinned(builds, name, home) !== null) {
    const ran = spawnSync(join(builds, name), { input: Buffer.from(input, 'latin1'), encoding: 'latin1', maxBuffer: 2 * MOST });
    return { ...sane(tool, ran.status, ran.stdout), by: 'native' };
  }
  const wasm = pinned(home, `${tool}.wasm`, home);
  if (wasm !== null) return { ...sane(tool, ...askWasm(wasm, input)), by: 'wasm' };
  return { ...TOOLS[tool](input), by: 'ts' };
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
