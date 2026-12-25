// SPDX-License-Identifier: MIT
// Catches: a proved core that keeps every answer it ever gave. Nobody frees an answer inside WebAssembly, and 120 large ones were 130 MB.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { provedCore } from './bounded.ts';

const MIB = 1024 * 1024;
const FILE = join(import.meta.dirname, '../formal/egress-relay-core/egress-relay.wasm');
/** So many times the first step of a small relay: 3 bytes to ask, 2 to answer. */
const steps = (n: number): number[] => Array.from({ length: n }, () => [2, 0, 0]).flat();

/** What WebAssembly made of a file: an instance exports its memory, a module nothing. */
interface Made { readonly exports?: { readonly memory: { readonly buffer: ArrayBuffer } } }

/** Runs `body` with every instance that it starts on record: how large each one's memory is now, and how many files were compiled. */
function watched<T>(body: () => T): { said: T; memories: number[]; compiled: number } {
  const real: unknown = Reflect.get(globalThis, 'WebAssembly');
  assert.ok(typeof real === 'object' && real !== null);
  const sizes: (() => number)[] = [];
  let compiled = 0;
  const count = (name: string, seen: (made: Made) => void): unknown => new Proxy(Reflect.get(real, name), {
    construct(target, args) {
      const made: Made = Reflect.construct(target, args);
      seen(made);
      return made;
    },
  });
  const Instance = count('Instance', (made) => sizes.push(() => made.exports?.memory.buffer.byteLength ?? 0));
  const Module = count('Module', () => { compiled += 1; });
  Reflect.set(globalThis, 'WebAssembly', { Module, Instance });
  try {
    const said = body();
    return { said, memories: sizes.map((size) => size()), compiled };
  } finally {
    Reflect.set(globalThis, 'WebAssembly', real);
  }
}

test('500 large answers never hold more than 4 MiB and the last one, and each is the first one again', () => {
  const { said, memories, compiled } = watched(() => {
    const ask = provedCore(() => readFileSync(FILE)), question = steps(20_000), first = ask(question);
    let same = 0;
    for (let k = 1; k < 500; k += 1) if (Buffer.compare(ask(question), first) === 0) same += 1;
    return { first, same };
  });
  assert.deepEqual([said.first.length, said.same, ...said.first.slice(-2)], [40_000, 499, 1, 2]);
  const largest = Math.max(...memories);
  assert.ok(largest <= 5 * MIB, `one instance grew to ${largest} bytes`);
  assert.ok(largest > 4 * MIB && memories.length > 1, 'no instance grew past 4 MiB, so this says nothing');
  assert.equal(compiled, 1, 'the module is compiled once');
});

test('a core that did not grow is kept', () => {
  const { said, memories, compiled } = watched(() => {
    const ask = provedCore(() => readFileSync(FILE));
    return Array.from({ length: 500 }, () => ask(steps(1)).join(' '));
  });
  assert.deepEqual([...new Set(said)], ['1 2']);
  assert.deepEqual([memories.length, compiled], [1, 1]);
});

test('a file that is no proved core is refused, and so is one that is no WebAssembly', () => {
  assert.throws(() => provedCore(() => Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0))([1]), /not a proved core/);
  assert.throws(() => provedCore(() => Uint8Array.of(1, 2, 3))([1]), /WebAssembly/);
});
