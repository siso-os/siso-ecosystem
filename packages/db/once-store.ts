// The Postgres store for the contract's doOnce: one row per key, one clock (the database's), one statement per decision.
// It drives any client: pass a function that runs one parameterized statement and returns its rows.
//   keep(answer, tx)   give doOnce the transaction's own query function and the answer commits with the write, or neither does. The
//                      update holds the row until that commit, so an ask that wants to take over waits for it and then finds the answer.
// Bodies are hashed, never stored. Answers are stored as JSON text, so an answer must be plain JSON, with nothing secret in it.
import { parseJson, sha256 } from '../contract/contract.api.ts';
import type { Brand } from '../contract/contract.api.ts';
import { invariant } from '../contract/index.ts';
import type { OnceStore, Taken } from '../contract/reliability.api.ts';

export type OnceQuery = (text: string, params: readonly string[]) => Promise<readonly Readonly<Record<string, unknown>>[]>;

type Table = Brand<string, 'Table'>;
const tableName = (table: string): Table => {
  invariant(/^[a-z_][a-z0-9_]{0,62}(\.[a-z_][a-z0-9_]{0,62})?$/.test(table), `once store: '${table}' is not a plain table name`);
  return table as Table;
};
/** The one thing that may be written into a statement is a checked table name; every value is a parameter. */
const sql = (text: TemplateStringsArray, ...tables: readonly Table[]): string => String.raw({ raw: text }, ...tables);

/** The table, for a migration. The role that asks needs SELECT, INSERT, UPDATE and DELETE on it, and nobody else needs anything. */
export const onceTableSql = (table: string): string => `CREATE TABLE ${tableName(table)} (
  key text PRIMARY KEY CHECK (char_length(key) BETWEEN 1 AND 255),
  fingerprint text NOT NULL,
  claim uuid NOT NULL,
  held_until timestamptz NOT NULL,
  answer text
)`;

export function pgOnceStore<R>(query: OnceQuery, table: string): OnceStore<R, OnceQuery> & { forget(ms: number): Promise<number> } {
  const t = tableName(table);
  return {
    async take(key, fingerprint, holdMs): Promise<Taken<R>> {
      const hash = sha256(fingerprint);
      const [mine] = await query(sql`INSERT INTO ${t} AS o (key, fingerprint, claim, held_until)
        VALUES ($1, $2, gen_random_uuid(), clock_timestamp() + $3::float8 * interval '1 millisecond')
        ON CONFLICT (key) DO UPDATE SET claim = excluded.claim, held_until = clock_timestamp() + $3::float8 * interval '1 millisecond'
        WHERE o.answer IS NULL AND o.held_until <= clock_timestamp() AND o.fingerprint = excluded.fingerprint
        RETURNING claim`, [key, hash, String(holdMs)]);
      if (mine) return { kind: 'mine', claim: String(mine['claim']) };
      const [held] = await query(sql`SELECT fingerprint, answer FROM ${t} WHERE key = $1`, [key]);
      if (!held) return { kind: 'running' }; // given back between the two statements: the next look claims it
      if (held['fingerprint'] !== hash) return { kind: 'mismatch' };
      return typeof held['answer'] === 'string' ? { kind: 'kept', value: parseJson(held['answer']) as R } : { kind: 'running' };
    },
    async keep(key, claim, value, tx = query): Promise<boolean> {
      const rows = await tx(sql`UPDATE ${t} SET answer = $3 WHERE key = $1 AND claim = $2::uuid AND answer IS NULL RETURNING key`,
        [key, claim, JSON.stringify(value) ?? 'null']);
      return rows.length === 1;
    },
    async drop(key, claim): Promise<void> {
      await query(sql`DELETE FROM ${t} WHERE key = $1 AND claim = $2::uuid AND answer IS NULL`, [key, claim]);
    },
    /** Forgets every key whose claim ran out more than `ms` ago; an ask with that key is then new. Returns how many. */
    async forget(ms): Promise<number> {
      const gone = await query(sql`DELETE FROM ${t} WHERE held_until < clock_timestamp() - $1::float8 * interval '1 millisecond'
        RETURNING key`, [String(ms)]);
      return gone.length;
    },
  };
}
