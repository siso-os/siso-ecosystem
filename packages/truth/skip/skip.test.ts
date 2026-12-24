import assert from 'node:assert/strict';
import { chmodSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put } from '../../../test-support/support.ts';
import { judge, maySkip } from './decide.ts';
import type { Kept, Read } from './decide.ts';
import { stateNow } from './state.ts';

const kept = (reads: readonly Read[], over: Partial<Kept> = {}): Kept => ({ schema: 'siso.proof-reads/1', feature: 'a', key: 'k', green: true, holes: [], reads, ...over });
const one: readonly Read[] = [['O', 'x', '1']];
const still = (): string => '1';

test('a proof stands only while everything about it does', () => {
  assert.deepEqual(maySkip({ id: 'a' }, kept(one), 'k', still), { skip: true });
  const why = (k: Kept | undefined, key = 'k', now = still): string => { const v = maySkip({ id: 'a' }, k, key, now); return v.skip ? 'skipped' : v.why; };
  assert.match(why(undefined), /no recording/);
  assert.match(why(kept(one, { feature: 'b' })), /another feature/);
  assert.match(why(kept(one, { green: false })), /not green/);
  assert.match(why(kept(one, { holes: ['clock'] })), /cannot be trusted to skip: clock/);
  assert.match(why(kept(one), 'other'), /its own row changed/);
  assert.match(why(kept([])), /no input/);
  assert.match(why(kept(one), 'k', () => '2'), /changed: O x/);
  assert.match(why(kept([['O', 'x', '? gone']]), 'k', () => '? gone'), /changed: O x/, 'what cannot be asked is never the same');
});

test('every change a run could have noticed changes the answer it got', (t) => {
  const dir = makeTmp(t, 'skip-state');
  put(dir, { 'a.txt': 'one', 'd/b.txt': 'two' });
  const ask = (): Record<string, string> => Object.fromEntries(['O a.txt', 'S a.txt', 'A a.txt', 'L a.txt', 'D d', 'A d/new', 'O d/b.txt']
    .map((q) => [q, stateNow(dir, q.slice(0, 1), q.slice(2))]));
  const changed = (edit: () => void): string[] => { const before = ask(); edit(); const after = ask(); return Object.keys(before).filter((q) => before[q] !== after[q]); };
  assert.deepEqual(changed(() => { writeFileSync(join(dir, 'a.txt'), 'eno'); }), ['O a.txt'], 'the same length is seen by a reader, not by who asked the size');
  assert.deepEqual(changed(() => { writeFileSync(join(dir, 'a.txt'), 'longer'); }), ['O a.txt', 'S a.txt', 'L a.txt']);
  assert.deepEqual(changed(() => { chmodSync(join(dir, 'a.txt'), 0o600); }), ['O a.txt', 'S a.txt', 'A a.txt', 'L a.txt']);
  assert.deepEqual(changed(() => { put(dir, { 'd/new': '' }); }), ['D d', 'A d/new'], 'a file that was not there is an input');
  assert.deepEqual(changed(() => { renameSync(join(dir, 'd/b.txt'), join(dir, 'c.txt')); symlinkSync(join(dir, 'c.txt'), join(dir, 'd/b.txt')); }), ['D d', 'O d/b.txt'], 'a link to the same words');
  assert.deepEqual(changed(() => { rmSync(join(dir, 'a.txt')); }), ['O a.txt', 'S a.txt', 'A a.txt', 'L a.txt']);
  assert.match(stateNow(dir, 'Z', 'c.txt'), /^\?/);
});

test('a skipped feature that was red, or that nothing proved, is a wrong skip', () => {
  const row = (feature: string, skip: boolean, proven: boolean | null) => ({ feature, verdict: skip ? { skip } as const : { skip, why: 'changed' } as const, proven, ms: 10 });
  assert.deepEqual(judge([row('ok', true, true), row('red', true, false), row('none', true, null), row('ran', false, false)]), { wrong: ['red', 'none'], savedMs: 30, totalMs: 40, skipped: 3 });
});
