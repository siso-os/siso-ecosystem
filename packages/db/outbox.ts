// outbox: an event is written in the same transaction as the change it reports, and sent afterwards by a worker (at least once).
//   enqueueOutbox      only inside a transaction: the change and its event commit together, or neither does
//   claimOutboxBatch   FOR UPDATE SKIP LOCKED, so workers never wait for each other or take the same event; a claim is a lease, and an
//                      event whose worker died is claimed again when the lease runs out
//   ackOutbox          sent. Needs the claim it was given, so a worker that was too slow cannot settle another worker's event
//   nackOutbox         not sent: tried again after a growing delay, and set aside as `dead` once it has used up its attempts
//   withTenantTx       a transaction in which row level security sees exactly one tenant
// Every time is the database's own clock. Send outside the claim's transaction, and give the receiver the event id: a worker that dies
// between sending and ackOutbox sends twice.
import { findSecrets, parseJson } from '../contract/contract.api.ts';
import type { Brand } from '../contract/contract.api.ts';
import { invariant } from '../contract/index.ts';
import { inTransaction, type PgQueryable, type PgTxClient } from './pg-client.ts';

type Table = Brand<string, 'Table'>;
const tableName = (table: string): Table => {
  invariant(/^[a-z_][a-z0-9_]{0,50}(\.[a-z_][a-z0-9_]{0,50})?$/.test(table), `outbox: '${table}' is not a plain table name`);
  return table as Table;
};
/** The one thing that may be written into a statement is a checked table name; every value is a parameter. */
const sql = (text: TemplateStringsArray, ...tables: readonly Table[]): string => String.raw({ raw: text }, ...tables);
const count = (n: number, what: string, max = 2_147_483_647): number => {
  invariant(Number.isInteger(n) && n >= 1 && n <= max, `outbox: ${what} must be a whole number from 1 to ${max}, not ${n}`);
  return n;
};

/** The table and its two indexes, for a migration. */
export const outboxTableSql = (table = 'outbox'): string => {
  const t = tableName(table), index = table.replace('.', '_');
  return `CREATE TABLE ${t} (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id text NOT NULL CHECK (tenant_id <> ''),
  topic text NOT NULL CHECK (topic <> ''),
  dedupe_key text,
  payload jsonb NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'claimed', 'done', 'dead')),
  attempts integer NOT NULL DEFAULT 0,
  due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  claim uuid,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  settled_at timestamptz,
  CHECK ((state = 'claimed') = (claim IS NOT NULL)),
  UNIQUE (tenant_id, topic, dedupe_key)
);
CREATE INDEX ${index}_due ON ${t} (due_at, id) WHERE state IN ('pending', 'claimed')`;
};

export interface OutboxTable { readonly table?: string }
export interface NewOutboxEvent {
  readonly tenantId: string;
  readonly topic: string;
  /** Plain JSON. */
  readonly payload: unknown;
  /** The same key for the same tenant and topic is stored once. */
  readonly dedupeKey?: string;
  readonly delayMs?: number;
}
export interface OutboxEvent {
  readonly id: string;
  readonly tenantId: string;
  readonly topic: string;
  readonly payload: unknown;
  /** Which try this is, starting at 1. */
  readonly attempt: number;
  readonly claim: string;
}
export type OutboxClaim = Pick<OutboxEvent, 'id' | 'claim'>;

/** Stores an event and returns its id, or null when `dedupeKey` was already used. */
export async function enqueueOutbox(client: PgTxClient, event: NewOutboxEvent, o: OutboxTable = {}): Promise<string | null> {
  invariant(client.txStatus !== 'I', 'outbox: enqueue inside the transaction that makes the change, or a crash can keep one without the other');
  const payload: unknown = JSON.stringify(event.payload);
  invariant(typeof payload === 'string', 'outbox: the payload is not JSON');
  const { rows } = await client.query(sql`INSERT INTO ${tableName(o.table ?? 'outbox')} (tenant_id, topic, payload, dedupe_key, due_at)
    VALUES ($1, $2, $3::jsonb, $4, clock_timestamp() + $5::float8 * interval '1 millisecond')
    ON CONFLICT (tenant_id, topic, dedupe_key) DO NOTHING RETURNING id`, [event.tenantId, event.topic, payload, event.dedupeKey ?? null, event.delayMs ?? 0]);
  return rows[0]?.['id'] ?? null;
}

export interface ClaimOptions extends OutboxTable {
  readonly limit?: number;
  /** How long a worker may take before its events are given to another. */
  readonly leaseMs?: number;
  /** An event that was claimed this often without an answer is set aside: it may be what kills the worker. */
  readonly maxAttempts?: number;
}
export interface ClaimedBatch {
  readonly events: readonly OutboxEvent[];
  /** Events set aside by this call, because their last worker never answered. */
  readonly dead: readonly string[];
}
export async function claimOutboxBatch(client: PgQueryable, o: ClaimOptions = {}): Promise<ClaimedBatch> {
  const { table = 'outbox', limit = 20, leaseMs = 60_000, maxAttempts = 10 } = o;
  const { rows } = await client.query(sql`WITH due AS MATERIALIZED (
      SELECT id, attempts >= $3::int AS spent FROM ${tableName(table)}
      WHERE state IN ('pending', 'claimed') AND due_at <= clock_timestamp()
      ORDER BY due_at, id LIMIT $1::int FOR UPDATE SKIP LOCKED)
    UPDATE ${tableName(table)} AS o SET
      state = CASE WHEN spent THEN 'dead' ELSE 'claimed' END,
      claim = CASE WHEN spent THEN NULL ELSE gen_random_uuid() END,
      attempts = o.attempts + CASE WHEN spent THEN 0 ELSE 1 END,
      last_error = CASE WHEN o.state = 'claimed' THEN 'the worker never answered' ELSE o.last_error END,
      settled_at = CASE WHEN spent THEN clock_timestamp() END,
      due_at = clock_timestamp() + $2::float8 * interval '1 millisecond'
    FROM due WHERE o.id = due.id
    RETURNING o.id, o.tenant_id, o.topic, o.payload, o.attempts, o.claim, o.state`,
  [count(limit, 'limit', 10_000), count(leaseMs, 'leaseMs'), count(maxAttempts, 'maxAttempts')]);
  const events = rows.filter((r) => r['state'] === 'claimed').map((r): OutboxEvent => ({
    id: r['id'] ?? '', tenantId: r['tenant_id'] ?? '', topic: r['topic'] ?? '', payload: parseJson(r['payload'] ?? 'null'),
    attempt: Number(r['attempts']), claim: r['claim'] ?? '',
  }));
  // RETURNING promises no order.
  const byId = (a: string, b: string): number => (BigInt(a) < BigInt(b) ? -1 : 1);
  return { events: events.toSorted((a, b) => byId(a.id, b.id)), dead: rows.filter((r) => r['state'] === 'dead').map((r) => r['id'] ?? '').toSorted(byId) };
}

/** False when the claim is no longer ours: the lease ran out and another worker has the event, or it is settled already. */
export async function ackOutbox(client: PgQueryable, event: OutboxClaim, o: OutboxTable = {}): Promise<boolean> {
  const { rowCount } = await client.query(sql`UPDATE ${tableName(o.table ?? 'outbox')} SET
      state = 'done', claim = NULL, last_error = NULL, settled_at = clock_timestamp()
    WHERE id = $1 AND claim = $2::uuid`, [event.id, event.claim]);
  return rowCount === 1;
}

export interface NackOptions extends OutboxTable {
  readonly error: string;
  readonly maxAttempts?: number;
  /** The delay after the first failure. It doubles with each one after it, up to `capMs`. */
  readonly baseMs?: number;
  readonly capMs?: number;
  /** What the receiver asked for, such as Retry-After. The longer of the two delays is used. */
  readonly retryAfterMs?: number;
}
const MAX_ERROR = 500;
/** What went wrong, short enough to store and with nothing secret in it. */
function errorText(raw: string): string {
  const text = raw.replaceAll('\0', '').slice(0, 16 * MAX_ERROR);
  return findSecrets(text).reduce((out, { match }) => out.replaceAll(match, '[redacted]'), text).slice(0, MAX_ERROR);
}
export async function nackOutbox(client: PgQueryable, event: OutboxClaim, o: NackOptions): Promise<'retry' | 'dead' | 'lost'> {
  const { table = 'outbox', error, maxAttempts = 10, baseMs = 1000, capMs = 3_600_000, retryAfterMs = 0 } = o;
  invariant(retryAfterMs >= 0 && Number.isFinite(retryAfterMs), 'outbox: retryAfterMs must be zero or more');
  const { rows } = await client.query(sql`UPDATE ${tableName(table)} SET claim = NULL, last_error = $3,
      state = CASE WHEN attempts >= $4::int THEN 'dead' ELSE 'pending' END,
      settled_at = CASE WHEN attempts >= $4::int THEN clock_timestamp() END,
      due_at = clock_timestamp() + greatest($7::float8, least($6::float8, $5::float8 * power(2::float8, least(attempts - 1, 60)))) * interval '1 millisecond'
    WHERE id = $1 AND claim = $2::uuid RETURNING state`,
  [event.id, event.claim, errorText(error), count(maxAttempts, 'maxAttempts'), count(baseMs, 'baseMs'), count(capMs, 'capMs'), retryAfterMs]);
  const state = rows[0]?.['state'];
  return state === undefined ? 'lost' : state === 'dead' ? 'dead' : 'retry';
}

const SET_TENANT = `SELECT set_config('app.tenant_id', $1, true)`;
/** Runs `fn` where `current_setting('app.tenant_id')` is `tenantId`. The setting ends with the transaction, so a pooled connection carries
 *  nothing to its next user. Inside another transaction it is a savepoint, and the tenant from before is put back when it ends. */
export function withTenantTx<C extends PgTxClient, T>(client: C, tenantId: string, fn: (client: C) => Promise<T>): Promise<T> {
  invariant(tenantId.trim() !== '', 'outbox: a tenant transaction needs a tenant');
  return inTransaction(client, async () => {
    const before = await client.query(`SELECT current_setting('app.tenant_id', true) AS tenant`);
    await client.query(SET_TENANT, [tenantId]);
    const out = await fn(client);
    // Releasing a savepoint keeps its settings, so without this the outer tenant's next statement would run as the inner one.
    // In a failed transaction nothing can run, and the rollback puts the setting back.
    if (client.txStatus === 'T') await client.query(SET_TENANT, [before.rows[0]?.['tenant'] ?? '']);
    return out;
  });
}
