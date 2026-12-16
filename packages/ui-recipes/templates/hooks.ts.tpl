import { useSyncExternalStore } from "react";
import type { EntityStore } from "./sync.ts";
import type { EntityName, EntityRows } from "./types.ts";

/** Live rows for a view with no effects: React subscribes through useSyncExternalStore. */
export function useEntityRows<E extends EntityName>(store: EntityStore<E>): readonly EntityRows[E][] {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
