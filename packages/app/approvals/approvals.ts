// Approvals: one party proposes an exact thing, someone else approves exactly what they read, and it happens once.
//
// There are four kinds of fact and no row is ever changed: proposed, decided, started, finished. The approval_state view
// works out where a proposal stands, and the database refuses a fact that does not fit. A raw INSERT, a second tab and a
// retry meet the same rules as this file, which only words the question and reads the answer.
//   change it     a new version, which nobody has approved yet
//   do it twice   the second start is refused; a retry of a finished one gets the first answer back
//   approve own   refused, and so is approval by whoever gains from it, or by an agent
//
// Run approvals.pg.sql or approvals.sqlite.sql first; both can be run again to upgrade. Every function here is a generator
// of queries, so one body serves an async Postgres driver (runAsync) and node:sqlite (runSync):
//   const go = await runAsync(approvals.start(ask, by), (sql, params) => tx.query(sql, params).then((r) => r.rows));
// Effect in the same database: start, do it, finish, in one transaction. Effect outside it (a post, a payout): commit the
// start, do it, then finish. A crash in between leaves it "started" for a person to settle; it is never tried twice.
import { createHash, randomUUID } from 'node:crypto';

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
/** `id` names the person, not the account: two accounts of one person are one approver. */
export interface Actor { readonly id: string; readonly human: boolean }
/** Everything the approver has to see. Change any of it and the approval no longer covers it. */
export interface Ask {
  /** The tenant. Use one fixed word when the database holds a single business. */
  readonly scope: string;
  readonly kind: string;
  /** The one thing this is about. To do the same thing again, name a new subject (the week, the invoice, the post). */
  readonly subject: string;
  /** Who gains from it, when that is a person: they cannot approve it, whoever proposed it. */
  readonly forPerson?: string;
  /** Whole minor units, always with a currency. */
  readonly amountMinor?: number;
  readonly currency?: string;
  readonly body: Json;
}
export type Verdict = 'approve' | 'reject' | 'withdraw';
export type State = 'waiting' | 'approved' | 'rejected' | 'withdrawn' | 'replaced' | 'expired' | 'started' | 'done' | 'failed';
export interface Proposal {
  readonly id: string;
  readonly version: number;
  readonly digest: string;
  readonly state: State;
  readonly ask: Ask;
  readonly proposer: Actor;
  readonly needs: number;
  readonly approvers: readonly string[];
  readonly result: Json;
}

export interface Query { readonly sql: string; readonly params: readonly (string | number | null)[] }
export type Row = Readonly<Record<string, unknown>>;
export type Steps<T> = Generator<Query, T, readonly Row[]>;

export interface Policy {
  /** How many different people must approve. Asked when it is proposed and again when it starts; the higher answer counts. */
  needs(ask: Ask, proposer: Actor): number;
  /** May this person approve this? Asked at the approval and again at the start, so a right taken away in between counts. */
  mayApprove(person: string, ask: Ask): boolean | Steps<boolean>;
  /** How long a proposal can wait, approved or not, before it must be made again. */
  readonly ttlMs: number;
}

export class ApprovalError extends Error {
  readonly code: string;
  constructor(code: string, why: string, options?: ErrorOptions) {
    super(`${code}: ${why}`, options);
    this.name = 'ApprovalError';
    this.code = code;
  }
}
const refuse = (code: string, why: string): never => { throw new ApprovalError(`APPROVAL_${code}`, why); };

const isList = (v: Json): v is readonly Json[] => Array.isArray(v);
/** One spelling per value. Refuses what an approver could not have seen: a missing field, a class instance, a broken string. */
function canonical(v: Json, at: string): string {
  if (v === null || typeof v === 'boolean') return String(v);
  if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : refuse('INPUT', `${at} is not a finite number`);
  if (typeof v === 'string') return /[\0\p{Surrogate}]/u.test(v) ? refuse('INPUT', `${at} is not clean text`) : JSON.stringify(v);
  if (isList(v)) return `[${v.map((x, i) => canonical(x, `${at}[${i}]`)).join(',')}]`;
  if (typeof v !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(v))) return refuse('INPUT', `${at} is not plain JSON`);
  return `{${Object.entries(v).toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => `${canonical(k, at)}:${canonical(x, `${at}.${k}`)}`).join(',')}}`;
}

/** The fingerprint of an ask: the approver's screen sends back the one it showed, and start works it out again. */
export function digestOf(ask: Ask): string {
  const { scope, kind, subject, forPerson = null, amountMinor = null, currency = null, body } = ask;
  if (![scope, kind, subject].every((s) => typeof s === 'string' && s.trim() !== '')) refuse('INPUT', 'scope, kind and subject must each name something');
  if (amountMinor !== null && !(Number.isSafeInteger(amountMinor) && amountMinor >= 0)) refuse('INPUT', `amountMinor ${amountMinor} is not whole minor units`);
  if ((amountMinor === null) !== (currency === null)) refuse('INPUT', 'an amount and its currency go together');
  if (currency !== null && !/^[A-Z]{3}$/.test(currency)) refuse('INPUT', `currency ${currency} is not a three-letter code`);
  return createHash('sha256').update(canonical({ scope, kind, subject, forPerson, amountMinor, currency, body }, 'ask')).digest('hex');
}

const text = (row: Row, key: string): string => String(row[key]);
/** Only for text this file wrote: canonical() made it, and a proposal's fingerprint covers it. */
// ast-grep-ignore: ban-floating-json-parse-unvalidated
const stored = (json: string): Json => JSON.parse(json);
const STATES: readonly State[] = ['waiting', 'approved', 'rejected', 'withdrawn', 'replaced', 'expired', 'started', 'done', 'failed'];
function toProposal(row: Row): Proposal {
  const state = STATES.find((s) => s === row['state']) ?? refuse('UNKNOWN', `state ${text(row, 'state')} is not one this version knows`);
  const approvers = stored(text(row, 'approvers'));
  const money = row['amount_minor'] === null ? {} : { amountMinor: Number(row['amount_minor']), currency: text(row, 'currency') };
  const ask: Ask = {
    scope: text(row, 'scope'), kind: text(row, 'kind'), subject: text(row, 'subject'), body: stored(text(row, 'body')), ...money,
    ...(row['for_person'] === null ? {} : { forPerson: text(row, 'for_person') }),
  };
  const id = text(row, 'id');
  if (digestOf(ask) !== row['digest']) refuse('CHANGED', `${id} no longer matches its own fingerprint; do not act on it`);
  return {
    id, version: Number(row['version']), digest: text(row, 'digest'), state, ask, needs: Number(row['needs']),
    approvers: approvers !== null && isList(approvers) ? approvers.map(String) : [],
    proposer: { id: text(row, 'proposer'), human: row['proposer_human'] === 'yes' },
    result: row['result'] === null ? null : stored(text(row, 'result')),
  };
}

const SELECT = 'select * from approval_state where scope = $1 and ';
function* latest(ask: Ask): Steps<Proposal | undefined> {
  const [row] = yield { sql: `${SELECT}kind = $2 and subject = $3 order by version desc limit 1`, params: [ask.scope, ask.kind, ask.subject] };
  return row && toProposal(row);
}
function* read(scope: string, id: string): Steps<Proposal> {
  const [row] = yield { sql: `${SELECT}id = $2`, params: [scope, id] };
  return row ? toProposal(row) : refuse('UNKNOWN', `there is no proposal ${id}`);
}
/** Oldest first: what a person has to look at. */
function* waiting(scope: string): Steps<readonly Proposal[]> {
  return (yield { sql: `${SELECT}state = 'waiting' order by at, id`, params: [scope] }).map(toProposal);
}
/** Say how it went. `ok: false` means it certainly did not happen; it can then be proposed again. */
function* finish(scope: string, id: string, ok: boolean, result: Json): Steps<Proposal> {
  const params = [scope, id, ok ? 1 : 0, canonical(result, 'result')];
  yield { sql: 'insert into approval_finish (scope, proposal_id, ok, result) values ($1, $2, $3, $4)', params };
  return yield* read(scope, id);
}

export interface Decision {
  readonly scope: string; readonly id: string; readonly by: Actor; readonly verdict: Verdict; readonly reason?: string
  /** The one that was on the person's screen. */
  readonly digest: string
}
/** `again` means it already happened: use `proposal.result` and do nothing. */
export interface Go { readonly again: boolean; readonly proposal: Proposal }
export interface Approvals {
  readonly propose: (ask: Ask, by: Actor) => Steps<Proposal>;
  readonly decide: (decision: Decision) => Steps<Proposal>;
  readonly start: (ask: Ask, by: Actor) => Steps<Go>;
  readonly finish: typeof finish;
  readonly read: typeof read;
  readonly waiting: typeof waiting;
}

/** Two people above the limit, one up to it. A currency with no limit, or a limit that is not whole minor units, needs two. */
export const twoAbove = (limits: Readonly<Record<string, number>>) => (ask: Ask): number => {
  const limit = limits[ask.currency ?? ''];
  return ask.amountMinor === undefined || (Number.isSafeInteger(limit) && ask.amountMinor <= Number(limit)) ? 1 : 2;
};

/** A proposal like this one still counts, so proposing it again is a retry and must not wipe its approvals. */
const STANDS: ReadonlySet<State> = new Set(['waiting', 'approved', 'started', 'done']);

export function createApprovals(policy: Policy): Approvals {
  const needed = (ask: Ask, proposer: Actor): number => {
    const n = policy.needs(ask, proposer);
    return Number.isSafeInteger(n) && n >= 0 ? n : refuse('INPUT', `the policy asks for ${n} approvals`);
  };
  function* may(person: string, ask: Ask): Steps<boolean> {
    const answer = policy.mayApprove(person, ask);
    return typeof answer === 'boolean' ? answer : yield* answer;
  }
  function* propose(ask: Ask, by: Actor): Steps<Proposal> {
    const digest = digestOf(ask);
    const last = yield* latest(ask);
    if (last?.digest === digest && STANDS.has(last.state)) return last;
    const id = randomUUID();
    yield {
      sql: `insert into approval_proposal (id, scope, kind, subject, version, digest, for_person, amount_minor, currency,
          body, proposer, proposer_human, needs, ttl_ms)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      params: [id, ask.scope, ask.kind, ask.subject, (last?.version ?? 0) + 1, digest, ask.forPerson ?? null, ask.amountMinor ?? null, ask.currency ?? null,
        canonical(ask.body, 'body'), by.id, by.human ? 1 : 0, needed(ask, by), policy.ttlMs],
    };
    return yield* read(ask.scope, id);
  }
  function* decide({ scope, id, digest, by, verdict, reason }: Decision): Steps<Proposal> {
    const p = yield* read(scope, id);
    if (p.digest !== digest) return refuse('CHANGED', `${id} is not what was on the screen; read it again`);
    if (verdict !== 'withdraw' && !(yield* may(by.id, p.ask))) return refuse('NOT_ALLOWED', `${by.id} may not decide ${p.ask.kind}`);
    if (verdict === 'approve' && p.approvers.includes(by.id)) return p;
    yield {
      sql: 'insert into approval_decision (scope, proposal_id, actor, actor_human, verdict, reason) values ($1, $2, $3, $4, $5, $6)',
      params: [scope, id, by.id, by.human ? 1 : 0, verdict, reason ?? null],
    };
    return yield* read(scope, id);
  }
  /** Call this with what is about to happen, worked out again from the real thing, not with what was approved. */
  function* start(ask: Ask, by: Actor): Steps<Go> {
    const p = (yield* latest(ask)) ?? refuse('UNKNOWN', `nobody has proposed ${ask.kind} for ${ask.subject}`);
    if (p.digest !== digestOf(ask)) return refuse('CHANGED', `${p.id} covers something else; propose what you are about to do`);
    if (p.state === 'done') return { again: true, proposal: p };
    if (p.state === 'started') return refuse('UNFINISHED', `${p.id} was started and nobody said how it went; look, then finish it`);
    if (p.state !== 'approved') return refuse('NOT_READY', `${p.id} is ${p.state}`);
    let standing = 0;
    for (const person of p.approvers) if (yield* may(person, p.ask)) standing += 1;
    const needs = Math.max(p.needs, needed(p.ask, p.proposer));
    if (standing < needs) return refuse('NOT_ALLOWED', `${p.id} has ${standing} approval(s) that still count and needs ${needs}`);
    yield { sql: 'insert into approval_start (scope, proposal_id, actor) values ($1, $2, $3)', params: [ask.scope, p.id, by.id] };
    return { again: false, proposal: yield* read(ask.scope, p.id) };
  }
  return { propose, decide, start, finish, read, waiting };
}

/** The database words its refusals "APPROVAL_CODE: why", whichever driver carries them. */
function reworded(e: unknown): unknown {
  const m = e instanceof Error ? /(APPROVAL_[A-Z_]+): ([^\n]*)/.exec(e.message) : null;
  return m && !(e instanceof ApprovalError) ? new ApprovalError(m[1] ?? '', m[2] ?? '', { cause: e }) : e;
}
export async function runAsync<T>(steps: Steps<T>, query: (sql: string, params: readonly (string | number | null)[]) => Promise<readonly Row[]>): Promise<T> {
  let step = steps.next();
  while (!step.done) {
    const rows = await query(step.value.sql, step.value.params).catch((e: unknown) => { throw reworded(e); });
    step = steps.next(rows);
  }
  return step.value;
}
export function runSync<T>(steps: Steps<T>, query: (sql: string, params: readonly (string | number | null)[]) => readonly Row[]): T {
  let step = steps.next();
  try {
    while (!step.done) step = steps.next(query(step.value.sql, step.value.params));
  } catch (e) { throw reworded(e); }
  return step.value;
}
/** The query function for a node:sqlite DatabaseSync. */
export const sqlite = (db: { prepare(sql: string): { all(...params: (string | number | null)[]): Row[] } }) =>
  (sql: string, params: readonly (string | number | null)[]): Row[] => db.prepare(sql.replaceAll(/\$(\d+)/g, '?$1')).all(...params);
