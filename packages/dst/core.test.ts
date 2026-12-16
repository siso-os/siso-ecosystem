import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { must, parseCents, parseMonotonicMs } from '../contract/index.ts';
import { newSession, reduce, stamp, violations } from './demo-session-core.ts';
import type { CommandDraft, Session } from './demo-session-core.ts';

type NoId = CommandDraft extends infer C ? (C extends CommandDraft ? Omit<C, 'id'> : never) : never;
const at = must(parseMonotonicMs(1));
let n = 0;
const run = (s: Session, ...drafts: NoId[]): Session =>
  drafts.reduce((acc, d) => reduce(acc, stamp({ ...d, id: `t${n++}` }, at)).session, s);

describe('session core', () => {
  it('start-private takes every other room off-air', () => {
    const s = run(newSession(['a', 'b']), { kind: 'go-live', room: 'a' }, { kind: 'go-live', room: 'b' }, { kind: 'start-private', room: 'a' });
    assert.deepEqual(s.rooms.map((r) => r.mode), ['private', 'off-air']);
    assert.deepEqual(violations(s), []);
  });
  it('go-live is refused while a private show runs', () => {
    const s0 = run(newSession(['a', 'b']), { kind: 'go-live', room: 'a' }, { kind: 'start-private', room: 'a' });
    const step = reduce(s0, stamp({ kind: 'go-live', room: 'b', id: 'x' }, at));
    assert.equal(step.outcome, 'rejected');
    assert.match(step.reason, /private show is running/);
  });
  it('tips count only on air and the ledger balances', () => {
    const tip = must(parseCents(250));
    const s = run(newSession(['a']), { kind: 'tip', room: 'a', cents: tip }, { kind: 'go-live', room: 'a' }, { kind: 'tip', room: 'a', cents: tip });
    assert.equal(s.total, 250);
    assert.equal(s.rooms[0]?.earned, 250);
  });
  it('a repeated command id is a duplicate, never applied twice', () => {
    const live = run(newSession(['a']), { kind: 'go-live', room: 'a' });
    const tip = stamp({ kind: 'tip', room: 'a', id: 'same', cents: must(parseCents(100)) }, at);
    const once = reduce(live, tip).session;
    const twice = reduce(once, tip);
    assert.equal(twice.outcome, 'duplicate');
    assert.equal(twice.session.total, 100);
  });
  it('violations names a broken ledger', () => {
    const s = newSession(['a']);
    assert.deepEqual(violations({ ...s, total: must(parseCents(1)) }), ['ledger-balances']);
  });
});
