// Runs brc.wasm. Its own plugin writes the source at address 1024, which is inside the module's stack: one file over about 340 KB breaks that
// copy of the module, and every file after it. Here brc allocates the room itself, and a trap is followed by a fresh copy.
import { createHash } from 'node:crypto';
import { isRecord } from '../contract/contract.api.ts';
import pin from './pin.json' with { type: 'json' };

/** Turns TSX into memoized JSX. Throws when it cannot. */
export type Brc = (source: string) => string;

interface Core {
  readonly memory: { readonly buffer: ArrayBuffer };
  blood_alloc(size: number, align: number): number;
  brc_compile(input: number, length: number, output: number, room: number): number;
}
interface Wasm {
  readonly Module: new (bytes: Uint8Array) => unknown;
  readonly Instance: new (module: unknown, imports: Readonly<Record<string, never>>) => { readonly exports: unknown };
}
const isWasm = (x: unknown): x is Wasm => typeof x === 'object' && x !== null && 'Module' in x && 'Instance' in x;
const isCore = (x: unknown): x is Core =>
  isRecord(x) && typeof x['blood_alloc'] === 'function' && typeof x['brc_compile'] === 'function' && typeof x['memory'] === 'object';

interface Room { readonly core: Core; readonly input: number; readonly most: number; readonly output: number; readonly room: number }
const LEAST = 1 << 20;

/** For a build of your own. `loadBrc` is the one that checks what it is given. */
export function startBrc(bytes: Uint8Array): Brc {
  const wasm: unknown = Reflect.get(globalThis, 'WebAssembly');
  if (!isWasm(wasm)) throw new Error('this Node has no WebAssembly');
  const module = new wasm.Module(bytes);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const fresh = (size: number): Room => {
    const { exports } = new wasm.Instance(module, {});
    if (!isCore(exports)) throw new Error('this wasm is not brc');
    const most = Math.max(LEAST, size);
    const room = most * 6;
    const at = { core: exports, most, room, input: exports.blood_alloc(most, 16), output: exports.blood_alloc(room, 16) };
    if (at.input === 0 || at.output === 0) throw new Error('brc has no memory for a file this big');
    return at;
  };
  let live: Room | null = null;
  return (source) => {
    const text = encoder.encode(source);
    const at = live !== null && live.most >= text.length ? live : fresh(text.length);
    live = null;
    new Uint8Array(at.core.memory.buffer, at.input, text.length).set(text);
    const size = at.core.brc_compile(at.input, text.length, at.output, at.room);
    if (size < 0) throw new Error(`brc gave up (${size})`);
    const out = decoder.decode(new Uint8Array(at.core.memory.buffer, at.output, size));
    live = at;
    return out;
  };
}

/** brc 0.4.0 as its author released it, and nothing else. `pin.json` says where to get it. */
export function loadBrc(bytes: Uint8Array): Brc {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== pin.brc.sha256) throw new Error(`brc.wasm is ${sha256}, not the pinned ${pin.brc.sha256}`);
  return startBrc(bytes);
}
