import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { invariant, must, parseCapability, parseCents, parseMonotonicMs } from './index.ts';
import { parseActorId } from './contract.api.ts';
import { MAX_CENTS, parseNonEmptyString, parseNonNegativeCents } from './parse.ts';
import { InvariantError, boundedLoop, unreachable } from './assert.ts';

describe('parseCents', () => {
  it('accepts integer minor units and normalises -0', () => {
    assert.deepEqual(parseCents(1999), { ok: true, value: 1999 });
    assert.ok(Object.is(must(parseCents(-0)), 0));
  });
  it('rejects floats, NaN, infinities, strings and out-of-range values', () => {
    for (const bad of [0.1, 19.99, Number.NaN, Number.POSITIVE_INFINITY, '100', null, undefined, MAX_CENTS + 1, 2 ** 60]) {
      assert.equal(parseCents(bad).ok, false, `accepted ${String(bad)}`);
    }
  });
  it('parseNonNegativeCents rejects negatives', () => {
    assert.equal(parseNonNegativeCents(-1).ok, false);
    assert.equal(parseNonNegativeCents(0).ok, true);
  });
});

describe('parseNonEmptyString', () => {
  it('trims and rejects blank text', () => {
    assert.deepEqual(parseNonEmptyString('  ava  '), { ok: true, value: 'ava' });
    assert.equal(parseNonEmptyString(' \n\t ').ok, false);
    assert.equal(parseNonEmptyString(42).ok, false);
  });
});

describe('parseCapability', () => {
  it('accepts area:verb capabilities', () => {
    assert.equal(must(parseCapability('show:go-live')), 'show:go-live');
  });
  it('rejects role names with a message that teaches the fix', () => {
    const r = parseCapability('Admin');
    assert.equal(r.ok, false);
    assert.match(r.ok ? '' : r.error, /is a role name; name what the code needs/);
  });
  it('rejects malformed capabilities', () => {
    for (const bad of ['show', 'Show:Go', 'show:', ':go', 'show:go live', '']) assert.equal(parseCapability(bad).ok, false, bad);
  });
});

describe('parseActorId and parseMonotonicMs', () => {
  it('accepts known actor kinds only', () => {
    assert.equal(parseActorId('creator:ava_1').ok, true);
    assert.equal(parseActorId('staff:7').ok, true);
    assert.equal(parseActorId('guest:1').ok, false);
    assert.equal(parseActorId('creator:').ok, false);
  });
  it('accepts non-negative integer milliseconds only', () => {
    assert.equal(parseMonotonicMs(0).ok, true);
    assert.equal(parseMonotonicMs(-1).ok, false);
    assert.equal(parseMonotonicMs(1.5).ok, false);
  });
});

describe('TigerStyle assertions', () => {
  it('invariant throws InvariantError with the invariant name', () => {
    assert.throws(() => invariant(false, 'ledger-balances'), (e: unknown) => e instanceof InvariantError && e.message === 'ledger-balances');
    assert.doesNotThrow(() => invariant(true, 'never'));
  });
  it('unreachable throws for a value the type system said was impossible', () => {
    assert.throws(() => unreachable('x' as never, 'mode'), /mode: "x"/);
  });
  it('boundedLoop returns the iteration count and fails past its bound', () => {
    assert.equal(boundedLoop(10, (i) => i < 2), 3);
    assert.throws(() => boundedLoop(5, () => true), /exceeded 5 iterations/);
    assert.throws(() => boundedLoop(-1, () => false), /non-negative/);
  });
});
