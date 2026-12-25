// SPDX-License-Identifier: MIT
// Catches: two agents that may both write one file, a lease that nobody can end, one that somebody else ends or renews, and a release that comes
// late and frees the lease after it. agent-lease-core/ holds the rule in Rattle, proved; agent-lease.wasm is the same source for every machine. Here
// both answer as a second table written plainly, while agents with clocks that lag and messages that come twice and late ask in any order.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { InvariantError } from './assert.ts';
import {
  askLeaseCore, claimLease, EMPTY_BOOK, leaseQuestion, releaseLease, renewLease, type AgentLease, type LeaseBook, type LeaseSaid,
} from './agent-lease-rattle.ts';

/** sha256 of the proved program's answers to the first 1,500 questions of `turns(1500, 1)`. Where it runs (Linux x64) it is asked again. */
const PROVED = '2b8e81698428222cbdecc8c4021f50cc3576db011acdf2c7202ea2333a0dfe61';
const KEPT = process.platform === 'linux' && process.arch === 'x64' ? join(import.meta.dirname, '../formal/agent-lease-core/agent-lease-linux-x64') : null;
/** prove-core.sh puts programs with a planted mistake here: this file must then be red. */
const PROGRAM = process.env['PROGRAM'] ?? KEPT;
const by = (program: string, input: readonly number[]): Uint8Array => spawnSync(program, { input: Uint8Array.from(input) }).stdout;

const OWNERS = ['ann', 'bob', 'cy', 'zoë'];
const PATHS = ['src', 'src/a', 'src/a/b.ts', 'src/ab', 'src/a.ts', 'docs', 'docs/ü/x', 'docs/ü', 'd', 'srcs/a'];
interface Ask {
  readonly op: 'claim' | 'renew' | 'release'; readonly owner: string; readonly path: string; readonly id: number; readonly now: number; readonly ttlMs: number;
}

/** The same table, written plainly. */
function plain(b: LeaseBook, a: Ask): LeaseSaid {
  const clock = Math.max(b.clock, a.now), running = b.leases.filter((l) => l.until > clock), book = { clock, epoch: b.epoch, leases: running };
  if (a.op === 'claim') {
    const by = running.find((l) => l.owner !== a.owner && (`${l.path}/`.startsWith(`${a.path}/`) || `${a.path}/`.startsWith(`${l.path}/`)));
    if (by !== undefined) return { said: 'taken', by, book };
    const lease: AgentLease = { id: b.epoch + 1, owner: a.owner, path: a.path, until: clock + a.ttlMs };
    return { said: 'yes', lease, book: { clock, epoch: lease.id, leases: [...running, lease] } };
  }
  const old = running.find((l) => l.id === a.id && l.owner === a.owner);
  if (old === undefined) return { said: 'not-yours', book };
  const lease = { ...old, until: a.op === 'renew' ? Math.max(old.until, clock + a.ttlMs) : 0 };
  return { said: 'yes', lease, book: { ...book, leases: running.map((l) => (l === old ? lease : l)).filter((l) => l.until > clock) } };
}
const proved = (b: LeaseBook, a: Ask): LeaseSaid => a.op === 'claim' ? claimLease(b, a.owner, a.path, a.now, a.ttlMs)
  : a.op === 'renew' ? renewLease(b, a.owner, a.id, a.now, a.ttlMs) : releaseLease(b, a.owner, a.id, a.now);
const asked = (b: LeaseBook, a: Ask): number[] => a.op === 'claim'
  ? leaseQuestion(0, b, [...b.leases, { id: 0, owner: a.owner, path: a.path, until: 0 }], a.owner, 0, a.now, a.ttlMs)
  : leaseQuestion(a.op === 'renew' ? 1 : 2, b, b.leases, a.owner, a.id, a.now, a.op === 'renew' ? a.ttlMs : 0);

/** What agents ask in turn, each time of the book that the answer before left. */
function* turns(n: number, start: number): Generator<{ book: LeaseBook; ask: Ask }> {
  let seed = start, book = EMPTY_BOOK, time = 0;
  const dice = (max: number): number => {
    seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0;
    return ((seed ^ (seed >>> 13)) >>> 0) % max;
  };
  for (let k = 0; k < n; k += 1) {
    time += dice(4);
    const some = book.leases[dice(book.leases.length + 1)], owner = some !== undefined && dice(3) > 0 ? some.owner : OWNERS[dice(4)] ?? 'ann';
    const ask: Ask = {
      op: (['claim', 'claim', 'renew', 'release'] as const)[dice(4)] ?? 'claim', owner, path: PATHS[dice(10)] ?? 'src',
      id: some !== undefined && dice(3) > 0 ? some.id : dice(book.epoch + 2), now: Math.max(0, time - dice(6)), ttlMs: 1 + dice(25),
    };
    yield { book, ask };
    book = plain(book, ask).book;
  }
}
const holds = (l: AgentLease, file: string): boolean => file === l.path || file.startsWith(`${l.path}/`);
const FILES = PATHS.flatMap((p) => [p, `${p}/deep/file.ts`]);

test('it answers as the plain table does, and no file ever has two owners', () => {
  const seen = new Map<string, number>();
  for (const { book, ask } of turns(8000, 7)) {
    const said = proved(book, ask);
    assert.deepEqual(said, plain(book, ask));
    const { leases } = said.book, kind = `${ask.op} ${said.said}`;
    for (const file of FILES) assert.ok(new Set(leases.filter((l) => holds(l, file)).map((l) => l.owner)).size <= 1, `${file} has two owners`);
    assert.ok(said.book.clock >= book.clock && said.book.epoch >= book.epoch && leases.every((l) => l.until > said.book.clock && l.id <= said.book.epoch));
    seen.set(kind, (seen.get(kind) ?? 0) + 1);
  }
  assert.deepEqual([...seen.keys()].toSorted(), ['claim taken', 'claim yes', 'release not-yours', 'release yes', 'renew not-yours', 'renew yes']);
  assert.ok([...seen.values()].every((n) => n > 100), JSON.stringify([...seen]));
});

/** sha256 of what the file for every machine answers to `turns(n, start)`; where the proved program runs, it says the same. */
export function asProved(n: number, start: number): string {
  const file = createHash('sha256');
  for (const { book, ask } of turns(n, start)) {
    const question = asked(book, ask), said = askLeaseCore(question);
    if (PROGRAM !== null) assert.deepEqual(by(PROGRAM, question), Buffer.from(said));
    file.update(said);
  }
  return file.digest('hex');
}
test('the file for every machine answers as the proved program does', () => {
  assert.equal(asProved(1500, 1), PROVED);
});

function yes(said: LeaseSaid): { lease: AgentLease; book: LeaseBook } {
  assert.ok(said.said === 'yes', said.said);
  return said;
}
test('a release that comes late does not end the lease that came after', () => {
  const first = yes(claimLease(EMPTY_BOOK, 'ann', 'src', 100, 10));
  assert.equal(claimLease(first.book, 'bob', 'src/a', 109, 10).said, 'taken');
  const second = yes(claimLease(first.book, 'bob', 'src/a', 110, 10));
  assert.deepEqual([first.lease.id, second.lease.id, second.lease.until], [1, 2, 120]);
  for (const late of [releaseLease(second.book, 'ann', 1, 111), renewLease(second.book, 'ann', 1, 111, 50), releaseLease(second.book, 'ann', 2, 111)]) {
    assert.deepEqual(late, { said: 'not-yours', book: { ...second.book, clock: 111 } });
  }
  const third = yes(claimLease(yes(releaseLease(second.book, 'bob', 2, 112)).book, 'ann', 'src', 112, 5));
  assert.equal(releaseLease(third.book, 'bob', 2, 113).said, 'not-yours', 'the same release once more');
  assert.equal(yes(renewLease(third.book, 'ann', 3, 90, 5)).lease.until, 117, 'a clock that went back does not count');
});

test('numbers near the largest that a number can be, and a long book', () => {
  const far = Number.MAX_SAFE_INTEGER - 100, book = yes(claimLease({ clock: far, epoch: far, leases: [] }, 'ann', 'src', 0, 50)).book;
  assert.deepEqual(book, { clock: far, epoch: far + 1, leases: [{ id: far + 1, owner: 'ann', path: 'src', until: far + 50 }] });
  let many: LeaseBook = EMPTY_BOOK;
  for (let k = 0; k < 300; k += 1) many = yes(claimLease(many, `agent ${k}`, `${'folder/'.repeat(40)}${k}`, 1, 9)).book;
  const last = claimLease(many, 'one more', `${'folder/'.repeat(40)}299/x`, 1, 9);
  assert.ok(last.said === 'taken');
  assert.equal(last.by.owner, 'agent 299');
});

test('what is no question gets no answer', () => {
  for (const path of ['', '/src', 'src/', 'a//b', '.', '..', 'a/../b', 'a/./b']) {
    assert.throws(() => claimLease(EMPTY_BOOK, 'ann', path, 1, 1), /not a plain path/);
  }
  for (const ttlMs of [0, -1]) assert.throws(() => claimLease(EMPTY_BOOK, 'ann', 'src', 1, ttlMs), /some time/);
  for (const now of [-1, 1.5, Number.NaN, 2 ** 53]) assert.throws(() => releaseLease(EMPTY_BOOK, 'ann', 1, now), /not a whole number/);
  const short = leaseQuestion(0, EMPTY_BOOK, [{ id: 0, owner: 'ann', path: 'src', until: 0 }], 'ann', 0, 1, 1);
  const none = leaseQuestion(0, EMPTY_BOOK, [{ id: 0, owner: 'ann', path: '', until: 0 }], 'ann', 0, 1, 1);
  for (const q of [[], [3, ...short.slice(1)], short.slice(0, -1), [...short, 0], none, leaseQuestion(0, EMPTY_BOOK, [], 'ann', 0, 1, 1), short.slice(0, 44)]) {
    for (const said of [askLeaseCore(q), ...(PROGRAM === null ? [] : [by(PROGRAM, q)])]) assert.deepEqual([...said], [255]);
  }
  assert.throws(() => renewLease({ clock: 0, epoch: 1, leases: [{ id: 1, owner: 'ann', path: '', until: 9 }] }, 'ann', 1, 1, 1), InvariantError);
});
