// Adoption computer: counts the distinct houses adopting each block from their lockfiles, so the number is never typed by hand.
import { isRecord } from '../../../packages/contract/contract.api.ts';
import type { StoreCatalog } from './store.ts';

/** Graft module id to store block id. Grafted modules not listed here are not store blocks. */
export const DEFAULT_GRAFT_TO_BLOCK: Readonly<Record<string, string>> = {
  approvals: 'approvals',
  'do-once': 'outbox-events',
  'business-core': 'ledger',
};

export interface HouseSnapshot {
  readonly houseId: string;
  readonly graftLock?: unknown;
  readonly modulesV2?: unknown;
}

export interface AdoptionSummary {
  readonly houses: number;
  /** Block id to the sorted ids of the houses adopting it; blocks with no adopter are absent. */
  readonly adopters: Readonly<Record<string, readonly string[]>>;
  /** Pinned block ids that the catalog does not list. */
  readonly unknownBlocks: readonly string[];
}

const unique = (ids: readonly string[]): string[] => [...new Set(ids)].toSorted();

/** An absent lockfile adopts nothing; a present one in the wrong shape throws rather than silently counting zero. */
export function extractAdoptedBlocksFromGraftLock(raw: unknown): readonly string[] {
  if (raw === undefined || raw === null) return [];
  if (!isRecord(raw) || raw['schema'] !== 'upstream.graft-lock/1' || !isRecord(raw['modules'])) {
    throw new Error('Not an upstream.graft-lock/1 lockfile with a modules object.');
  }
  const ids: string[] = [];
  for (const name of Object.keys(raw['modules'])) {
    const block = Object.hasOwn(DEFAULT_GRAFT_TO_BLOCK, name) ? DEFAULT_GRAFT_TO_BLOCK[name] : undefined;
    if (block) ids.push(block);
  }
  return unique(ids);
}

function moduleEntries(raw: unknown): readonly unknown[] {
  if (Array.isArray(raw)) return raw;
  if (isRecord(raw) && raw['schema'] === 'siso.modules/2' && Array.isArray(raw['modules'])) return raw['modules'];
  throw new Error('Not a siso.modules/2 document or entry array.');
}

/** Reads `block` pins ("id@version"). Entries without a pin (screens and labels) adopt no store block. */
export function extractAdoptedBlocksFromModulesV2(raw: unknown): readonly string[] {
  if (raw === undefined || raw === null) return [];
  const ids: string[] = [];
  for (const entry of moduleEntries(raw)) {
    if (!isRecord(entry) || typeof entry['block'] !== 'string') continue;
    const id = entry['block'].split('@')[0];
    if (id) ids.push(id);
  }
  return unique(ids);
}

export function computeCatalogAdoption(
  catalog: StoreCatalog,
  houseSnapshots: readonly HouseSnapshot[],
): { readonly catalog: StoreCatalog; readonly summary: AdoptionSummary } {
  const houses = new Set<string>();
  const byBlock = new Map<string, Set<string>>();
  for (const house of houseSnapshots) {
    if (!house.houseId.trim()) throw new Error('Every house snapshot needs a houseId.');
    houses.add(house.houseId);
    const pinned = [...extractAdoptedBlocksFromGraftLock(house.graftLock), ...extractAdoptedBlocksFromModulesV2(house.modulesV2)];
    for (const id of pinned) byBlock.set(id, (byBlock.get(id) ?? new Set<string>()).add(house.houseId));
  }
  const known = new Set(catalog.blocks.map((b) => b.id));
  const adopters = [...byBlock].filter(([id]) => known.has(id)).map(([id, set]) => [id, [...set].toSorted()] as const);
  return {
    catalog: { ...catalog, blocks: catalog.blocks.map((b) => ({ ...b, adoptedHousesCount: byBlock.get(b.id)?.size ?? 0 })) },
    summary: {
      houses: houses.size,
      adopters: Object.fromEntries(adopters.toSorted(([a], [b]) => a.localeCompare(b))),
      unknownBlocks: unique([...byBlock.keys()].filter((id) => !known.has(id))),
    },
  };
}
