// The SQLite store for doOnce: one row per key, one statement per decision. It drives any client: pass a function that runs one
// statement with `?1`-style parameters and returns its rows (node:sqlite, a Durable Object's own database).
//   everything in this one database   `onceHere(run, ask, write, now)`, called inside one transaction: the write and its answer are
//                                     committed together or not at all, so there is no claim to wait for or to lose
//   something outside it (a payment, a message)   `doOnce({ store: sqliteOnceStore(run, now), ... }, send)`: read do-once.ts first
// Both use one table, so a key means the same thing to both. Bodies are hashed, never stored. Answers are stored as JSON text, so an
// answer must be plain JSON, with nothing secret in it.
import { createHash, randomUUID } from 'node:crypto';
import { invariant } from './assert.ts';
import type { Idempotent, OnceStore, Taken } from './do-once.ts';

export type OnceRun = (sql: string, params: readonly (string | number)[]) => readonly Readonly<Record<string, unknown>>[];

/** Run this first; running it again does no harm. */
export const ONCE_TABLE_SQLITE = `CREATE TABLE IF NOT EXISTS once (
  key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 255),
  fingerprint TEXT NOT NULL,
  claim TEXT NOT NULL,
  held_until INTEGER NOT NULL,
  answer TEXT
) WITHOUT ROWID`;

/** Only for text this file wrote: `keep` made it from the answer. */
const stored = (json: string): unknown => JSON.parse(json);

function take<R>(run: OnceRun, key: string, fingerprint: string, holdMs: number, now: number): Taken<R> {
  const hash = createHash('sha256').update(fingerprint).digest('hex');
  const [mine] = run(`INSERT INTO once (key, fingerprint, claim, held_until) VALUES (?1, ?2, ?3, ?4)
    ON CONFLICT (key) DO UPDATE SET claim = excluded.claim, held_until = excluded.held_until
    WHERE answer IS NULL AND held_until <= ?5 AND fingerprint = excluded.fingerprint
    RETURNING claim`, [key, hash, randomUUID(), now + holdMs, now]);
  if (mine) return { kind: 'mine', claim: String(mine['claim']) };
  const [held] = run('SELECT fingerprint, answer FROM once WHERE key = ?1', [key]);
  if (!held) return { kind: 'running' }; // given back between the two statements: the next look claims it
  if (held['fingerprint'] !== hash) return { kind: 'mismatch' };
  return typeof held['answer'] === 'string' ? { kind: 'kept', value: stored(held['answer']) as R } : { kind: 'running' };
}
const keep = (run: OnceRun, key: string, claim: string, value: unknown): boolean =>
  run('UPDATE once SET answer = ?3 WHERE key = ?1 AND claim = ?2 AND answer IS NULL RETURNING key', [key, claim, JSON.stringify(value) ?? 'null']).length === 1;
const drop = (run: OnceRun, key: string, claim: string): void => {
  run('DELETE FROM once WHERE key = ?1 AND claim = ?2 AND answer IS NULL', [key, claim]);
};

export function sqliteOnceStore<R>(run: OnceRun, now: () => number): OnceStore<R, OnceRun> {
  return {
    take: async (key, fingerprint, holdMs) => take(run, key, fingerprint, holdMs, now()),
    keep: async (key, claim, value, tx = run) => keep(tx, key, claim, value),
    drop: async (key, claim) => drop(run, key, claim),
  };
}

export interface AskHere {
  readonly key: string;
  /** Equal for equal requests, whatever order their fields came in. */
  readonly fingerprint: string;
}
/** Runs `write` once per key, inside the transaction the caller has open. `write` may not wait: nobody else gets in between. */
export function onceHere<R>(run: OnceRun, { key, fingerprint }: AskHere, write: () => R, now: number): Idempotent<R> {
  invariant(key.length > 0 && key.length <= 255, 'do once: key must be 1..255 characters');
  const got = take<R>(run, key, fingerprint, 1, now);
  if (got.kind === 'mismatch') return { kind: 'mismatch', error: `key '${key}' was used with a different request body` };
  if (got.kind === 'running') return { kind: 'conflict', error: `key '${key}' is still being processed` };
  if (got.kind === 'kept') return { kind: 'replayed', value: got.value };
  try {
    const value = write();
    invariant(!(value instanceof Promise), 'do once: a write that waits belongs in doOnce, not in onceHere');
    invariant(keep(run, key, got.claim, value), `do once: key '${key}' was taken over inside its own transaction`);
    return { kind: 'applied', value };
  } catch (error) {
    drop(run, key, got.claim); // the caller's rollback does this too; a caller that catches the error must not find the key taken
    throw error;
  }
}

/** Forgets every key whose claim ran out more than `ms` ago; an ask with that key is then new. Returns how many. */
export const forgetOnce = (run: OnceRun, ms: number, now: number): number =>
  run('DELETE FROM once WHERE held_until < ?1 RETURNING key', [now - ms]).length;
