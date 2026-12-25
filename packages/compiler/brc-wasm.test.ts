// The loader around brc.wasm, against a real module with brc's three exports (fixtures/bench/small-brc.ts) that answers what it was told to.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { loadBrc, startBrc } from './brc-wasm.ts';
import { smallBrc } from './fixtures/bench/small-brc.ts';

const WebAssembly: unknown = Reflect.get(globalThis, 'WebAssembly');
const put = (value: unknown): boolean => Reflect.defineProperty(globalThis, 'WebAssembly', { value, configurable: true, writable: true });
after(() => { put(WebAssembly); });

/** How many copies of the module are started while `run` runs. */
function copies(run: () => void): number {
  const real: unknown = Reflect.get(Object(WebAssembly), 'Instance');
  if (typeof real !== 'function') throw new Error('this Node has no WebAssembly');
  let made = 0;
  function Instance(...args: readonly unknown[]): unknown {
    made += 1;
    return Reflect.construct(real as new () => unknown, args);
  }
  put({ Module: Reflect.get(Object(WebAssembly), 'Module'), Instance });
  try {
    run();
  } finally {
    put(WebAssembly);
  }
  return made;
}

test('one copy answers file after file, and one that failed is never asked again', () => {
  assert.equal(copies(() => {
    const brc = startBrc(smallBrc([['a', 'first'], ['é', 'wörld ✓'], ['stop', null], ['torn', new Uint8Array([0xff, 0x61])], ['', 'nothing']]));
    assert.deepEqual([brc('a'), brc('é'), brc(''), brc('a')], ['first', 'wörld ✓', 'nothing', 'first']);
    assert.throws(() => brc('unknown'), /^Error: brc gave up \(-1\)$/);
    assert.equal(brc('a'), 'first');
    assert.throws(() => brc('stop'), /unreachable/);
    assert.equal(brc('a'), 'first');
    assert.throws(() => brc('torn'), TypeError);
    assert.deepEqual([brc('a'), brc('é')], ['first', 'wörld ✓']);
  }), 4);
});

test('a file bigger than the room there is gets a copy with more, which then takes the next ones too', () => {
  const big = 'x'.repeat((1 << 20) + 1);
  assert.equal(copies(() => {
    const brc = startBrc(smallBrc([['a', 'small'], [big, 'big'], [big.slice(1), 'just fits']]));
    assert.deepEqual([brc('a'), brc(big.slice(1))], ['small', 'just fits']);
    assert.deepEqual([brc(big), brc(big), brc('a')], ['big', 'big', 'small']);
  }), 2);
  const brc = startBrc(smallBrc([['a', 'small']], 120));
  assert.equal(brc('a'), 'small');
  assert.throws(() => brc('x'.repeat(3 << 20)), /^Error: brc has no memory for a file this big$/);
  // Room for the source and none for the answer is not enough either.
  assert.throws(() => startBrc(smallBrc([['a', 'small']], 40))('a'), /^Error: brc has no memory for a file this big$/);
});

test('what is not brc is not run: another module, another file than the pinned one, a Node without WebAssembly', () => {
  assert.throws(() => startBrc(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]))('a'), /^Error: this wasm is not brc$/);
  assert.throws(() => loadBrc(smallBrc([])), /^Error: brc\.wasm is [0-9a-f]{64}, not the pinned [0-9a-f]{64}$/);
  for (const none of [undefined, null, 'WebAssembly', {}, { Module: 1 }, { Instance: 1 }]) {
    put(none);
    assert.throws(() => startBrc(smallBrc([])), /^Error: this Node has no WebAssembly$/);
  }
  put(WebAssembly);
  // Two of brc's three exports are not brc.
  const real = { memory: {}, blood_alloc: (): number => 16, brc_compile: (): number => 0 };
  for (const missing of ['memory', 'blood_alloc', 'brc_compile']) {
    const exports = { ...real, [missing]: 1 };
    put({ Module: class {}, Instance: class { readonly exports = exports; } });
    assert.throws(() => startBrc(new Uint8Array())('a'), /^Error: this wasm is not brc$/);
  }
});
