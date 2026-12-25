// The rules, as cases any database can be put through, run here on SQLite. Run them against yours too, after your own
// migration, grants and row-level security: import { APPROVAL_CASES } from this file, then
// for (const c of APPROVAL_CASES) test(c.name, () => c.check(bench)).
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { everyStop } from '../dst/index.ts';
import { createApprovals, digestOf, runAsync, runSync, sqlite, twoAbove } from './approvals.ts';
import type { Actor, Approvals, Ask, Json, Proposal, Query, Row, State, Steps } from './approvals.ts';

export interface Bench {
  /** Runs the steps in one committed transaction, as the role the app uses. */
  run<T>(steps: Steps<T>): Promise<T>;
  /** Runs one statement with $1-style parameters in its own transaction, as the same role. */
  sql(statement: string, params?: Query['params']): Promise<readonly Row[]>;
  /** Use these when row-level security only admits tenants it knows. Default: fresh words. */
  scopes?(): readonly [string, string];
}
export interface ApprovalCase { readonly name: string; check(bench: Bench): Promise<void> }

const agent: Actor = { id: 'agent-1', human: false };
const [ann, bob, cat] = ['ann', 'bob', 'cat'].map((id): Actor => ({ id, human: true })) as [Actor, Actor, Actor];

interface Kit {
  readonly bench: Bench; readonly approvals: Approvals; readonly may: Set<string>; readonly limit: { minor: number }; readonly ask: Ask; readonly other: string
  readonly approve: (p: Proposal, by: Actor) => Promise<Proposal>
  readonly refused: (steps: Steps<unknown>, code: string) => Promise<void>
  readonly sqlRefused: (statement: Query, code: RegExp) => Promise<void>
  readonly state: (p: Proposal) => Promise<State>
}
function kit(bench: Bench, ttlMs = 60_000): Kit {
  const may = new Set(['ann', 'bob', 'cat']);
  const limit = { minor: 100_00 };
  const approvals = createApprovals({
    needs: (ask, proposer) => (ask.kind === 'note' && proposer.human ? 0 : twoAbove({ USD: limit.minor })(ask)),
    mayApprove: (person, asked) => may.has(person) || may.has(`${person}:${asked.kind}`),
    ttlMs,
  });
  const [scope, other] = bench.scopes?.() ?? [`s-${randomUUID()}`, `s-${randomUUID()}`];
  const body = { to: 'Ola', lines: [{ what: 'design', minor: 50_00 }] };
  const ask: Ask = { scope, kind: 'pay', subject: `invoice-${randomUUID()}`, amountMinor: 50_00, currency: 'USD', body };
  const refused = async (steps: Steps<unknown>, code: string): Promise<void> => { await assert.rejects(bench.run(steps), { code: `APPROVAL_${code}` }); };
  return {
    bench, approvals, may, limit, ask, other, refused,
    approve: (p, by) => bench.run(approvals.decide({ scope: p.ask.scope, id: p.id, digest: p.digest, by, verdict: 'approve' })),
    sqlRefused: async (statement, code) => { await assert.rejects(bench.sql(statement.sql, statement.params), code); },
    state: async (p) => (await bench.run(approvals.read(p.ask.scope, p.id))).state,
  };
}
/** What a buggy app or a person at a prompt would type, going round approvals.ts. */
const row = (p: Proposal, over: { id?: string; version?: number; digest?: string; needs?: number; subject?: string } = {}): Query => ({
  sql: `insert into approval_proposal (id, scope, kind, subject, version, digest, body, proposer, proposer_human, needs, ttl_ms)
    values ($1, $2, $3, $4, $5, $6, 'null', 'agent-1', 0, $7, 60000)`,
  params: [over.id ?? randomUUID(), p.ask.scope, p.ask.kind, over.subject ?? p.ask.subject, over.version ?? 1, over.digest ?? p.digest, over.needs ?? 1],
});
const vote = (p: Proposal, actor: string, human: 0 | 1, verdict = 'approve'): Query => ({
  sql: 'insert into approval_decision (scope, proposal_id, actor, actor_human, verdict, reason) values ($1, $2, $3, $4, $5, $6)',
  params: [p.ask.scope, p.id, actor, human, verdict, 'because'],
});
const startRow = (p: Proposal, scope = p.ask.scope): Query => ({
  sql: "insert into approval_start (scope, proposal_id, actor) values ($1, $2, 'agent-1')", params: [scope, p.id],
});
const finishRow = (p: Proposal): Query => ({
  sql: "insert into approval_finish (scope, proposal_id, ok, result) values ($1, $2, 1, 'null')", params: [p.ask.scope, p.id],
});
const REWRITES = [
  'update approval_proposal set needs = 0', 'delete from approval_proposal', "update approval_decision set actor = 'x'", 'delete from approval_decision',
  "update approval_start set actor = 'x'", 'delete from approval_start', 'update approval_finish set ok = 0', 'delete from approval_finish',
];
const inTurn = <T>(all: readonly T[], each: (x: T) => Promise<void>): Promise<void> => all.reduce((before, x) => before.then(() => each(x)), Promise.resolve());

/** What can happen to a proposal, in the bytes of formal/approvals-core: a kind, then up to five values. */
export type Happening = readonly number[];
/** sha256 of the answers of the proved program to `HISTORIES`: formal/approvals-proof.test.ts asks it again. */
export const PROVED_ANSWERS = '924c7e15072a9592d8d523d873d915b9b109e222a60d5bc7b3c16e47695928b6';
const WORDS = ['', 'CLOSED', 'NOT_ALLOWED', 'REASON', 'HUMAN', 'SELF', 'RACE', 'NOT_READY', 'UNFINISHED'];
const STANDS: readonly State[] = ['waiting', 'approved', 'started', 'done', 'failed', 'withdrawn', 'rejected', 'replaced', 'expired'];
/** Histories of one proposal each: who proposes it for whom, then up to nine things that people, agents and a crash try next, allowed or not. */
export const HISTORIES: readonly (readonly Happening[])[] = ((many: number, start: number) => {
  let seed = start;
  const next = (n: number): number => {
    seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0;
    return ((seed ^ (seed >>> 13)) >>> 0) % n;
  };
  const most = (): number => next(8) === 0 ? 0 : 1;
  const happens = (): Happening => {
    const kind = [1, 1, 1, 1, 4, 4, 5, 5, 2, 3, 6][next(11)] ?? 1;
    if (kind === 6) return [6, next(3), next(2), 0, 0, 0];
    return kind >= 4 ? [kind, kind === 5 ? next(2) : 0, 0, 0, 0, 0] : [kind, next(5), most(), most(), 0, 0];
  };
  return Array.from({ length: many }, () => {
    const proposer = next(5), needs = next(4), human = next(2), late = next(12) === 0 ? 1 : 0;
    const first = [0, needs, proposer, next(3) === 0 ? next(5) : proposer, human, late];
    return needs === 0 && human === 0 ? [first] : [first, ...Array.from({ length: 1 + next(9) }, happens)];
  });
})(160, 20261224);
export const digestOfAnswers = (answers: readonly number[]): string => createHash('sha256').update(Buffer.from(answers)).digest('hex');

/** Lets one history happen in a database, by raw rows. Two numbers for each: what it said, and where the proposal then stands. */
async function relive(bench: Bench, history: readonly Happening[]): Promise<number[]> {
  const scope = bench.scopes?.()[0] ?? `s-${randomUUID()}`, subject = randomUUID(), said: number[] = [];
  let id = '', version = 0;
  const propose = (needs: number, proposer: number, gainer: number | null, human: number, late: number): Query => ({
    sql: `insert into approval_proposal (id, scope, kind, subject, version, digest, for_person, body, proposer, proposer_human, needs, ttl_ms)
      values ($1, $2, 'pay', $3, $4, $5, $6, 'null', $7, $8, $9, $10)`,
    params: [randomUUID(), scope, subject, version + 1, 'a'.repeat(64), gainer === null || gainer === proposer ? null : `p${gainer}`,
      `p${proposer}`, human, needs, late === 1 ? 1 : 3_600_000],
  });
  const asked = ([kind = 0, a = 0, b = 0, c = 0, d = 0, e = 0]: Happening): Query => {
    if (kind === 0) return propose(a, b, c, d, e);
    if (kind === 6) return propose(a, 9, null, b, 0);
    if (kind === 4) return { sql: "insert into approval_start (scope, proposal_id, actor) values ($1, $2, 'x')", params: [scope, id] };
    if (kind === 5) return { sql: "insert into approval_finish (scope, proposal_id, ok, result) values ($1, $2, $3, 'null')", params: [scope, id, a] };
    return { sql: 'insert into approval_decision (scope, proposal_id, actor, actor_human, verdict, reason) values ($1, $2, $3, $4, $5, $6)',
      params: [scope, id, `p${a}`, b, ['approve', 'reject', 'withdraw'][kind - 1] ?? '', c === 1 ? 'because' : ' '] };
  };
  await inTurn(history, async (what) => {
    const query = asked(what);
    const word = await bench.sql(query.sql, query.params).then(() => '', (e: unknown) =>
      /APPROVAL_([A-Z_]+):/.exec(String(e))?.[1] ?? assert.fail(e instanceof Error ? e : String(e)));
    if (word === '' && (what[0] === 0 || what[0] === 6)) { version++; if (id === '') id = String(query.params[0]); }
    said.push(WORDS.indexOf(word));
    if (what[0] === 0 && what[5] === 1) await new Promise((done) => { setTimeout(done, 5); }); // it was given one millisecond
    const [now] = id === '' ? [] : await bench.sql('select state from approval_state where scope = $1 and id = $2', [scope, id]);
    said.push(now ? STANDS.findIndex((s) => s === now['state']) : 255);
  });
  return said;
}

export const APPROVAL_CASES: readonly ApprovalCase[] = [
  {
    name: 'whatever people, agents and crashes try in whatever order, a proposal ends where the proved rule says',
    async check(bench) {
      const all: number[] = [];
      await inTurn(HISTORIES, async (history) => { all.push(...await relive(bench, history)); });
      assert.equal(digestOfAnswers(all), PROVED_ANSWERS);
    },
  },
  {
    name: 'an approved ask starts once, and a retry gets the first answer back',
    async check(bench) {
      const { approvals, ask, approve, refused, state } = kit(bench);
      const p = await bench.run(approvals.propose(ask, agent));
      assert.deepEqual([p.state, p.version, p.needs, p.approvers, p.ask, p.proposer], ['waiting', 1, 1, [], ask, agent]);
      await refused(approvals.start(ask, agent), 'NOT_READY');
      const yes = await approve(p, ann);
      assert.deepEqual([yes.state, yes.approvers], ['approved', ['ann']]);
      const go = await bench.run(approvals.start(ask, agent));
      assert.deepEqual([go.again, go.proposal.state], [false, 'started']);
      await refused(approvals.start(ask, agent), 'UNFINISHED');
      await bench.run(approvals.finish(ask.scope, p.id, true, { receipt: 'r-1' }));
      const retry = await bench.run(approvals.start(ask, agent));
      assert.deepEqual([retry.again, retry.proposal.result], [true, { receipt: 'r-1' }]);
      assert.equal((await bench.run(approvals.propose(ask, agent))).id, p.id, 'proposing a finished thing again does not make a second one');
      await refused(approvals.finish(ask.scope, p.id, false, null), 'CLOSED');
      assert.equal(await state(p), 'done');
    },
  },
  {
    name: 'nobody approves their own proposal, or one they gain from, even with a raw insert',
    async check(bench) {
      const { approvals, ask, approve, refused, sqlRefused } = kit(bench);
      const own = await bench.run(approvals.propose({ ...ask, forPerson: 'bob' }, ann));
      const by = (who: Actor): Steps<Proposal> => approvals.decide({ scope: ask.scope, id: own.id, digest: own.digest, by: who, verdict: 'approve' });
      await refused(by(ann), 'SELF');
      await refused(by(bob), 'SELF');
      await sqlRefused(vote(own, 'ann', 1), /APPROVAL_SELF/);
      await sqlRefused(vote(own, 'bob', 1), /APPROVAL_SELF/);
      assert.equal((await approve(own, cat)).state, 'approved');
    },
  },
  {
    name: 'an agent cannot approve, and cannot propose something that needs no approval',
    async check(bench) {
      const { approvals, ask, may, refused, sqlRefused, state } = kit(bench);
      may.add('agent-2');
      const p = await bench.run(approvals.propose(ask, agent));
      await refused(approvals.decide({ scope: ask.scope, id: p.id, digest: p.digest, by: { id: 'agent-2', human: false }, verdict: 'approve' }), 'HUMAN');
      await sqlRefused(vote(p, 'agent-2', 0), /APPROVAL_HUMAN/);
      await sqlRefused(row(p, { subject: 'free', needs: 0 }), /APPROVAL_HUMAN/);
      assert.equal(await state(p), 'waiting');
      const note: Ask = { scope: ask.scope, kind: 'note', subject: ask.subject, body: 'my own words' };
      assert.equal((await bench.run(approvals.propose(note, ann))).state, 'approved', 'a person may need nobody, when the policy says so');
      assert.equal((await bench.run(approvals.start(note, agent))).again, false, 'who proposed it sets the rule, not who carries it out');
    },
  },
  {
    name: 'a change makes a new version that nobody has approved, and the old approval covers neither',
    async check(bench) {
      const { approvals, ask, approve, refused, state } = kit(bench);
      const first = await bench.run(approvals.propose(ask, agent));
      await approve(first, ann);
      const dearer: Ask = { ...ask, amountMinor: 60_00 };
      await refused(approvals.start(dearer, agent), 'CHANGED');
      const second = await bench.run(approvals.propose(dearer, agent));
      assert.deepEqual([second.version, second.state, await state(first)], [2, 'waiting', 'replaced']);
      await refused(approvals.start(dearer, agent), 'NOT_READY');
      await refused(approvals.start(ask, agent), 'CHANGED');
      await refused(approvals.decide({ scope: ask.scope, id: first.id, digest: first.digest, by: bob, verdict: 'approve' }), 'CLOSED');
      await refused(approvals.decide({ scope: ask.scope, id: second.id, digest: first.digest, by: bob, verdict: 'approve' }), 'CHANGED');
      await approve(second, bob);
      const others: Partial<Ask>[] = [{ forPerson: 'bob' }, { currency: 'EUR' }, { body: { to: 'Eve' } }];
      await inTurn(others, (over) => refused(approvals.start({ ...dearer, ...over }, agent), 'CHANGED'));
      assert.equal((await bench.run(approvals.start(dearer, agent))).again, false);
    },
  },
  {
    name: 'proposing the same thing again is a retry and keeps its approvals',
    async check(bench) {
      const { approvals, ask, approve } = kit(bench);
      const p = await bench.run(approvals.propose(ask, agent));
      await approve(p, ann);
      const reordered = { lines: [{ minor: 50_00, what: 'design' }], to: 'Ola' };
      const same: Ask = { body: reordered, currency: 'USD', amountMinor: 50_00, subject: ask.subject, kind: 'pay', scope: ask.scope };
      const again = await bench.run(approvals.propose(same, agent));
      assert.deepEqual([again.id, again.state], [p.id, 'approved']);
      assert.deepEqual((await approve(p, ann)).approvers, ['ann'], 'a second click is not a second approver');
      const big: Ask = { ...ask, subject: `${ask.subject}-big`, amountMinor: 500_00 };
      const half = await approve(await bench.run(approvals.propose(big, agent)), ann);
      const retried = await bench.run(approvals.propose(big, agent));
      assert.deepEqual([retried.id, retried.state, retried.approvers], [half.id, 'waiting', ['ann']], 'half way there is kept too');
    },
  },
  {
    name: 'above the limit two different people must approve, and the limit at the time it starts counts too',
    async check(bench) {
      const { approvals, ask, approve, limit, refused, sqlRefused } = kit(bench);
      const big: Ask = { ...ask, amountMinor: 500_00 };
      const p = await bench.run(approvals.propose(big, agent));
      assert.equal((await approve(p, ann)).state, 'waiting');
      await sqlRefused(vote(p, 'ann', 1), /APPROVAL_RACE/);
      assert.equal((await approve(p, bob)).state, 'approved');
      const small = await bench.run(approvals.propose({ ...ask, subject: 'small' }, agent));
      await approve(small, ann);
      limit.minor = 10_00;
      await refused(approvals.start({ ...ask, subject: 'small' }, agent), 'NOT_ALLOWED');
      limit.minor = Number.NaN;
      await refused(approvals.start({ ...ask, subject: 'small' }, agent), 'NOT_ALLOWED');
      const broken = createApprovals({ needs: () => Number.NaN, mayApprove: () => true, ttlMs: 60_000 });
      await refused(broken.start({ ...ask, subject: 'small' }, agent), 'INPUT');
      await refused(broken.propose({ ...ask, subject: 'other' }, agent), 'INPUT');
      const sums: Partial<Ask>[] = [{}, { amountMinor: 1, currency: 'JPY' }, { amountMinor: 10_00, currency: 'USD' }, { amountMinor: 10_01, currency: 'USD' }];
      const { amountMinor: _, currency: __, ...plain } = ask;
      const people = sums.map((sum) => twoAbove({ USD: 10_00 })({ ...plain, ...sum }));
      assert.deepEqual(people, [1, 2, 1, 2], 'a currency with no limit needs two');
      await approve(small, cat);
      assert.equal((await bench.run(approvals.start({ ...ask, subject: 'small' }, agent))).again, false);
    },
  },
  {
    name: 'an approval stops counting when the approver loses the right before it starts',
    async check(bench) {
      const { approvals, ask, approve, may, refused } = kit(bench);
      const p = await bench.run(approvals.propose(ask, agent));
      await approve(p, ann);
      may.delete('ann');
      await refused(approvals.start(ask, agent), 'NOT_ALLOWED');
      await refused(approvals.decide({ scope: ask.scope, id: p.id, digest: p.digest, by: ann, verdict: 'reject', reason: 'x' }), 'NOT_ALLOWED');
    },
  },
  {
    name: 'the right to approve can depend on what is asked, and nothing starts that nobody proposed',
    async check(bench) {
      const { approvals, ask, approve, may, refused } = kit(bench);
      may.clear();
      may.add('ann:pay');
      const gift: Ask = { ...ask, kind: 'gift' };
      await refused(approvals.start(ask, agent), 'UNKNOWN');
      const [pay, other] = [await bench.run(approvals.propose(ask, agent)), await bench.run(approvals.propose(gift, agent))];
      await refused(approvals.decide({ scope: gift.scope, id: other.id, digest: other.digest, by: ann, verdict: 'approve' }), 'NOT_ALLOWED');
      await approve(pay, ann);
      assert.equal((await bench.run(approvals.start(ask, agent))).proposal.state, 'started');
    },
  },
  {
    name: 'one rejection stops it, even after an approval, and needs a reason',
    async check(bench) {
      const { approvals, ask, approve, refused, state } = kit(bench);
      const p = await bench.run(approvals.propose(ask, agent));
      await approve(p, ann);
      const no = (reason?: string): Steps<Proposal> =>
        approvals.decide({ scope: ask.scope, id: p.id, digest: p.digest, by: bob, verdict: 'reject', ...(reason === undefined ? {} : { reason }) });
      await refused(no(), 'REASON');
      await refused(no('  '), 'REASON');
      assert.equal((await bench.run(no('wrong bank'))).state, 'rejected');
      await refused(approvals.start(ask, agent), 'NOT_READY');
      const again = await bench.run(approvals.propose(ask, agent));
      assert.deepEqual([again.version, again.state, await state(p)], [2, 'waiting', 'rejected'], 'asking again is allowed and starts from nothing');
    },
  },
  {
    name: 'only the proposer withdraws',
    async check(bench) {
      const { approvals, ask, approve, refused } = kit(bench);
      const p = await bench.run(approvals.propose(ask, agent));
      await approve(p, ann);
      const withdraw = (by: Actor): Steps<Proposal> => approvals.decide({ scope: ask.scope, id: p.id, digest: p.digest, by, verdict: 'withdraw' });
      await refused(withdraw(bob), 'NOT_ALLOWED');
      assert.equal((await bench.run(withdraw(agent))).state, 'withdrawn');
      await refused(approvals.start(ask, agent), 'NOT_READY');
    },
  },
  {
    name: 'an approval runs out by the database clock',
    async check(bench) {
      const { approvals, ask, approve, refused } = kit(bench);
      const brief = kit(bench, 1).approvals;
      const p = await bench.run(brief.propose(ask, agent));
      while ((await bench.run(brief.read(ask.scope, p.id))).state !== 'expired') { /* one millisecond, read from the database */ }
      await refused(approvals.decide({ scope: ask.scope, id: p.id, digest: p.digest, by: ann, verdict: 'approve' }), 'CLOSED');
      await refused(approvals.start(ask, agent), 'NOT_READY');
      const next = await bench.run(approvals.propose(ask, agent));
      assert.equal((await approve(next, ann)).state, 'approved');
    },
  },
  {
    name: 'history cannot be edited or removed',
    async check(bench) {
      const { approvals, ask, approve, sqlRefused, state } = kit(bench);
      const p = await bench.run(approvals.propose(ask, agent));
      await approve(p, ann);
      await bench.run(approvals.start(ask, agent));
      await bench.run(approvals.finish(ask.scope, p.id, true, null));
      await inTurn(REWRITES, (sql) => sqlRefused({ sql, params: [] }, /APPROVAL_FIXED|permission denied/));
      assert.equal(await state(p), 'done');
    },
  },
  {
    name: 'a raw insert cannot skip a step',
    async check(bench) {
      const { approvals, ask, approve, sqlRefused, state, other } = kit(bench);
      const p = await bench.run(approvals.propose(ask, agent));
      await sqlRefused(startRow(p), /APPROVAL_NOT_READY/);
      await sqlRefused(finishRow(p), /APPROVAL_CLOSED/);
      await sqlRefused(row(p, { version: 1 }), /APPROVAL_RACE/);
      await sqlRefused(row(p, { version: 3 }), /APPROVAL_RACE/);
      await sqlRefused(startRow({ ...p, id: 'nope' }), /APPROVAL_UNKNOWN/);
      await approve(p, ann);
      await sqlRefused(startRow(p, other), /APPROVAL_UNKNOWN|row-level security/);
      await bench.sql(startRow(p).sql, startRow(p).params);
      await sqlRefused(startRow(p), /APPROVAL_NOT_READY/);
      await sqlRefused(vote(p, 'bob', 1, 'reject'), /APPROVAL_CLOSED/);
      assert.equal(await state(p), 'started');
    },
  },
  {
    name: 'started with no outcome blocks everything until a person settles it',
    async check(bench) {
      const { approvals, ask, approve, refused, state } = kit(bench);
      const p = await bench.run(approvals.propose(ask, agent));
      await approve(p, ann);
      await bench.run(approvals.start(ask, agent));
      await refused(approvals.start(ask, agent), 'UNFINISHED');
      await refused(approvals.propose({ ...ask, amountMinor: 1 }, agent), 'UNFINISHED');
      await bench.run(approvals.finish(ask.scope, p.id, false, 'the bank refused it'));
      assert.equal(await state(p), 'failed');
      assert.deepEqual(await bench.run(approvals.propose(ask, agent)).then((n) => [n.version, n.state]), [2, 'waiting']);
    },
  },
  {
    name: 'a stored proposal that does not match its fingerprint is never shown or used',
    async check(bench) {
      const { approvals, ask, refused } = kit(bench);
      const p = await bench.run(approvals.propose(ask, agent));
      const id = randomUUID();
      const forged = row(p, { id, subject: 'forged', digest: 'a'.repeat(64) });
      await bench.sql(forged.sql, forged.params);
      await refused(approvals.read(ask.scope, id), 'CHANGED');
      await refused(approvals.start({ ...ask, subject: 'forged' }, agent), 'CHANGED');
    },
  },
  {
    name: 'one tenant cannot see or decide for another',
    async check(bench) {
      const { approvals, ask, other, refused } = kit(bench);
      const p = await bench.run(approvals.propose(ask, agent));
      await refused(approvals.read(other, p.id), 'UNKNOWN');
      await refused(approvals.decide({ scope: other, id: p.id, digest: p.digest, by: ann, verdict: 'approve' }), 'UNKNOWN');
      assert.deepEqual((await bench.run(approvals.waiting(ask.scope))).map((x) => x.id), [p.id]);
      assert.ok(!(await bench.run(approvals.waiting(other))).some((x) => x.id === p.id));
    },
  },
  {
    name: 'an ask that hides something is refused',
    async check(bench) {
      const { approvals, ask, refused } = kit(bench);
      const bad: Partial<Record<keyof Ask, unknown>>[] = [
        { amountMinor: Number.MIN_VALUE }, { amountMinor: -1 }, { amountMinor: 2 ** 53 }, { currency: undefined }, { currency: 'usd' },
        { subject: ' ' }, { scope: '' },
        { body: { to: undefined } }, { body: new Date(0) }, { body: [Number.NaN] }, { body: 'a\0b' }, { body: '\uD800' }, { body: () => 1 },
      ];
      // Each value comes in as untyped JSON would, past the compiler.
      await inTurn(bad, (over) => refused(approvals.propose(Object.assign({ ...ask }, over), agent), 'INPUT'));
      assert.equal(digestOf({ ...ask, body: { a: 1, b: [true, null] } }), digestOf({ ...ask, body: { b: [true, null], a: 1 } }));
      const seen = new Set(([1, '1', null, [], {}, '', [1], { a: 1 }, { a: '1' }] satisfies Json[]).map((body) => digestOf({ ...ask, body })));
      assert.equal(seen.size, 9, 'different content never shares a fingerprint');
    },
  },
];

const RULES = readFileSync(new URL('approvals.sqlite.sql', import.meta.url), 'utf8');
function open(): { db: DatabaseSync; bench: Bench } {
  const db = new DatabaseSync(':memory:');
  db.exec(RULES);
  const bench: Bench = {
    run: <T>(steps: Steps<T>) => new Promise<T>((resolve) => { resolve(runSync(steps, sqlite(db))); }),
    sql: (statement, params = []) => new Promise<readonly Row[]>((resolve) => { resolve(sqlite(db)(statement, params)); }),
  };
  return { db, bench };
}

describe('approvals on SQLite', () => {
  for (const c of APPROVAL_CASES) test(c.name, async () => { await assert.doesNotReject(c.check(open().bench)); });

  const ask: Ask = { scope: 's', kind: 'post', subject: 'p-1', body: 'hello' };
  const approvals = createApprovals({ needs: () => 1, mayApprove: () => true, ttlMs: 60_000 });

  test('whatever a program was stopped after, what was approved is sent at most once, and a send nobody heard back from is said to be unfinished', async () => {
    const bot = { id: 'bot', human: false }, ann = { id: 'ann', human: true };
    const seen = await everyStop({
      world: () => ({ db: open().db, sent: 0, unfinished: false }),
      start: async (w, life) => {
        const db = life.on({ run: sqlite(w.db) }, 'db'), post = life.on({ send: async () => { w.sent++; } }, 'post');
        const go = <T>(steps: Steps<T>): T => runSync(steps, (statement, params) => db.run(statement, params));
        try {
          const p = go(approvals.propose(ask, bot));
          if (p.state === 'waiting') go(approvals.decide({ scope: 's', id: p.id, digest: p.digest, by: ann, verdict: 'approve' }));
          const started = go(approvals.start(ask, bot));
          if (started.again) return;
          await post.send();
          go(approvals.finish('s', started.proposal.id, true, { sent: true }));
        } catch (e) { if (!(e instanceof Error && 'code' in e && e.code === 'APPROVAL_UNFINISHED')) throw e; w.unfinished = true; }
      },
      holds: (w) => { assert.ok(w.sent === 1 || (w.sent === 0 && w.unfinished), `sent ${w.sent} times, unfinished: ${w.unfinished}`); },
    });
    assert.ok(seen.runs > 100);
  });

  test('running the rules again keeps the history and the rules', () => {
    const { db } = open();
    const p = runSync(approvals.propose(ask, { id: 'agent', human: false }), sqlite(db));
    db.exec(RULES);
    assert.equal(runSync(approvals.read('s', p.id), sqlite(db)).state, 'waiting');
    assert.throws(() => db.exec('delete from approval_proposal'), /APPROVAL_FIXED/);
  });

  test('mayApprove can ask the database, and both runners give the same answer', async () => {
    const { db } = open();
    db.exec("create table boss (id text); insert into boss values ('ann')");
    function* mayApprove(person: string): Steps<boolean> { return (yield { sql: 'select 1 from boss where id = $1', params: [person] }).length > 0; }
    const asked = createApprovals({ needs: () => 1, ttlMs: 60_000, mayApprove });
    const p = runSync(asked.propose(ask, { id: 'agent', human: false }), sqlite(db));
    const by = (id: string) => asked.decide({ scope: 's', id: p.id, digest: p.digest, by: { id, human: true }, verdict: 'approve' });
    assert.throws(() => runSync(by('bob'), sqlite(db)), { code: 'APPROVAL_NOT_ALLOWED' });
    const query = sqlite(db);
    assert.equal((await runAsync(by('ann'), (sql, params) => Promise.resolve(query(sql, params)))).state, 'approved');
  });

  test('a driver error that is not a rule passes through untouched', async () => {
    const lost = new Error('connection lost');
    await assert.rejects(runAsync(approvals.read('s', 'x'), () => Promise.reject(lost)), (e) => e === lost);
    assert.throws(() => runSync(approvals.read('s', 'x'), () => { throw lost; }), (e) => e === lost);
  });
});
