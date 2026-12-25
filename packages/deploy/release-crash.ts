// SPDX-License-Identifier: MIT
// Crash-safe release transition rule driven directly by the A3-proved Rattle core (packages/formal/release-crash-core/release-crash.wasm).
// Zero duplicated transition logic: this module only packs requests into the 20-byte wire format and unpacks answers.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord } from '../contract/contract.api.ts';

export interface ReleaseCrashDiskState {
  readonly isLive: boolean;
  readonly link: number;
  readonly running: number;
  readonly prev: number;
  readonly intentPhase: number;
  readonly intentFrom: number;
  readonly intentTo: number;
  readonly unitDigest: number;
  readonly loadedDigest: number;
  readonly orderSha: number;
  readonly orderIsBack: boolean;
  readonly owedBack: boolean;
  readonly reloadDirty: boolean;
  readonly owedWalk: number;
  readonly healthSha: number;
  readonly walkDoneSha: number;
  readonly journalSha: number;
  readonly journalTag: number;
}

export interface ReleaseCrashInput {
  readonly state: ReleaseCrashDiskState;
  readonly cmd: number;
  readonly want: number;
  readonly personWalk: boolean;
  readonly onAir: boolean;
  readonly lastOp: number;
  readonly reply: number;
}

export interface ReleaseCrashAnswer {
  readonly action: number;
  readonly actSha: number;
  readonly state: ReleaseCrashDiskState;
  readonly rollbackTarget: number;
}

interface Core {
  readonly memory: { readonly buffer: ArrayBuffer };
  room(n: number): number;
  ask(at: number, n: number): bigint;
}
interface Wasm {
  readonly Module: new (bytes: Uint8Array) => unknown;
  readonly Instance: new (module: unknown, imports: Readonly<Record<string, never>>) => { readonly exports: unknown };
}
const isWasm = (x: unknown): x is Wasm => typeof x === 'object' && x !== null && 'Module' in x && 'Instance' in x;
const isCore = (x: unknown): x is Core =>
  isRecord(x) && typeof x['room'] === 'function' && typeof x['ask'] === 'function' && isRecord(x['memory']);

let core: Core | undefined;
function load(): Core {
  const wasm: unknown = Reflect.get(globalThis, 'WebAssembly');
  if (!isWasm(wasm)) throw new Error('release-crash: this Node has no WebAssembly');
  const bytes = readFileSync(join(import.meta.dirname, '../formal/release-crash-core/release-crash.wasm'));
  const { exports } = new wasm.Instance(new wasm.Module(bytes), {});
  if (!isCore(exports)) throw new Error('release-crash: release-crash.wasm is not the core');
  return exports;
}

/** Raw wire query into release-crash.wasm (20-byte request frame, see packages/formal/release-crash-core/src/main.rt). */
export function askReleaseCrashCore(question: Uint8Array): Uint8Array {
  core ??= load();
  const at = core.room(question.length);
  new Uint8Array(core.memory.buffer, at, question.length).set(question);
  const said = core.ask(at, question.length);
  return new Uint8Array(core.memory.buffer, Number(said >> 32n), Number(said & 0xffffffffn)).slice();
}

/** Computes the 16-bit journal frame checksum via release-crash.wasm (mode 1). */
export function releaseFrameChecksum(seq: number, sha: number, tag: number): number {
  const req = new Uint8Array(20);
  req[0] = 1;
  req[2] = seq & 0xff;
  req[3] = (seq >> 8) & 0xff;
  req[4] = sha & 0xff;
  req[5] = tag & 0xff;
  const out = askReleaseCrashCore(req);
  return (out[0] ?? 0) + 256 * (out[1] ?? 0);
}

/** Validates journal frame length (>= 16) and checksum via release-crash.wasm (mode 2). */
export function isReleaseFrameValid(byteLen: number, seq: number, sha: number, tag: number, checksum: number): boolean {
  const req = new Uint8Array(20);
  req[0] = 2;
  req[1] = Math.min(255, byteLen);
  req[2] = seq & 0xff;
  req[3] = (seq >> 8) & 0xff;
  req[4] = sha & 0xff;
  req[5] = tag & 0xff;
  req[6] = checksum & 0xff;
  req[7] = (checksum >> 8) & 0xff;
  return askReleaseCrashCore(req)[0] === 1;
}

/** Runs one crash-safe release step through release-crash.wasm (mode 0). */
export function decideReleaseCrash(input: ReleaseCrashInput): ReleaseCrashAnswer {
  const s = input.state;
  const req = new Uint8Array(20);
  req[1] = s.isLive ? 1 : 0;
  req[2] = s.link;
  req[3] = s.running;
  req[4] = s.prev;
  req[5] = s.intentPhase;
  req[6] = s.intentFrom;
  req[7] = s.intentTo;
  req[8] = s.unitDigest;
  req[9] = s.loadedDigest;
  req[10] = s.orderSha;
  req[11] = (s.orderIsBack ? 1 : 0)
    + (s.owedBack ? 2 : 0)
    + (s.reloadDirty ? 4 : 0)
    + (input.personWalk ? 8 : 0)
    + (input.onAir ? 16 : 0);
  req[12] = s.owedWalk;
  req[13] = s.healthSha;
  req[14] = s.walkDoneSha;
  req[15] = s.journalSha;
  req[16] = s.journalTag;
  req[17] = input.cmd;
  req[18] = input.want;
  req[19] = ((input.lastOp & 0xf) << 4) | (input.reply & 0xf);
  const out = askReleaseCrashCore(req);
  const ofl = out[11] ?? 0;
  return {
    action: out[0] ?? 0,
    actSha: out[1] ?? 0,
    state: {
      isLive: (ofl & 8) !== 0,
      link: out[2] ?? 0,
      running: out[3] ?? 0,
      prev: out[4] ?? 0,
      intentPhase: out[5] ?? 0,
      intentFrom: out[6] ?? 0,
      intentTo: out[7] ?? 0,
      unitDigest: out[8] ?? 0,
      loadedDigest: out[9] ?? 0,
      orderSha: out[10] ?? 0,
      orderIsBack: (ofl & 1) !== 0,
      owedBack: (ofl & 2) !== 0,
      reloadDirty: (ofl & 4) !== 0,
      owedWalk: out[12] ?? 0,
      healthSha: out[13] ?? 0,
      walkDoneSha: out[14] ?? 0,
      journalSha: out[15] ?? 0,
      journalTag: out[16] ?? 0,
    },
    rollbackTarget: out[17] ?? 0,
  };
}
