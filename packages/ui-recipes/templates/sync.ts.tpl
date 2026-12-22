import { DECODE } from "./fields.ts";
import type { EntityName, EntityRows } from "./types.ts";

export type WalOp = "insert" | "update" | "delete";
/** One logical-replication change, already projected for the subscriber's tier by the sync server. */
export interface WalChange {
  readonly lsn: string;
  readonly entity: EntityName;
  readonly op: WalOp;
  readonly id: string;
  readonly row: unknown;
}
export interface SyncChannel { readonly entity: EntityName; readonly tenantId: string; readonly fromLsn: string | null }
/** Transport-agnostic (WebSocket, SSE, shape stream...): must deliver changes in commit (LSN) order. */
export interface SyncTransport { open(channel: SyncChannel, onChange: (change: WalChange) => void): () => void }
export interface EntityStore<E extends EntityName> {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => readonly EntityRows[E][];
  readonly lastLsn: () => string | null;
  readonly close: () => void;
}

/** Postgres LSN "X/Y" (two hex halves) -> a totally ordered bigint. */
export function lsnValue(lsn: string): bigint {
  const m = /^([0-9A-Fa-f]{1,8})\/([0-9A-Fa-f]{1,8})$/.exec(lsn);
  if (m === null) throw new Error(`invalid LSN ${lsn}`);
  return (BigInt(`0x${m[1] ?? "0"}`) << 32n) | BigInt(`0x${m[2] ?? "0"}`);
}

/**
 * Subscribe to one entity's WAL stream for a tenant. Changes at or below the last applied LSN are
 * dropped (replays and duplicates are idempotent); every row goes through the entity decoder, so a
 * key the UI contract does not know (a secret column, say) can never reach a component.
 * `initial` is what the first request brought. There is no default: until that answer is in, a list
 * is "waiting", and an empty store would show it as having no rows.
 */
export function subscribeEntity<E extends EntityName>(
  transport: SyncTransport,
  entity: E,
  tenantId: string,
  initial: readonly (readonly [string, EntityRows[E]])[],
  fromLsn: string | null = null,
): EntityStore<E> {
  const decode = DECODE[entity];
  const rows = new Map<string, EntityRows[E]>(initial);
  const listeners = new Set<() => void>();
  let snapshot: readonly EntityRows[E][] = [...rows.values()];
  let last = fromLsn === null ? null : lsnValue(fromLsn);
  let lastText = fromLsn;
  const apply = (c: WalChange): void => {
    if (c.entity !== entity) return;
    const at = lsnValue(c.lsn);
    if (last !== null && at <= last) return;
    last = at;
    lastText = c.lsn;
    if (c.op === "delete") rows.delete(c.id);
    else rows.set(c.id, decode(c.row));
    snapshot = [...rows.values()];
    for (const l of listeners) l();
  };
  const close = transport.open({ entity, tenantId, fromLsn }, apply);
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    lastLsn: () => lastText,
    close,
  };
}
